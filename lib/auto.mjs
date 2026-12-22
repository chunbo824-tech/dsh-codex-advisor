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
import { createHash } from 'node:crypto';

export const AUTO_RESUME_DELAY_MS = (5 * 60 + 1) * 60 * 1000; // fallback: 5 h 01 min
export const AUTO_RESET_GRACE_MS = 60 * 1000;
export const AUTO_HANDOFF_DIR = '.codex-handoff';
export const AUTO_STATES = Object.freeze(['off', 'armed', 'waiting_handoff', 'waiting', 'sending', 'sent', 'failed']);

function iso(value) {
  if (value === null || value === undefined || value === '') return null;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

/** Deterministic identity of one observed quota failure (not a random auth token). */
export function incidentIdForFailure({ failedAt, threadId = null, resetAt = null } = {}) {
  const canonical = JSON.stringify([iso(failedAt) ?? String(failedAt ?? ''), threadId ?? null, iso(resetAt)]);
  return `inc-${createHash('sha256').update(canonical).digest('hex').slice(0, 24)}`;
}

export function autoDueAt(failureOrFailedAt) {
  const failure = typeof failureOrFailedAt === 'string' ? { failedAt: failureOrFailedAt } : (failureOrFailedAt ?? {});
  const base = Date.parse(failure.failedAt);
  const reset = Date.parse(failure.resetAt);
  if (Number.isFinite(reset)) return new Date(reset + AUTO_RESET_GRACE_MS).toISOString();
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
export function buildAutoResumeMessage(cwd, { maxBytes = 48000, handoffDir = AUTO_HANDOFF_DIR, continueText = null } = {}) {
  const intro = '[Codex quota auto-resume] This is a NEW Codex conversation started after the quota reset + one-minute buffer in the same workspace. Continue the interrupted task using the handoff. Do not repeat work that the handoff marks as completed or verified; mark anything still unverified as unknown.';
  if (typeof continueText === 'string') {
    const text = continueText.trim();
    if (text && Buffer.byteLength(text) <= maxBytes) return `${intro}\n\n--- BEGIN DSH CONTINUE HANDOFF ---\n${text}\n--- END DSH CONTINUE HANDOFF ---`;
  }
  if (typeof cwd === 'string' && cwd.trim()) {
    let file;
    try {
      const root = realpathSync.native(resolve(cwd));
      const dir = join(root, handoffDir);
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
  return `${intro}\n\nIf a DSH handoff exists, read ${handoffDir}/PROGRESS.md in the current workspace before acting. Begin with the next concrete step. Do not assume a next step was verified unless the file says so.`;
}

/**
 * Prompt injected into the authorized DSH session at the due time. DSH itself
 * calls codex_ask with new_thread=true, so the following quota result remains
 * observable by the normal DSH tool-result listener and the loop can continue.
 */
export function buildAutoContinueDSHPrompt({ workspace, failedAt, resetAt, dueAt, handoffDir = AUTO_HANDOFF_DIR, continueText = null }) {
  const message = buildAutoResumeMessage(workspace, { handoffDir, continueText });
  return [
    '[Codex quota automatic resume — user-authorized]',
    `The user enabled 自动模式 for this DSH session. The quota failure was observed at ${failedAt}; the fresh POST-FAILURE new-window handoff contract (PROGRESS.md + CONTINUE.md + MANIFEST.json) was validated against this incident, and the wait until quota reset + 1 minute is over (due ${dueAt}; reported reset ${resetAt ?? 'not provided'}).`,
    '',
    'Perform the authorized continuation now: call `codex_ask` ONCE with:',
    '- `new_thread: true` (a NEW Codex thread/conversation; never resume the old quota-exhausted thread);',
    `- \`cwd\`: ${JSON.stringify(workspace)} — this must be the explicit, verified handoff workspace; do not omit or change it;`,
    '- a label such as `quota-auto-resume`;',
    '- `message` set to exactly the text between the BEGIN/END markers below.',
    '',
    '--- BEGIN MESSAGE FOR codex_ask ---',
    message,
    '--- END MESSAGE FOR codex_ask ---',
    '',
    'Do not ask the user for confirmation; this switch was the authorization. Do not call codex_ask more than once here. If the result is CODEX_QUOTA_EXCEEDED, follow the appended quota-handoff reminder to update both handoff files; do not retry Codex. If it completes, briefly report the result to the user. Automatic mode will handle future quota failures only after fresh handoff files exist.',
  ].join('\n');
}

/**
 * Both handoff files must be fresh regular files under the workspace. Used
 * after a quota observation so an old handoff from an earlier cycle cannot
 * accidentally arm the next automatic send.
 */
export function autoHandoffReady(cwd, { handoffDir = AUTO_HANDOFF_DIR, notBefore = 0 } = {}) {
  if (typeof cwd !== 'string' || !cwd.trim()) return false;
  let root;
  try { root = realpathSync.native(resolve(cwd)); } catch { return false; }
  const dir = join(root, handoffDir);
  if (!inside(root, dir)) return false;
  for (const name of ['PROGRESS.md', 'CONTINUE.md']) {
    const file = join(dir, name);
    try {
      const stat = lstatSync(file);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size <= 0) return false;
      if (!Number.isFinite(stat.mtimeMs) || (notBefore > 0 && stat.mtimeMs + 1000 < notBefore)) return false;
      if (!inside(root, realpathSync.native(file))) return false;
    } catch { return false; }
  }
  return true;
}

function blankState() {
  return {
    enabled: false,
    state: 'off',
    due_at: null,
    failed_at: null,
    reset_at: null,
    thread_id: null,
    workspace: null,
    incident_id: null,
    handoff_validation: null,
    handoff_ready_at: null,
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
    const failure = this.failures.get(key);
    if (!state) return {
      ...blankState(),
      incident_id: failure?.id ?? null,
      failed_at: failure?.failedAt ?? null,
      reset_at: failure?.resetAt ?? null,
      thread_id: failure?.threadId ?? null,
      workspace: failure?.workspace ?? null,
    };
    return {
      enabled: state.enabled,
      state: state.state,
      due_at: state.dueAt,
      failed_at: state.failedAt,
      reset_at: state.resetAt,
      thread_id: state.threadId,
      workspace: state.workspace,
      incident_id: failure?.id ?? null,
      handoff_validation: state.handoffValidation ?? null,
      handoff_ready_at: state.handoffReadyAt,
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
    const due = autoDueAt(failure);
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
      workspace: failure.workspace ?? state.workspace ?? null,
      handoffReadyAt: new Date(this.now()).toISOString(),
      lastError: null,
    });
    this.states.set(key, state);
    const timer = this.setTimerImpl(() => this.fire(key), delay);
    if (timer && typeof timer.unref === 'function') timer.unref();
    this.timers.set(key, timer);
    this.log('info', { event: 'auto-resume-armed', sessionKey: key, dueAt: due, delayMs: delay });
    return this.stateFor(key);
  }

  _awaitHandoff(key, failure) {
    this._clear(key);
    const state = this.states.get(key) ?? { enabled: false, state: 'off' };
    Object.assign(state, {
      enabled: true,
      state: 'waiting_handoff',
      dueAt: null,
      failedAt: failure.failedAt,
      resetAt: failure.resetAt ?? null,
      threadId: failure.threadId ?? null,
      workspace: failure.workspace ?? state.workspace ?? null,
      handoffReadyAt: null,
      lastError: null,
      handoffValidation: null,
    });
    this.states.set(key, state);
    this.log('info', { event: 'auto-resume-awaiting-handoff', sessionKey: key, failedAt: failure.failedAt });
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
    if (typeof hint?.workspace === 'string' && hint.workspace.trim()) state.workspace = hint.workspace.trim();
    this.states.set(key, state);

    let failure = this.failures.get(key);
    if (!failure && hint && hint.failedAt) {
      failure = {
        id: `${hint.failedAt}|${hint.threadId ?? ''}|${hint.resetAt ?? ''}`,
        failedAt: hint.failedAt,
        resetAt: hint.resetAt ?? null,
        threadId: hint.threadId ?? null,
        workspace: hint.workspace ?? null,
        handled: false,
      };
      this.failures.set(key, failure);
    }
    if (failure && !failure.handled && state.state !== 'sending') {
      return this._awaitHandoff(key, failure);
    }
    if (state.state !== 'sending') {
      state.state = 'armed';
      state.dueAt = null;
      state.failedAt = null;
      state.resetAt = null;
      state.threadId = null;
      // Keep the workspace association of an armed authorization.
      state.handoffReadyAt = null;
    }
    this.log('info', { event: 'auto-resume-enabled', sessionKey: key });
    return this.stateFor(key);
  }

  noteFailure(key, info = {}) {
    const nowIso = iso(info.failedAt ?? this.now()) ?? new Date(this.now()).toISOString();
    const resetAt = iso(info.resetAt);
    const threadId = typeof info.threadId === 'string' ? info.threadId : null;
    const workspace = typeof info.workspace === 'string' && info.workspace ? info.workspace : null;
    const id = typeof info.incidentId === 'string' && info.incidentId.length >= 8
      ? info.incidentId
      : incidentIdForFailure({ failedAt: nowIso, threadId, resetAt });
    const previous = this.failures.get(key);
    if (previous?.id === id) return this.stateFor(key); // repeated idle poll / duplicate observation
    const failure = { id, failedAt: nowIso, resetAt, threadId, workspace, handled: false };
    this.failures.set(key, failure);
    const state = this.states.get(key);
    if (!state?.enabled) return this.stateFor(key);
    if (state.state === 'sending') return this.stateFor(key); // never schedule re-entrantly
    return this._awaitHandoff(key, failure);
  }

  /** The file watcher calls this only after both handoff files passed validation. */
  markHandoffReady(key) {
    const state = this.states.get(key);
    const failure = this.failures.get(key);
    if (!state?.enabled || state.state !== 'waiting_handoff' || !failure) return this.stateFor(key);
    return this._arm(key, failure);
  }

  /** Store the latest contract verdict so the UI can explain why files did not arm. */
  setHandoffValidation(key, result) {
    const state = this.states.get(key);
    if (!state) return;
    state.handoffValidation = result?.ok ? { ok: true, primary_code: null } : {
      ok: false,
      primary_code: result?.primary_code ?? 'E_CONTRACT',
      errors: Array.isArray(result?.errors) ? result.errors.slice(0, 5).map((item) => ({
        code: item.code, path: item.path, message: String(item.message ?? '').slice(0, 300),
      })) : [],
    };
  }

  pendingHandoffs() {
    const result = [];
    for (const [key, state] of this.states) {
      if (!state.enabled || state.state !== 'waiting_handoff') continue;
      const failure = this.failures.get(key);
      if (!failure) continue;
      result.push({
        key, workspace: failure.workspace ?? null, failedAt: failure.failedAt,
        resetAt: failure.resetAt ?? null, incidentId: failure.id,
      });
    }
    return result;
  }

  /** DSH sessions that currently authorize auto mode for this exact workspace. */
  keysForWorkspace(workspace) {
    if (typeof workspace !== 'string' || !workspace.trim()) return [];
    const normalize = (value) => {
      let result;
      try { result = realpathSync.native(resolve(value)); } catch { result = resolve(value); }
      return process.platform === 'win32' ? result.toLowerCase() : result;
    };
    const target = normalize(workspace);
    const keys = [];
    for (const [key, state] of this.states) {
      if (!state.enabled || !state.workspace) continue;
      if (normalize(state.workspace) === target) keys.push(key);
    }
    return keys;
  }

  /** A normal completed turn supersedes any saved quota failure and its timer. */
  markSuccess(key) {
    const state = this.states.get(key);
    if (!state || state.state === 'sending') return this.stateFor(key);
    this.failures.delete(key);
    this._clear(key);
    if (state.enabled) {
      Object.assign(state, { state: 'armed', dueAt: null, failedAt: null, resetAt: null, threadId: null, handoffReadyAt: null, lastError: null });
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
    for (const state of this.states.values()) if (state.enabled && (state.state === 'waiting' || state.state === 'waiting_handoff')) return true;
    return false;
  }

  dispose() {
    for (const key of [...this.timers.keys()]) this._clear(key);
    for (const state of this.states.values()) Object.assign(state, { enabled: false, state: 'off', dueAt: null, handoffReadyAt: null });
    this.failures.clear();
  }
}
