import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AUTO_RESET_GRACE_MS,
  AUTO_RESUME_DELAY_MS,
  AutoResume,
  autoDueAt,
  autoHandoffReady,
  autoWorkspaceAllowed,
  buildAutoContinueDSHPrompt,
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

test('auto due is reset+1 minute when known, and falls back to 5 hours 01 minute', () => {
  assert.equal(AUTO_RESUME_DELAY_MS, 18_060_000);
  assert.equal(AUTO_RESET_GRACE_MS, 60_000);
  assert.equal(autoDueAt('2026-12-22T17:00:00.000Z'), '2026-12-22T22:01:00.000Z');
  assert.equal(autoDueAt({ failedAt: '2026-12-22T17:00:00.000Z', resetAt: '2026-12-22T20:23:56.000Z' }), '2026-12-22T20:24:56.000Z');
});

test('authorization is per session; a failure waits for handoff files before scheduling', () => {
  const seen = [];
  const { auto, clock } = makeAuto((key, state) => { seen.push([key, state.state]); });
  assert.equal(auto.stateFor('s1').enabled, false);
  assert.equal(auto.setEnabled('s1', true).state, 'armed');
  assert.equal(auto.stateFor('s2').enabled, false);
  assert.equal(auto.noteFailure('s1', { failedAt: '2026-12-22T17:00:00.000Z', threadId: 't1', resetAt: null, workspace: 'D:\\work' }).state, 'waiting_handoff');
  assert.equal(auto.stateFor('s2').state, 'off');
  assert.equal(clock.timers.length, 0, 'failure alone must not arm a timer');
  assert.equal(auto.hasWaiting(), true);
  auto.noteFailure('s1', { failedAt: '2026-12-22T17:00:00.000Z', threadId: 't1', resetAt: null, workspace: 'D:\\work' });
  assert.equal(auto.stateFor('s1').state, 'waiting_handoff', 'repeated poll stays file-gated');
  const armed = auto.markHandoffReady('s1');
  assert.equal(armed.state, 'waiting');
  assert.equal(clock.timers.length, 1);
  assert.equal(clock.timers[0].ms, AUTO_RESUME_DELAY_MS);
  assert.equal(armed.due_at, '2026-12-22T22:01:00.000Z');
  assert.equal(armed.workspace, 'D:\\work');
  assert.deepEqual(seen, []);
});

test('acknowledged handoff files then off/on requires file validation again', async () => {
  const received = [];
  const { auto, clock } = makeAuto((key, state) => { received.push([key, state.state]); });
  const failedAt = '2026-12-22T17:00:00.000Z';
  auto.setEnabled('s1', true);
  auto.noteFailure('s1', { failedAt, threadId: 't1', workspace: 'D:\\work' });
  assert.equal(clock.timers.length, 0);
  assert.equal(auto.markHandoffReady('s1').state, 'waiting');
  const first = clock.timers[0];
  assert.equal(first.ms, AUTO_RESUME_DELAY_MS);
  assert.equal(auto.setEnabled('s1', false).state, 'off');
  assert.equal(first.cancelled, true);
  const on = auto.setEnabled('s1', true);
  assert.equal(on.state, 'waiting_handoff', 'remembered failure is file-gated again after being off');
  assert.equal(clock.timers.length, 1);
  assert.equal(auto.markHandoffReady('s1').state, 'waiting');
  assert.equal(clock.timers.length, 2);
  await clock.timers[1].fn();
  assert.deepEqual(received, [['s1', 'sending']]);
  assert.equal(auto.stateFor('s1').state, 'sent');
  assert.ok(auto.stateFor('s1').last_sent_at);
  auto.noteFailure('s1', { failedAt, threadId: 't1', workspace: 'D:\\work' });
  assert.equal(clock.timers.length, 2);
  assert.equal(auto.stateFor('s1').state, 'sent');
  await clock.timers[1].fn();
  assert.equal(received.length, 1);
});

test('a completed turn supersedes a pending quota failure or timer', () => {
  const { auto, clock } = makeAuto(async () => {});
  auto.setEnabled('s1', true);
  auto.noteFailure('s1', { failedAt: '2026-12-22T17:00:00.000Z', threadId: 't1', workspace: 'D:\\work' });
  assert.equal(auto.hasWaiting(), true);
  assert.equal(auto.markSuccess('s1').state, 'armed');
  assert.equal(clock.timers.length, 0);
  assert.equal(auto.hasWaiting(), false);
  auto.noteFailure('s1', { failedAt: '2026-12-22T18:00:00.000Z', threadId: 't1', workspace: 'D:\\work' });
  assert.equal(auto.stateFor('s1').state, 'waiting_handoff');
  auto.markHandoffReady('s1');
  assert.equal(clock.timers.length, 1);
  assert.equal(auto.markSuccess('s1').state, 'armed');
  assert.equal(clock.timers[0].cancelled, true);
});

test('a failed automatic wake becomes visibly failed and does not loop by itself', async () => {
  let calls = 0;
  const { auto, clock } = makeAuto(async () => { calls += 1; const err = new Error('network reset'); err.code = 'CODEX_NETWORK'; throw err; });
  auto.setEnabled('s1', true);
  auto.noteFailure('s1', { failedAt: '2026-12-22T17:00:00.000Z', threadId: 't1', workspace: 'D:\\work' });
  auto.markHandoffReady('s1');
  const result = await clock.timers[0].fn();
  assert.equal(result.state, 'failed');
  assert.equal(calls, 1);
  assert.equal(result.last_error.code, 'CODEX_NETWORK');
  assert.match(result.last_error.message, /network reset/);
  assert.equal(clock.timers.length, 1);
  auto.setEnabled('s1', false); auto.setEnabled('s1', true);
  assert.equal(auto.stateFor('s1').state, 'waiting_handoff');
  assert.equal(clock.timers.length, 1);
  assert.equal(auto.markHandoffReady('s1').state, 'waiting');
  assert.equal(clock.timers.length, 2);
  auto.dispose();
  assert.equal(auto.stateFor('s1').enabled, false);
  assert.equal(clock.timers[1].cancelled, true);
});

test('auto workspace refuses DSH home and reads only fresh bounded regular handoff files', () => {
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
    const continueFile = join(workspace, '.codex-handoff', 'CONTINUE.md');
    writeFileSync(continueFile, 'Work only in this workspace.\nResume from checkpoint A.\n');
    assert.equal(autoHandoffReady(workspace), false, 'both files are required before arming');
    const progressFile = join(workspace, '.codex-handoff', 'PROGRESS.md');
    writeFileSync(progressFile, 'Verified state.\n');
    assert.equal(autoHandoffReady(workspace), true);
    assert.equal(autoHandoffReady(workspace, { notBefore: Date.now() + 3600000 }), false, 'stale files do not arm a new cycle');
    const text = buildAutoResumeMessage(workspace);
    assert.match(text, /\[Codex quota auto-resume\]/);
    assert.match(text, /BEGIN DSH CONTINUE HANDOFF/);
    assert.match(text, /Resume from checkpoint A/);
    assert.match(text, /NEW Codex conversation/);
    const fallback = buildAutoResumeMessage(join(base, 'no-handoff'));
    assert.match(fallback, /PROGRESS\.md/);
    assert.match(fallback, /one-minute buffer/);
    const prompt = buildAutoContinueDSHPrompt({
      workspace, failedAt: '2026-12-22T17:00:00.000Z', resetAt: '2026-12-22T20:23:56.000Z', dueAt: '2026-12-22T20:24:56.000Z',
    });
    assert.match(prompt, /new_thread: true/);
    assert.match(prompt, /NEW Codex thread\/conversation/);
    assert.match(prompt, /BEGIN MESSAGE FOR codex_ask/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

function managerWithClock(mode, workspace, clock) {
  const store = new AdvisorStore({ dir: join(workspace, 'advisor-state') });
  store.load();
  const prompts = [];
  const sessionWorkspace = { current: workspace };
  const ctx = {
    get(name) {
      if (name === 'agents') {
        return { get: (id) => id === 'sess-auto' ? { session: { header: { cwd: sessionWorkspace.current } } } : undefined };
      }
      if (name === 'sessionController') {
        return {
          _prompts: prompts,
          prompt: async (request) => { prompts.push(request); return { accepted: true }; },
        };
      }
      return undefined;
    },
  };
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
    ctx, config, store, logger: () => {}, spawn: nodeSpawn(), cwdResolver: async () => workspace,
  });
  manager.auto = new AutoResume({
    onDue: (key) => manager.autoContinue(key),
    now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
    log: () => {},
  });
  return { manager, store, prompts, sessionWorkspace };
}
const execFor = (id = 'sess-auto') => ({ agent: { id }, signal: new AbortController().signal });
function writeHandoff(workspace, manager, label = 'checkpoint B') {
  mkdirSync(join(workspace, '.codex-handoff'), { recursive: true });
  const state = manager.autoStateFor('sess-auto');
  const nextText = `Continue the interrupted task with ${label} and verify its actual result before reporting.`;
  const progress = [
    '# PROGRESS — new-window handoff contract v1.0.0',
    '',
    '## 项目目标与边界',
    `The project goal is to finish the test fixture ${label}. This is a real project-state document, not a plugin self-test. It must not claim work is verified without evidence.`,
    '',
    '## 权威输入',
    '- `project.md` is the current project brief for this fixture; all status below comes from that input.',
    '',
    '## 当前阶段与任务状态',
    '- Phase phase-1: one task accepted, none in progress, no rework, no blockers and none not started.',
    '',
    '## 已验证与证据',
    '- The fixture input exists at project.md and the task ledger reports one accepted task.',
    '',
    '## 变更文件',
    '- The handoff files in .codex-handoff are generated for this incident; no project source was changed.',
    '',
    '## 测试与未验证',
    '- No project test was executed here; this is recorded as an explicit unverified item, not a pass.',
    '- Unknown: whether the next tool call succeeds; we will verify its actual result in the new window.',
    '',
    '## 阻塞与下一步',
    `- The only next step is: ${nextText}`,
    '',
  ].join('\n');
  const cont = [
    '# CONTINUE — 新 Codex 窗口续跑',
    '',
    `Work only in: ${workspace}`,
    'Read PROGRESS.md and MANIFEST.json first; do not resume the old long conversation.',
    '',
    '## 开工定位',
    '- You are in phase-1. The test fixture has one accepted task and no known blockers. Read project.md before acting.',
    '',
    '## 当前任务',
    '- Verify the accepted task and execute only the first step below; do not widen the task scope.',
    '',
    '## 约束和授权',
    '- Only the listed workspace is writable. No real user data or secrets are in scope. Anything not listed is unauthorized.',
    '',
    '## 第一步',
    nextText,
    '',
    '## 不要做',
    '- Do not retry the old quota-exhausted thread, do not infer success without output, and do not modify unrelated files.',
    '',
  ].join('\n');
  const progressPath = join(workspace, '.codex-handoff', 'PROGRESS.md');
  const continuePath = join(workspace, '.codex-handoff', 'CONTINUE.md');
  const projectPath = join(workspace, 'project.md');
  writeFileSync(projectPath, 'Current fixture project brief: verify the accepted task.\n');
  writeFileSync(progressPath, progress);
  writeFileSync(continuePath, cont);
  const digest = (buffer) => createHash('sha256').update(buffer).digest('hex');
  const manifest = {
    schema: 'dsh.codex.quota-handoff', version: '1.0.0',
    incident: { id: state.incident_id, failed_at: state.failed_at, reset_at: state.reset_at },
    workspace, generated_at: new Date().toISOString(),
    project: {
      name: 'Contract fixture project', goal: 'Verify the new-window handoff contract fixture using observed evidence only.',
      constraints: ['stay inside this workspace', 'do not claim an unrun test passed'],
      authoritative_inputs: [{ path: 'project.md', role: 'current fixture brief', sha256: digest(Buffer.from('Current fixture project brief: verify the accepted task.\n')) }],
    },
    phase: { id: 'phase-1', summary: 'One accepted task; no blockers; the fixture is ready for its documented next check.' },
    tasks: { source: 'project.md', as_of: new Date().toISOString(), total: 1, accepted: ['T0 fixture task'], in_progress: [], rework: [], blocked: [], not_started: [] },
    changes: ['No project source changed; only .codex-handoff fixture files were created.'],
    tests: ['No project test was run in this fixture; recorded as unverified, not as a pass.'],
    verified: [{ claim: 'The project brief and task ledger exist and were read.', evidence: 'project.md' }],
    unverified: [{ item: 'Whether the next check succeeds', reason: 'The check must be run in the new window.' }],
    blockers: [],
    next_step: { id: 'N1', text: nextText },
    files: {
      progress: { path: 'PROGRESS.md', bytes: Buffer.byteLength(progress), sha256: digest(Buffer.from(progress)) },
      continue: { path: 'CONTINUE.md', bytes: Buffer.byteLength(cont), sha256: digest(Buffer.from(cont)) },
    },
  };
  writeFileSync(join(workspace, '.codex-handoff', 'MANIFEST.json'), JSON.stringify(manifest, null, 2) + '\n');
}

test('quota failure through a codex_ask call waits for DSH handoff files before arming an automatic wake', async () => {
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
    assert.equal(state.state, 'waiting_handoff');
    assert.equal(state.workspace, workspace);
    assert.equal(clock.timers.length, 0, 'no wait timer before PROGRESS.md and CONTINUE.md exist');
    writeHandoff(workspace, manager);
    await manager.checkAutoHandoffs();
    const armed = manager.autoStateFor('sess-auto');
    assert.equal(armed.state, 'waiting');
    assert.equal(clock.timers.length, 1);
    assert.equal(armed.due_at, new Date(Date.parse(armed.reset_at) + AUTO_RESET_GRACE_MS).toISOString());
    assert.ok(clock.timers[0].ms > 0);
  } finally {
    if (manager) await manager.dispose();
    rmSync(workspace, { recursive: true, force: true });
  }
});

test('at due time the authorized DSH session is woken to start a NEW thread, never the old thread', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'advisor-auto-send-'));
  const clock = fakeTimers(Date.now());
  let manager;
  try {
    ({ manager } = managerWithClock('normal', workspace, clock));
    await manager.ask({ message: 'original task' }, execFor());
    const record = manager.store.get('sess-auto');
    const failedAt = new Date(Date.now() - 1000).toISOString();
    const resetAt = new Date(Date.now() + 60_000).toISOString();
    manager.setAutoMode('sess-auto', true);
    manager.recordAutoQuotaFailure('sess-auto', { failedAt, resetAt, threadId: record.threadId, workspace });
    writeHandoff(workspace, manager);
    await manager.checkAutoHandoffs();
    assert.equal(manager.snapshot({}, execFor()).auto_mode.state, 'waiting');
    await clock.timers[0].fn();
    const state = manager.autoStateFor('sess-auto');
    assert.equal(state.state, 'sent');
    const prompts = manager.ctx.get('sessionController')._prompts ?? [];
    assert.equal(prompts.length, 1);
    assert.equal(prompts[0].sessionId, 'sess-auto');
    const text = prompts[0].content[0].text;
    assert.match(text, /new_thread: true/);
    assert.ok(text.includes(JSON.stringify(workspace)), 'the wake prompt must pass the validated workspace as explicit cwd');
    assert.match(text, /BEGIN MESSAGE FOR codex_ask/);
    assert.match(text, /checkpoint B/);
    assert.match(text, /never resume the old quota-exhausted thread/i);
    assert.equal(manager.snapshot({}, execFor()).last_ask, 'original task');
    assert.equal(manager.snapshot({}, execFor()).thread_id, record.threadId);
  } finally {
    if (manager) await manager.dispose();
    rmSync(workspace, { recursive: true, force: true });
  }
});

test('auto resume refuses the due-time wake if the DSH session workspace changed after verification', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'advisor-auto-workspace-'));
  const other = mkdtempSync(join(tmpdir(), 'advisor-auto-other-'));
  const clock = fakeTimers(Date.now());
  let manager;
  try {
    let sessionWorkspace;
    ({ manager, sessionWorkspace } = managerWithClock('normal', workspace, clock));
    manager.setAutoMode('sess-auto', true);
    manager.recordAutoQuotaFailure('sess-auto', {
      failedAt: new Date(Date.now() - 1000).toISOString(),
      resetAt: new Date(Date.now() + 60_000).toISOString(),
      threadId: 'thread-old', workspace,
    });
    writeHandoff(workspace, manager);
    await manager.checkAutoHandoffs();
    assert.equal(manager.autoStateFor('sess-auto').state, 'waiting');
    sessionWorkspace.current = other;
    await clock.timers[0].fn();
    const state = manager.autoStateFor('sess-auto');
    assert.equal(state.state, 'failed');
    assert.equal(state.last_error.code, 'CODEX_AUTO_WORKSPACE_CHANGED');
    assert.equal(manager.ctx.get('sessionController')._prompts.length, 0);
  } finally {
    if (manager) await manager.dispose();
    rmSync(workspace, { recursive: true, force: true });
    rmSync(other, { recursive: true, force: true });
  }
});

test('an external Codex hook failure arms auto only for a DSH session authorized for the same workspace', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'advisor-auto-external-'));
  const clock = fakeTimers(Date.now());
  let manager;
  try {
    ({ manager } = managerWithClock('normal', workspace, clock));
    manager.setAutoMode('sess-auto', true);
    assert.equal(manager.autoStateFor('sess-auto').workspace, workspace);
    assert.deepEqual(manager.auto.keysForWorkspace(join(workspace, 'other')), []);
    const failedAt = new Date(Date.now() - 1000).toISOString();
    const affected = manager.noteExternalQuotaFailure({ workspace, failedAt, resetAt: new Date(Date.now() + 60000).toISOString(), threadId: 'external-thread' });
    assert.deepEqual(affected, ['sess-auto']);
    assert.equal(manager.autoStateFor('sess-auto').state, 'waiting_handoff');
    assert.equal(clock.timers.length, 0);
    // A DSH-path duplicate for the same live cycle must not create another wait.
    assert.deepEqual(manager.noteExternalQuotaFailure({ workspace, failedAt, threadId: 'external-thread' }), []);
    writeHandoff(workspace, manager, 'external checkpoint');
    await manager.checkAutoHandoffs();
    assert.equal(manager.autoStateFor('sess-auto').state, 'waiting');
    assert.equal(clock.timers.length, 1);
  } finally {
    if (manager) await manager.dispose();
    rmSync(workspace, { recursive: true, force: true });
  }
});

test('the contract gate rejects old two-file handoffs and placeholder or hash-only content', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'advisor-auto-contract-'));
  const clock = fakeTimers(Date.now());
  let manager;
  try {
    ({ manager } = managerWithClock('normal', workspace, clock));
    manager.setAutoMode('sess-auto', true);
    manager.recordAutoQuotaFailure('sess-auto', {
      failedAt: new Date(Date.now() - 1000).toISOString(),
      resetAt: new Date(Date.now() + 60_000).toISOString(),
      threadId: 'thread-old', workspace,
    });
    mkdirSync(join(workspace, '.codex-handoff'), { recursive: true });
    writeFileSync(join(workspace, '.codex-handoff', 'PROGRESS.md'), 'Progress for the task.\n');
    writeFileSync(join(workspace, '.codex-handoff', 'CONTINUE.md'), 'Continue the interrupted task.\n');
    await manager.checkAutoHandoffs();
    assert.equal(manager.autoStateFor('sess-auto').state, 'waiting_handoff');
    assert.equal(manager.autoStateFor('sess-auto').handoff_validation.primary_code, 'E_FILE_MISSING');
    assert.equal(clock.timers.length, 0, 'the old existence-only bundle cannot arm a timer');

    writeHandoff(workspace, manager);
    const progress = join(workspace, '.codex-handoff', 'PROGRESS.md');
    writeFileSync(progress, readFileSync(progress, 'utf8') + '\ntampered after manifest\n');
    await manager.checkAutoHandoffs();
    assert.equal(manager.autoStateFor('sess-auto').state, 'waiting_handoff');
    assert.equal(manager.autoStateFor('sess-auto').handoff_validation.primary_code, 'E_HASH');
    assert.equal(clock.timers.length, 0);

    writeHandoff(workspace, manager);
    await manager.checkAutoHandoffs();
    assert.equal(manager.autoStateFor('sess-auto').state, 'waiting');
    assert.equal(clock.timers.length, 1);
  } finally {
    if (manager) await manager.dispose();
    rmSync(workspace, { recursive: true, force: true });
  }
});
