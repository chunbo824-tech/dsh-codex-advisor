/**
 * Opt-in automatic resume after a Codex quota failure.
 *
 * The authorization is per DSH session and in memory only. The caller owns the
 * actual Codex request; this module owns timers, one-shot state, and the
 * conservative message prepared for the next request. It never runs on its own.
 */
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';

export const AUTO_RESUME_DELAY_MS = (5 * 60 + 1) * 60 * 1000; // 5 h 01 min
export const AUTO_HANDOFF_DIR = '.codex-handoff';
export const AUTO_STATES = Object.freeze(['off', 'armed', 'waiting', 'sending', 'sent', 'failed']);

function iso(value) {
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

export function autoDueAt(failedAt) {
  const base = Date.parse(failedAt);
  return new Date((Number.isFinite(base) ? base : Date.now()) + AUTO_RESUME_DELAY_MS).toISOString();
}

function inside(parent, child) {
  const p = resolve(parent);
  const c = resolve(child);
  const rel = relative(process.platform === 'win32' ? p.toLowerCase() : p, process.platform === 'win32' ? c.toLowerCase() : c);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/** Refuse auto-sending into the DSH profile or outside configured allowed roots. */
export function autoWorkspaceAllowed(cwd, { allowedCwdRoots = [], dshHome = process.env.DSH_HOME || join(homedir(), '.dsh') } = {}) {
  let realCwd;
  try {
    realCwd = realpathSync.native(resolve(cwd));
    if (!lstatSync(realCwd).isDirectory()) return false;
  } catch {
    return false;
  }
  let home;
  try { home = realpathSync.native(resolve(dshHome)); } catch { home = resolve(dshHome); }
  if (inside(home, realCwd)) return false;
  if (Array.isArray(allowedCwdRoots) && allowedCwdRoots.length > 0) {
    return allowedCwdRoots.some((root) => {
      try { return inside(realpathSync.native(resolve(root)), realCwd); } catch { return false; }
    });
  }
  return true;
}

/**
 * Read the small DSH-authored handoff when it exists; otherwise send a safe
 * generic continuation instruction. Path checks are deliberately conservative.
 */
export function buildAutoResumeMessage(cwd, { maxBytes = 48000 } = {}) {
  const intro = '[Codex quota auto-resume] The 5-hour quota window plus a one-minute buffer has elapsed. Continue the interrupted task in the same workspace and thread. Do not repeat work that the handoff marks as completed or verified; mark anything still unverified as unknown.';
  if (typeof cwd === 'string' && cwd.trim()) {
    let file;
    try {
      const root = realpathSync.native(resolve(cwd));
      const dir = join(root, AUTO_HANDOFF_DIR);
      file = join(dir, 'CONTINUE.md');
      const stat = lstatSync(file);
      if (stat.isFile() && !stat.isSymbolicLink() && stat.size > 0 && stat.size <= maxBytes) {
        const realFile = realpathSync.native(file);
        if (inside(root, realFile)) {
          const text = readFileSync(realFile, 'utf8').trim();
          if (text) return `${intro}\n\n--- BEGIN DSH CONTINUE HANDOFF ---\n${text}\n--- END DSH CONTINUE HANDOFF ---`;
        }
      }
    } catch { /* absent, too large, or unsafe handoff: use the generic instruction */ }
  }
  return `${intro}\n\nIf a DSH handoff exists, read ${AUTO_HANDOFF_DIR}/PROGRESS.md in the current workspace before acting. Begin with the next concrete step. Do not assume a next step was verified unless the file says so.`;
}

function blankState() {
  return {
    enabled: false,
    state: 'off',
    due_at: null,
    failed_at: null,
    reset_at: null,
    thread_id: null,
    last_attempt_at: null,
    last_sent_at: null,
    last_error: null,
  };
}

/** Timer and state machine, independent of DSH/Codex for deterministic tests. */
export class AutoResume {
  constructor({ onDue, now = () => Date.now(), setTimer = (fn, ms) => setTimeout(fn, ms), clearTimer = (timer) => clearTimeout(timer), log = () => {} } = {}) {
    if (typeof onDue !== 'function') throw new TypeError('AutoResume requires onDue');
    this.onDue = onDue;
    this.now = now;
    this.setTimerImpl = setTimer;
    this.clearTimerImpl = clearTimer;
    this.log = log;
    this.states = new Map();
    this.failures = new Map();
    this.timers = new Map();
  }

  stateFor(key) {
    const state = this.states.get(key);
    if (!state) return blankState();
    return {
      enabled: state.enabled,
      state: state.state,
      due_at: state.dueAt,
      failed_at: state.failedAt,
      reset_at: state.resetAt,
      thread_id: state.threadId,
      last_attempt_at: state.lastAttemptAt,
      last_sent_at: state.lastSentAt,
      last_error: state.lastError ? { code: state.lastError.code, message: state.lastError.message } : null,
    };
  }

  _clear(key) {
    const timer = this.timers.get(key);
    if (timer !== undefined) {
      try { this.clearTimerImpl(timer); } catch { /* ignore */ }
      this.timers.delete(key);
    }
  }

  _arm(key, failure) {
    this._clear(key);
    const due = autoDueAt(failure.failedAt);
    const dueMs = Date.parse(due);
    const delay = Math.max(0, dueMs - this.now());
    const state = this.states.get(key) ?? { enabled: false, state: 'off' };
    Object.assign(state, {
      enabled: true,
      state: 'waiting',
      dueAt: due,
      failedAt: failure.failedAt,
      resetAt: failure.resetAt ?? null,
      threadId: failure.threadId ?? null,
      lastError: null,
    });
    this.states.set(key, state);
    const timer = this.setTimerImpl(() => this.fire(key), delay);
    if (timer && typeof timer.unref === 'function') timer.unref();
    this.timers.set(key, timer);
    this.log('info', { event: 'auto-resume-armed', sessionKey: key, dueAt: due, delayMs: delay });
    return this.stateFor(key);
  }

  setEnabled(key, enabled, hint = {}) {
    if (typeof enabled !== 'boolean') throw new TypeError('enabled must be boolean');
    if (!enabled) {
      this._clear(key);
      const state = this.states.get(key) ?? blankState();
      Object.assign(state, { enabled: false, state: 'off', dueAt: null, lastError: null });
      this.states.set(key, state);
      this.log('info', { event: 'auto-resume-disabled', sessionKey: key });
      return this.stateFor(key);
    }
    const state = this.states.get(key) ?? blankState();
    state.enabled = true;
    state.lastError = null;
    this.states.set(key, state);

    let failure = this.failures.get(key);
    if (!failure && hint && hint.failedAt) {
      failure = {
        id: `${hint.failedAt}|${hint.threadId ?? ''}|${hint.resetAt ?? ''}`,
        failedAt: hint.failedAt,
        resetAt: hint.resetAt ?? null,
        threadId: hint.threadId ?? null,
        handled: false,
      };
      this.failures.set(key, failure);
    }
    if (failure && !failure.handled && state.state !== 'sending') {
      return this._arm(key, failure);
    }
    if (state.state !== 'sending') {
      state.state = 'armed';
      state.dueAt = null;
      state.failedAt = null;
      state.resetAt = null;
      state.threadId = null;
    }
    this.log('info', { event: 'auto-resume-enabled', sessionKey: key });
    return this.stateFor(key);
  }

  noteFailure(key, info = {}) {
    const nowIso = iso(info.failedAt ?? this.now()) ?? new Date(this.now()).toISOString();
    const resetAt = iso(info.resetAt);
    const threadId = typeof info.threadId === 'string' ? info.threadId : null;
    const id = `${nowIso}|${threadId ?? ''}|${resetAt ?? ''}`;
    const previous = this.failures.get(key);
    if (previous?.id === id) return this.stateFor(key); // repeated idle poll / duplicate observation
    const failure = { id, failedAt: nowIso, resetAt, threadId, handled: false };
    this.failures.set(key, failure);
    const state = this.states.get(key);
    if (!state?.enabled) return this.stateFor(key);
    if (state.state === 'sending') return this.stateFor(key); // never schedule re-entrantly
    return this._arm(key, failure);
  }

  /** A normal completed turn supersedes any saved quota failure and its timer. */
  markSuccess(key) {
    const state = this.states.get(key);
    if (!state || state.state === 'sending') return this.stateFor(key);
    this.failures.delete(key);
    this._clear(key);
    if (state.enabled) {
      Object.assign(state, { state: 'armed', dueAt: null, failedAt: null, resetAt: null, threadId: null, lastError: null });
    }
    return this.stateFor(key);
  }

  async fire(key) {
    const state = this.states.get(key);
    if (!state?.enabled || state.state !== 'waiting') return;
    this._clear(key);
    state.state = 'sending';
    state.lastAttemptAt = new Date(this.now()).toISOString();
    state.dueAt = null;
    this.states.set(key, state);
    try {
      await this.onDue(key, this.stateFor(key));
      const current = this.states.get(key);
      if (current?.enabled) {
        current.state = 'sent';
        current.lastSentAt = new Date(this.now()).toISOString();
        current.lastError = null;
      }
      const failure = this.failures.get(key);
      if (failure) failure.handled = true;
      this.log('info', { event: 'auto-resume-sent', sessionKey: key });
    } catch (error) {
      const current = this.states.get(key);
      if (current) {
        current.state = 'failed';
        current.lastError = { code: error?.code ?? 'AUTO_RESUME_FAILED', message: String(error?.message ?? error).slice(0, 500) };
      }
      this.log('warn', { event: 'auto-resume-failed', sessionKey: key, code: error?.code ?? 'AUTO_RESUME_FAILED' });
    }
    return this.stateFor(key);
  }

  hasWaiting() {
    for (const state of this.states.values()) if (state.enabled && state.state === 'waiting') return true;
    return false;
  }

  dispose() {
    for (const key of [...this.timers.keys()]) this._clear(key);
    for (const state of this.states.values()) Object.assign(state, { enabled: false, state: 'off', dueAt: null });
    this.failures.clear();
  }
}
