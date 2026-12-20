import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AdvisorManager,
  isPathInside,
  renderToolResult,
  resolveConfig,
  resolveDeveloperInstructions,
  resolveUsagePrompt,
} from '../lib/manager.mjs';
import {
  defaultCatalogModel,
  isKnownModel,
  latestByFamily,
  resolveFamilyModel,
} from '../lib/models.mjs';
import { AdvisorStore } from '../lib/store.mjs';
import { nodeSpawn } from '../lib/spawn.mjs';

const FAKE = fileURLToPath(new URL('./fake-app-server.mjs', import.meta.url));
const SESSION = 'sess-patch';
const LUNA_ONLY = [
  { id: 'gpt-6-luna', hidden: false },
  { id: 'gpt-5.6-luna', hidden: false, isDefault: true },
];

const execFor = (id = SESSION) => ({ agent: { id }, signal: new AbortController().signal });

function tempBase() {
  return mkdtempSync(join(tmpdir(), 'advisor-patch-'));
}

function makeManagerFor(base, { extra = {}, models = null } = {}) {
  const stateDir = join(base, 'state');
  mkdirSync(stateDir, { recursive: true });
  const fakeStatePath = join(base, 'fake-codex-state.json');
  const store = new AdvisorStore({ dir: stateDir });
  store.load();
  const config = resolveConfig({
    codexArgv: [process.execPath, FAKE],
    stateDir,
    defaultWaitSeconds: 30,
    maxWaitSeconds: 30,
    idleRecycleMs: 0,
    quotaCheckTtlMs: 0,
    approvalForExpensive: false,
    env: {
      FAKE_CODEX_STATE: fakeStatePath,
      FAKE_CODEX_MODE: 'normal',
      FAKE_CODEX_TURN_DELAY_MS: '20',
      ...(models ? { FAKE_CODEX_MODELS: JSON.stringify(models) } : {}),
    },
    ...extra,
  });
  const manager = new AdvisorManager({
    ctx: {},
    config,
    store,
    logger: () => {},
    spawn: nodeSpawn(),
    cwdResolver: async () => process.cwd(),
  });
  return { manager, store, config, stateDir, fakeStatePath };
}

function fakeRequests(fakeStatePath, method) {
  const state = JSON.parse(readFileSync(fakeStatePath, 'utf8'));
  return state.requests.filter((request) => request.method === method);
}

function makeRoots(base) {
  const root = join(base, 'roots');
  mkdirSync(root, { recursive: true });
  return root;
}

// --- per-call cwd ---------------------------------------------------------

test('per-call cwd is disabled while allowedCwdRoots is empty', async () => {
  const base = tempBase();
  const child = join(base, 'work');
  mkdirSync(child);
  const { manager } = makeManagerFor(base);
  await assert.rejects(
    manager.ask({ message: 'hello', cwd: child, new_thread: true }, execFor()),
    (err) => err.code === 'CODEX_CWD_NOT_ALLOWED',
  );
  await manager.dispose();
});

test('per-call cwd inside allowedCwdRoots is bound to the thread', async () => {
  const base = tempBase();
  const root = makeRoots(base);
  const child = join(root, 'candidate');
  mkdirSync(child);
  const { manager, store, fakeStatePath } = makeManagerFor(base, { extra: { allowedCwdRoots: [root] } });

  const result = await manager.ask({ message: 'port here', cwd: child, new_thread: true }, execFor());
  assert.equal(result.status, 'completed');
  assert.equal(store.get(SESSION).cwd, realpathSync(child));
  const starts = fakeRequests(fakeStatePath, 'thread/start');
  assert.equal(starts.length, 1);
  assert.equal(starts[0].params.cwd, realpathSync(child));

  const status = await manager.status({}, execFor());
  assert.equal(status.thread.cwd, realpathSync(child));
  assert.equal(status.threads.find((thread) => thread.threadId === result.thread_id).cwd, realpathSync(child));

  const followUp = await manager.ask({ message: 'again', cwd: child }, execFor());
  assert.equal(followUp.status, 'completed');
  assert.equal(followUp.thread_id, result.thread_id);

  const other = join(root, 'other');
  mkdirSync(other);
  const reset = await manager.reset({ reason: 'fresh directory', cwd: other }, execFor());
  assert.equal(reset.status, 'reset');
  assert.equal(store.get(SESSION).cwd, realpathSync(other));
  await manager.dispose();
});

test('outside, sibling-prefix, relative, missing and file cwds are rejected', async () => {
  const base = tempBase();
  const root = makeRoots(base);
  const outside = join(base, 'outside');
  mkdirSync(outside);
  const sibling = join(base, 'roots-other');
  mkdirSync(sibling);
  const file = join(root, 'file.txt');
  writeFileSync(file, 'x');
  const { manager, store } = makeManagerFor(base, { extra: { allowedCwdRoots: [root] } });

  for (const cwd of [outside, sibling]) {
    await assert.rejects(
      manager.ask({ message: 'no', cwd, new_thread: true }, execFor()),
      (err) => err.code === 'CODEX_CWD_NOT_ALLOWED',
    );
  }
  for (const cwd of ['relative-dir', join(root, 'missing'), file, '']) {
    if (cwd === '') continue;
    await assert.rejects(
      manager.ask({ message: 'no', cwd, new_thread: true }, execFor()),
      (err) => err.code === 'CODEX_CWD_INVALID',
    );
  }
  assert.equal(store.get(SESSION), null);
  assert.equal(isPathInside(root, join(root, 'child')), true);
  assert.equal(isPathInside(root, root), true);
  assert.equal(isPathInside(root, sibling), false);
  assert.equal(isPathInside(root, outside), false);

  const atRoot = await manager.ask({ message: 'at the root', cwd: root, new_thread: true }, execFor());
  assert.equal(atRoot.status, 'completed');
  assert.equal(store.get(SESSION).cwd, realpathSync(root));
  await manager.dispose();
});

test('a directory link inside an allowed root cannot escape it', async (t) => {
  const base = tempBase();
  const root = makeRoots(base);
  const outside = join(base, 'outside');
  mkdirSync(outside);
  const link = join(root, 'link');
  try {
    symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (err) {
    t.skip(`cannot create directory link: ${err.message}`);
    return;
  }
  const { manager } = makeManagerFor(base, { extra: { allowedCwdRoots: [root] } });
  await assert.rejects(
    manager.ask({ message: 'escape', cwd: link, new_thread: true }, execFor()),
    (err) => err.code === 'CODEX_CWD_NOT_ALLOWED',
  );
  await manager.dispose();
});

test('switching directories on an existing thread requires a new thread', async () => {
  const base = tempBase();
  const root = makeRoots(base);
  const a = join(root, 'a');
  const b = join(root, 'b');
  mkdirSync(a);
  mkdirSync(b);
  const { manager, store } = makeManagerFor(base, { extra: { allowedCwdRoots: [root] } });

  const first = await manager.ask({ message: 'port a', cwd: a, new_thread: true, label: 'Port A' }, execFor());
  assert.equal(first.status, 'completed');

  await assert.rejects(
    manager.ask({ message: 'port b in a?', cwd: b }, execFor()),
    (err) => err.code === 'CODEX_CWD_MISMATCH' && err.details.thread_id === first.thread_id,
  );

  const second = await manager.ask({ message: 'port b', cwd: b, new_thread: true, label: 'Port B' }, execFor());
  assert.equal(second.status, 'completed');
  assert.notEqual(second.thread_id, first.thread_id);
  assert.equal(store.get(SESSION).cwd, realpathSync(b));

  await assert.rejects(
    manager.ask({ message: 'wrong directory for Port A', thread: 'Port A', cwd: b }, execFor()),
    (err) => err.code === 'CODEX_CWD_MISMATCH',
  );
  await manager.dispose();
});

// --- model family fallback ------------------------------------------------

test('model helpers fall back only when a catalog is known', () => {
  assert.equal(resolveFamilyModel('terra', LUNA_ONLY), 'gpt-5.6-luna');
  assert.equal(resolveFamilyModel('terra', LUNA_ONLY, 'gpt-6-luna'), 'gpt-6-luna');
  assert.equal(resolveFamilyModel('terra', LUNA_ONLY, 'gpt-6.1-sol'), 'gpt-5.6-luna');
  assert.equal(resolveFamilyModel('terra', [], ''), 'gpt-6.1-terra');
  assert.equal(resolveFamilyModel('terra', null, ''), 'gpt-6.1-terra');
  assert.equal(defaultCatalogModel(LUNA_ONLY), 'gpt-5.6-luna');
  assert.equal(defaultCatalogModel([{ id: 'hidden-only', hidden: true }]), null);
  assert.deepEqual(latestByFamily(LUNA_ONLY), {
    astra: 'gpt-5.6-luna',
    sol: 'gpt-5.6-luna',
    terra: 'gpt-5.6-luna',
    luna: 'gpt-6-luna',
  });
  assert.equal(isKnownModel('gpt-6.1-sol', LUNA_ONLY), false);
  assert.equal(isKnownModel('gpt-6.1-sol', []), true);
  assert.equal(isKnownModel('gpt-6-luna', LUNA_ONLY), true);
  assert.equal(isKnownModel('luna', []), true);
});

test('a missing model family falls back to the account default and reports it', async () => {
  const base = tempBase();
  const { manager } = makeManagerFor(base, { models: LUNA_ONLY });
  const result = await manager.ask({ message: 'port the release', purpose: 'implement' }, execFor());
  assert.equal(result.status, 'completed');
  assert.equal(result.model, 'gpt-5.6-luna');
  // The luna family is floored at max effort even though implement asks for medium.
  assert.equal(result.effort, 'max');
  assert.deepEqual(result.model_fallback, { requested_family: 'sol', resolved_model: 'gpt-5.6-luna' });
  const text = renderToolResult('codex_ask', result)[0].text;
  assert.match(text, /model: gpt-5\.6-luna\s+effort: max/);
  assert.match(text, /model fallback: requested sol family, using gpt-5\.6-luna/);
  await manager.dispose();
});

test('configured fallbackModel wins when the family is missing, and is reported', async () => {
  const base = tempBase();
  const { manager } = makeManagerFor(base, { models: LUNA_ONLY, extra: { fallbackModel: 'luna' } });
  const general = await manager.ask({ message: 'general question', purpose: 'general' }, execFor());
  assert.equal(general.model, 'gpt-6-luna');
  assert.deepEqual(general.model_fallback, { requested_family: 'terra', resolved_model: 'gpt-6-luna' });

  const alias = await manager.ask({ message: 'pin sol', model: 'sol', new_thread: true }, execFor());
  assert.equal(alias.model, 'gpt-6-luna');
  assert.deepEqual(alias.model_fallback, { requested_family: 'sol', resolved_model: 'gpt-6-luna' });

  const exact = await manager.ask({ message: 'pin luna', model: 'gpt-6-luna', new_thread: true }, execFor());
  assert.equal(exact.model, 'gpt-6-luna');
  assert.equal(exact.model_fallback, undefined);

  await assert.rejects(
    manager.ask({ message: 'old static id', model: 'gpt-6.1-sol', new_thread: true }, execFor('sess-old')),
    (err) => err.code === 'CODEX_BAD_ARGS' && /unknown model/.test(err.message),
  );
  await manager.dispose();
});

test('an unavailable configured fallbackModel is skipped for the account default', async () => {
  const base = tempBase();
  const { manager } = makeManagerFor(base, { models: LUNA_ONLY, extra: { fallbackModel: 'gpt-6.1-sol' } });
  const result = await manager.ask({ message: 'general question', purpose: 'general' }, execFor());
  assert.equal(result.model, 'gpt-5.6-luna');
  assert.equal(result.model_fallback.requested_family, 'terra');
  await manager.dispose();
});

test('a fallback to the cheap family does not wait for expensive-model approval', async () => {
  const base = tempBase();
  const { manager } = makeManagerFor(base, { models: LUNA_ONLY, extra: { approvalForExpensive: true } });
  const result = await manager.ask({ message: 'port the release', purpose: 'implement' }, execFor());
  assert.equal(result.status, 'completed');
  assert.equal(result.model, 'gpt-5.6-luna');
  assert.equal(manager.pendingApprovalFor(SESSION), null);
  await manager.dispose();
});

// --- configurable prompt text --------------------------------------------

test('developer instructions follow config: built-in, custom and disabled', async () => {
  const baseDefault = tempBase();
  const builtIn = makeManagerFor(baseDefault);
  await builtIn.manager.ask({ message: 'one' }, execFor());
  assert.match(fakeRequests(builtIn.fakeStatePath, 'thread/start')[0].params.developerInstructions, /answer in English/);
  await builtIn.manager.ask({ message: 'follow-up' }, execFor());
  assert.match(fakeRequests(builtIn.fakeStatePath, 'thread/resume')[0].params.developerInstructions, /answer in English/);
  await builtIn.manager.dispose();

  const baseCustom = tempBase();
  const custom = '你是 DSH 派来的移植工人。直接修改工作目录里的文件，并用中文简短汇报。';
  const configured = makeManagerFor(baseCustom, { extra: { developerInstructions: custom } });
  await configured.manager.ask({ message: 'one' }, execFor());
  assert.equal(fakeRequests(configured.fakeStatePath, 'thread/start')[0].params.developerInstructions, custom);
  await configured.manager.ask({ message: 'again' }, execFor());
  assert.equal(fakeRequests(configured.fakeStatePath, 'thread/resume')[0].params.developerInstructions, custom);
  await configured.manager.reset({ reason: 'fresh' }, execFor());
  assert.equal(fakeRequests(configured.fakeStatePath, 'thread/start')[1].params.developerInstructions, custom);
  await configured.manager.dispose();

  const baseDisabled = tempBase();
  const disabled = makeManagerFor(baseDisabled, { extra: { developerInstructions: '' } });
  await disabled.manager.ask({ message: 'one' }, execFor());
  assert.equal('developerInstructions' in fakeRequests(disabled.fakeStatePath, 'thread/start')[0].params, false);
  await disabled.manager.ask({ message: 'again' }, execFor());
  assert.equal('developerInstructions' in fakeRequests(disabled.fakeStatePath, 'thread/resume')[0].params, false);
  await disabled.manager.reset({ reason: 'fresh' }, execFor());
  assert.equal('developerInstructions' in fakeRequests(disabled.fakeStatePath, 'thread/start')[1].params, false);
  await disabled.manager.dispose();
});

test('usage prompt is configurable and reflects cwd/approval settings', () => {
  const defaults = resolveConfig({});
  assert.match(resolveUsagePrompt(defaults), /## Codex advisor/);
  assert.match(resolveUsagePrompt(defaults), /per-call `cwd` is disabled/);
  assert.match(resolveUsagePrompt(defaults), /need the user to approve/);

  const configured = resolveConfig({ allowedCwdRoots: ['D:\\work'], approvalForExpensive: false });
  const text = resolveUsagePrompt(configured);
  assert.match(text, /allowedCwdRoots/);
  assert.match(text, /approvalForExpensive=false/);
  assert.doesNotMatch(text, /need the user to approve/);
  assert.match(text, /model_fallback/);

  assert.equal(resolveUsagePrompt(resolveConfig({ usagePrompt: 'CUSTOM USAGE' })), 'CUSTOM USAGE');
  assert.equal(resolveUsagePrompt(resolveConfig({ usagePrompt: '' })), '');
  assert.equal(resolveDeveloperInstructions(defaults), resolveDeveloperInstructions(resolveConfig({ developerInstructions: null })));
  assert.equal(resolveDeveloperInstructions(resolveConfig({ developerInstructions: '  custom  ' })), 'custom');
  assert.equal(resolveDeveloperInstructions(resolveConfig({ developerInstructions: '' })), '');

  assert.throws(() => resolveConfig({ allowedCwdRoots: 'D:\\work' }), (err) => err.code === 'CODEX_BAD_CONFIG');
  assert.throws(() => resolveConfig({ allowedCwdRoots: [''] }), (err) => err.code === 'CODEX_BAD_CONFIG');
  assert.throws(() => resolveConfig({ developerInstructions: 5 }), (err) => err.code === 'CODEX_BAD_CONFIG');
  assert.throws(() => resolveConfig({ usagePrompt: {} }), (err) => err.code === 'CODEX_BAD_CONFIG');
  assert.throws(() => resolveConfig({ fallbackModel: [] }), (err) => err.code === 'CODEX_BAD_CONFIG');
});

test('danger-full-access requires explicit opt-in and is passed to the thread', async () => {
  assert.throws(
    () => resolveConfig({ sandbox: 'danger-full-access' }),
    (err) => err.code === 'CODEX_BAD_CONFIG' && /allowDangerFullAccess/.test(err.message),
  );
  assert.throws(() => resolveConfig({ allowDangerFullAccess: 'yes' }), (err) => err.code === 'CODEX_BAD_CONFIG');
  const base = tempBase();
  const { manager, fakeStatePath } = makeManagerFor(base, { extra: { sandbox: 'danger-full-access', allowDangerFullAccess: true } });
  const result = await manager.ask({ message: 'opt in' }, execFor());
  assert.equal(result.status, 'completed');
  assert.equal(fakeRequests(fakeStatePath, 'thread/start')[0].params.sandbox, 'danger-full-access');
  assert.match(resolveUsagePrompt(resolveConfig({ sandbox: 'danger-full-access', allowDangerFullAccess: true })), /danger-full-access/);
  await manager.dispose();
});
