import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AUTO_RESUME_DELAY_MS,
  AutoResume,
  autoDueAt,
  autoWorkspaceAllowed,
  buildAutoResumeMessage,
} from '../lib/auto.mjs';
import { AdvisorManager, buildTools, resolveConfig } from '../lib/manager.mjs';
import { AdvisorStore } from '../lib/store.mjs';
import { nodeSpawn } from '../lib/spawn.mjs';

const FAKE = fileURLToPath(new URL('./fake-app-server.mjs', import.meta.url));
const T0 = Date.parse('2026-12-22T17:00:00.000Z');

function fakeTimers(start = T0) {
  let now = start;
  const timers = [];
  return {
    timers,
    now: () => now,
    advance: (ms) => { now += ms; },
    setTimer: (fn, ms) => { const handle = { fn, ms, cancelled: false }; timers.push(handle); return handle; },
    clearTimer: (handle) => { if (handle) handle.cancelled = true; },
  };
}

function makeAuto(onDue, options = {}) {
  const clock = fakeTimers();
  const auto = new AutoResume({ onDue, ...clock, ...options });
  return { auto, clock };
}

test('auto due is exactly 5 hours 01 minute after the failure observation', () => {
  assert.equal(AUTO_RESUME_DELAY_MS, 18_060_000);
  assert.equal(autoDueAt('2026-12-22T17:00:00.000Z'), '2026-12-22T22:01:00.000Z');
});

test('authorization is per session and only a later/remembered failure arms a timer', () => {
  const seen = [];
  const { auto, clock } = makeAuto((key, state) => { seen.push([key, state.state]); });
  assert.equal(auto.stateFor('s1').enabled, false);
  assert.equal(auto.setEnabled('s1', true).state, 'armed');
  assert.equal(auto.stateFor('s2').enabled, false);
  assert.equal(auto.noteFailure('s1', { failedAt: '2026-12-22T17:00:00.000Z', threadId: 't1', resetAt: null }).state, 'waiting');
  assert.equal(auto.stateFor('s2').state, 'off');
  assert.equal(clock.timers.length, 1);
  assert.equal(clock.timers[0].ms, AUTO_RESUME_DELAY_MS);
  assert.equal(auto.stateFor('s1').due_at, '2026-12-22T22:01:00.000Z');
  // A repeated poll of the same failure must not schedule another timer.
  auto.noteFailure('s1', { failedAt: '2026-12-22T17:00:00.000Z', threadId: 't1', resetAt: null });
  assert.equal(clock.timers.length, 1);
  assert.deepEqual(seen, []);
});

test('turning auto mode off cancels; turning it on after a remembered failure re-arms', async () => {
  const received = [];
  const { auto, clock } = makeAuto((key, state) => { received.push([key, state.state]); });
  const failedAt = '2026-12-22T17:00:00.000Z';
  auto.setEnabled('s1', true);
  auto.noteFailure('s1', { failedAt, threadId: 't1' });
  const first = clock.timers[0];
  assert.equal(auto.setEnabled('s1', false).state, 'off');
  assert.equal(first.cancelled, true);
  const on = auto.setEnabled('s1', true);
  assert.equal(on.state, 'waiting');
  assert.equal(clock.timers.length, 2);
  await clock.timers[1].fn();
  assert.deepEqual(received, [['s1', 'sending']]);
  assert.equal(auto.stateFor('s1').state, 'sent');
  assert.ok(auto.stateFor('s1').last_sent_at);
  // The consumed failure cannot fire again, even if the same poll is replayed.
  auto.noteFailure('s1', { failedAt, threadId: 't1' });
  assert.equal(clock.timers.length, 2);
  assert.equal(auto.stateFor('s1').state, 'sent');
  await clock.timers[1].fn();
  assert.equal(received.length, 1);
});

test('a second completed turn supersedes the pending quota failure', () => {
  const { auto, clock } = makeAuto(async () => {});
  auto.setEnabled('s1', true);
  auto.noteFailure('s1', { failedAt: '2026-12-22T17:00:00.000Z', threadId: 't1' });
  assert.equal(auto.hasWaiting(), true);
  assert.equal(auto.markSuccess('s1').state, 'armed');
  assert.equal(clock.timers[0].cancelled, true);
  assert.equal(auto.hasWaiting(), false);
  auto.noteFailure('s1', { failedAt: '2026-12-22T18:00:00.000Z', threadId: 't1' });
  assert.equal(auto.stateFor('s1').state, 'waiting');
  assert.equal(clock.timers.length, 2);
});

test('a failed automatic send becomes visibly failed and does not loop by itself', async () => {
  let calls = 0;
  const { auto, clock } = makeAuto(async () => { calls += 1; const err = new Error('network reset'); err.code = 'CODEX_NETWORK'; throw err; });
  auto.setEnabled('s1', true);
  auto.noteFailure('s1', { failedAt: '2026-12-22T17:00:00.000Z', threadId: 't1' });
  const result = await clock.timers[0].fn();
  assert.equal(result.state, 'failed');
  assert.equal(calls, 1);
  assert.equal(result.last_error.code, 'CODEX_NETWORK');
  assert.match(result.last_error.message, /network reset/);
  assert.equal(clock.timers.length, 1);
  // Explicit off/on may retry the remembered failure; it is not an automatic loop.
  auto.setEnabled('s1', false); auto.setEnabled('s1', true);
  assert.equal(auto.stateFor('s1').state, 'waiting');
  assert.equal(clock.timers.length, 2);
  auto.dispose();
  assert.equal(auto.stateFor('s1').enabled, false);
  assert.equal(clock.timers[1].cancelled, true);
});

test('auto workspace refuses DSH home, respects allowed roots, and continuation reads only a bounded regular file', () => {
  const base = mkdtempSync(join(tmpdir(), 'advisor-auto-'));
  try {
    const home = join(base, '.dsh');
    const workspace = join(base, 'work');
    mkdirSync(join(workspace, '.codex-handoff'), { recursive: true });
    mkdirSync(join(home, 'profiles', 'desktop'), { recursive: true });
    assert.equal(autoWorkspaceAllowed(workspace, { dshHome: home }), true);
    assert.equal(autoWorkspaceAllowed(join(home, 'profiles', 'desktop'), { dshHome: home }), false);
    assert.equal(autoWorkspaceAllowed(workspace, { dshHome: home, allowedCwdRoots: [join(base, 'other')] }), false);
    assert.equal(autoWorkspaceAllowed(workspace, { dshHome: home, allowedCwdRoots: [base] }), true);
    const file = join(workspace, '.codex-handoff', 'CONTINUE.md');
    writeFileSync(file, 'Work only in this workspace.\nResume from checkpoint A.\n');
    const text = buildAutoResumeMessage(workspace);
    assert.match(text, /\[Codex quota auto-resume\]/);
    assert.match(text, /BEGIN DSH CONTINUE HANDOFF/);
    assert.match(text, /Resume from checkpoint A/);
    const fallback = buildAutoResumeMessage(join(base, 'no-handoff'));
    assert.match(fallback, /PROGRESS\.md/);
    assert.match(fallback, /one-minute buffer/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

function managerWithClock(mode, workspace, clock) {
  const store = new AdvisorStore({ dir: join(workspace, 'advisor-state') });
  store.load();
  const config = resolveConfig({
    codexArgv: [process.execPath, FAKE],
    stateDir: join(workspace, 'advisor-state'),
    defaultWaitSeconds: 5,
    maxWaitSeconds: 10,
    idleRecycleMs: 10 * 60 * 1000,
    quotaCheckTtlMs: 0,
    approvalForExpensive: false,
    allowedCwdRoots: [workspace],
    env: {
      FAKE_CODEX_STATE: join(workspace, 'fake-state.json'),
      FAKE_CODEX_MODE: mode,
      FAKE_CODEX_TURN_DELAY_MS: '20',
    },
  });
  const manager = new AdvisorManager({
    ctx: {}, config, store, logger: () => {}, spawn: nodeSpawn(), cwdResolver: async () => workspace,
  });
  manager.auto = new AutoResume({
    onDue: (key) => manager.autoContinue(key),
    now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
    log: () => {},
  });
  return { manager, store };
}
const execFor = (id = 'sess-auto') => ({ agent: { id }, signal: new AbortController().signal });

test('quota failure through a real codex_ask tool call arms auto mode with the 5h01m timer', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'advisor-auto-manager-'));
  const clock = fakeTimers(Date.now());
  let manager;
  try {
    ({ manager } = managerWithClock('quota', workspace, clock));
    manager.setAutoMode('sess-auto', true);
    const ask = buildTools(manager).find((tool) => tool.name === 'codex_ask');
    const result = await ask.execute({ message: 'hello' }, execFor());
    assert.equal(result.code, 'CODEX_QUOTA_EXCEEDED');
    const state = manager.autoStateFor('sess-auto');
    assert.equal(state.state, 'waiting');
    assert.equal(clock.timers.length, 1);
    assert.ok(Math.abs(clock.timers[0].ms - AUTO_RESUME_DELAY_MS) < 5000, `delay=${clock.timers[0].ms}`);
    assert.equal(state.due_at, autoDueAt(state.failed_at));
  } finally {
    if (manager) await manager.dispose();
    rmSync(workspace, { recursive: true, force: true });
  }
});

test('at the due time advisor sends the prepared CONTINUE.md on the bound thread and marks sent', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'advisor-auto-send-'));
  const clock = fakeTimers(Date.now());
  let manager;
  try {
    ({ manager } = managerWithClock('normal', workspace, clock));
    await manager.ask({ message: 'original task' }, execFor());
    const record = manager.store.get('sess-auto');
    mkdirSync(join(record.cwd, '.codex-handoff'), { recursive: true });
    writeFileSync(join(record.cwd, '.codex-handoff', 'CONTINUE.md'), 'Continue the interrupted task with checkpoint B.\n');
    manager.setAutoMode('sess-auto', true);
    manager.recordAutoQuotaFailure('sess-auto', { failedAt: new Date(T0).toISOString(), threadId: record.threadId });
    assert.equal(manager.snapshot({}, execFor()).auto_mode.state, 'waiting');
    assert.equal(clock.timers.length, 1);
    await clock.timers[0].fn();
    const state = manager.autoStateFor('sess-auto');
    assert.equal(state.state, 'sent');
    const snap = manager.snapshot({}, execFor());
    assert.match(snap.last_ask, /Codex quota auto-resume/);
    assert.match(snap.last_ask, /checkpoint B/);
    assert.match(snap.last_answer, /Continue the interrupted task/);
    assert.equal(snap.thread_id, record.threadId);
  } finally {
    if (manager) await manager.dispose();
    rmSync(workspace, { recursive: true, force: true });
  }
});
