/**
 * Codex advisor manager + tool definitions.
 *
 * One app-server child per DSH Host, one persistent Codex thread per DSH
 * session, plus a durable binding so a DSH restart resumes the same thread.
 */
import { createRequire } from 'node:module';
import { existsSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { delimiter, dirname, isAbsolute, join, posix as pathPosix, relative, resolve as resolvePath, sep, win32 as pathWin32 } from 'node:path';
import { CodexAppServer } from './codex.mjs';
import {
  FALLBACK_MODEL,
  MODEL_FAMILIES,
  catalogFromResponse,
  isKnownModel,
  latestByFamily,
  normalizeFamily,
  resolveFamilyModel,
  resolveRequestedModel,
} from './models.mjs';
import { quotaSummary } from './quota.mjs';
import { AUTO_HANDOFF_DIR, AutoResume, autoHandoffReady, autoWorkspaceAllowed, buildAutoContinueDSHPrompt } from './auto.mjs';
import { validateHandoffBundle } from './handoff-contract.mjs';

export const PLUGIN_VERSION = '0.15.0';
export const TOOL_NAMES = Object.freeze(['codex_ask', 'codex_poll', 'codex_cancel', 'codex_status', 'codex_quota', 'codex_history', 'codex_reset']);

const DEFAULTS = Object.freeze({
  enabled: true,
  codexCommand: '',
  codexArgv: null,
  codexArgs: [],
  model: '',
  fallbackModel: '',
  reasoningEffort: '',
  cwd: '',
  allowedCwdRoots: [],
  sandbox: 'workspace-write',
  allowDangerFullAccess: false,
  approvalPolicy: 'never',
  developerInstructions: null,
  usagePrompt: null,
  defaultWaitSeconds: 180,
  maxWaitSeconds: 1800,
  turnTimeoutMs: 3600000,
  idleRecycleMs: 600000,
  maxConcurrentTurns: 1,
  maxThreads: 100,
  digestBytes: 4096,
  autoHandoffDir: '.codex-handoff',
  modelCatalogTtlMs: 300000,
  stateDir: '',
  promptSectionOrder: 137,
  quotaCheckTtlMs: 60000,
  quotaSpawnIntervalMs: 300000,
  approvalForExpensive: true,
  approvalWaitSeconds: 300,
  env: {},
});

const SANDBOXES = new Set(['read-only', 'workspace-write', 'danger-full-access']);
const APPROVALS = new Set(['never', 'on-request']);
// Everything above luna costs real quota; a human approves each ask.
const EXPENSIVE_FAMILIES = new Set(['terra', 'sol', 'astra']);

const EFFORT_CHOICES = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
const PURPOSE_CHOICES = Object.freeze([
  'architecture',
  'plan',
  'review',
  'accept',
  'implement',
  'debug',
  'verify',
  'routine',
  'explore',
  'general',
]);
const PURPOSE_POLICY = Object.freeze({
  architecture: { model: FALLBACK_MODEL.astra, family: 'astra', effort: 'max', label: 'hard architecture and irreversible tradeoffs' },
  plan: { model: FALLBACK_MODEL.astra, family: 'astra', effort: 'high', label: 'implementation strategy and sequencing' },
  review: { model: FALLBACK_MODEL.sol, family: 'sol', effort: 'max', label: 'independent correctness, security, or design review' },
  accept: { model: FALLBACK_MODEL.astra, family: 'astra', effort: 'high', label: 'final acceptance of completed work' },
  implement: { model: FALLBACK_MODEL.sol, family: 'sol', effort: 'medium', label: 'multi-file implementation with real integration risk' },
  debug: { model: FALLBACK_MODEL.sol, family: 'sol', effort: 'medium', label: 'root-cause investigation of a failing system' },
  explore: { model: FALLBACK_MODEL.terra, family: 'terra', effort: 'high', label: 'open-ended reconnaissance and option comparison with no production writes' },
  general: { model: FALLBACK_MODEL.terra, family: 'terra', effort: 'medium', label: 'fallback for cross-cutting work that fits no narrower intent' },
  verify: { model: FALLBACK_MODEL.luna, family: 'luna', effort: 'max', label: 'bounded test, CI, or reproduction verification' },
  routine: { model: FALLBACK_MODEL.luna, family: 'luna', effort: 'max', label: 'mechanical, high-certainty, low-blast-radius operations' },
});
const DEFAULT_PURPOSE = 'general';
export const ENGLISH_DIRECTIVE = 'Advisor language: answer in English. The DSH agent or user may write in Chinese; keep the answer itself in English. Follow the requested task, not the language.';

/** null keeps the built-in English directive; '' disables it; any other string replaces it. */
export function resolveDeveloperInstructions(config) {
  if (config.developerInstructions === null || config.developerInstructions === undefined) return ENGLISH_DIRECTIVE;
  return String(config.developerInstructions).trim();
}

/** null keeps the built-in usage section; '' disables it; any other string replaces it. */
export function resolveUsagePrompt(config) {
  if (config.usagePrompt === null || config.usagePrompt === undefined) return usageSectionText(config);
  return String(config.usagePrompt);
}

function policyFor(purpose) {
  return PURPOSE_POLICY[purpose] ?? null;
}

function modelForNewThread(args, config, catalog = []) {
  const requested = typeof args?.model === 'string' && args.model.trim() ? args.model.trim() : null;
  if (requested) return resolveRequestedModel(requested, catalog, config.fallbackModel);

  const explicitPurpose = typeof args?.purpose === 'string' && args.purpose.trim() ? args.purpose.trim() : null;
  const policy = policyFor(explicitPurpose ?? DEFAULT_PURPOSE);
  if (explicitPurpose && policy) return resolveFamilyModel(policy.family, catalog, config.fallbackModel);

  const configured = typeof config.model === 'string' && config.model.trim() ? config.model.trim() : null;
  if (configured) return resolveRequestedModel(configured, catalog, config.fallbackModel);
  return resolveFamilyModel(policy.family, catalog, config.fallbackModel);
}

/**
 * The model family the caller asked for on a new thread (explicit model first,
 * then purpose, then configured model, then the default purpose). Used only to
 * report when the catalog forced a different family.
 */
function requestedFamilyFor({ model, purpose, config }) {
  const target = typeof model === 'string' && model.trim() ? model.trim() : null;
  if (target) {
    if (MODEL_FAMILIES.includes(target.toLowerCase())) return target.toLowerCase();
    return normalizeFamily(target) ?? policyFor(target)?.family ?? null;
  }
  if (purpose && policyFor(purpose)) return policyFor(purpose).family;
  const configured = typeof config.model === 'string' && config.model.trim() ? config.model.trim() : null;
  if (configured) {
    if (MODEL_FAMILIES.includes(configured.toLowerCase())) return configured.toLowerCase();
    return normalizeFamily(configured) ?? policyFor(configured)?.family ?? null;
  }
  return policyFor(DEFAULT_PURPOSE).family;
}

const EFFORT_RANK = Object.freeze({ low: 0, medium: 1, high: 2, xhigh: 3, max: 4, ultra: 5 });

function effortForModel(model, effort) {
  if (normalizeFamily(model) === 'luna' && (EFFORT_RANK[effort] ?? 0) < EFFORT_RANK.max) return 'max';
  return effort;
}

function effortForTurn(args, config, fallback = null, model = null) {
  const requested = typeof args?.effort === 'string' && args.effort.trim() ? args.effort.trim() : null;
  if (requested) return effortForModel(model, requested);
  const policy = policyFor(args?.purpose);
  return effortForModel(model, policy?.effort || fallback || (config.reasoningEffort || '').trim() || 'medium');
}

function newThreadLabel(args, message) {
  const requested = typeof args?.label === 'string' ? args.label.trim() : '';
  if (requested) return clipText(requested, 80);
  const text = typeof message === 'string' ? message.replace(/\s+/g, ' ').trim() : '';
  return text ? clipText(text, 52) : 'Codex thread';
}

function findThread(threads, selector) {
  const value = typeof selector === 'string' ? selector.trim() : '';
  if (!value) return null;
  const exact = threads.find((thread) => thread.threadId === value);
  if (exact) return exact;
  const lower = value.toLowerCase();
  return threads.find((thread) => String(thread.label ?? '').toLowerCase() === lower)
    ?? threads.find((thread) => String(thread.label ?? '').toLowerCase().includes(lower))
    ?? null;
}

const ENV_KEEP = [
  'PATH', 'PATHEXT', 'SystemRoot', 'WINDIR', 'ComSpec', 'TEMP', 'TMP', 'TMPDIR',
  'USERPROFILE', 'HOME', 'LOCALAPPDATA', 'APPDATA', 'PROGRAMDATA',
  'USER', 'LOGNAME', 'SHELL', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_RUNTIME_DIR',
  'CODEX_HOME', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
  'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy', 'LANG', 'LC_ALL',
];

export class AdvisorError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'AdvisorError';
    this.code = code;
    this.details = details;
  }
}

export function resolveConfig(raw = {}) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new AdvisorError('CODEX_BAD_CONFIG', 'plugin config must be an object');
  }
  const config = { ...DEFAULTS };
  for (const key of Object.keys(DEFAULTS)) {
    if (raw[key] !== undefined) config[key] = raw[key];
  }
  if (typeof config.enabled !== 'boolean') throw new AdvisorError('CODEX_BAD_CONFIG', 'enabled must be a boolean');
  if (typeof config.allowDangerFullAccess !== 'boolean') throw new AdvisorError('CODEX_BAD_CONFIG', 'allowDangerFullAccess must be a boolean');
  if (typeof config.codexCommand !== 'string') throw new AdvisorError('CODEX_BAD_CONFIG', 'codexCommand must be a string');
  if (config.codexArgv !== null && (!Array.isArray(config.codexArgv) || config.codexArgv.some((part) => typeof part !== 'string' || !part))) {
    throw new AdvisorError('CODEX_BAD_CONFIG', 'codexArgv must be null or an array of non-empty strings');
  }
  if (!Array.isArray(config.codexArgs) || config.codexArgs.some((part) => typeof part !== 'string')) {
    throw new AdvisorError('CODEX_BAD_CONFIG', 'codexArgs must be an array of strings');
  }
  if (!SANDBOXES.has(config.sandbox)) throw new AdvisorError('CODEX_BAD_CONFIG', `sandbox must be one of ${[...SANDBOXES].join(', ')}`);
  if (config.sandbox === 'danger-full-access' && config.allowDangerFullAccess !== true) {
    throw new AdvisorError('CODEX_BAD_CONFIG', 'sandbox danger-full-access requires allowDangerFullAccess: true (runs Codex commands without a sandbox)');
  }
  if (!APPROVALS.has(config.approvalPolicy)) throw new AdvisorError('CODEX_BAD_CONFIG', `approvalPolicy must be one of ${[...APPROVALS].join(', ')}`);
  if (typeof config.approvalForExpensive !== 'boolean') throw new AdvisorError('CODEX_BAD_CONFIG', 'approvalForExpensive must be a boolean');
  for (const key of ['defaultWaitSeconds', 'maxWaitSeconds', 'turnTimeoutMs', 'idleRecycleMs', 'maxConcurrentTurns', 'maxThreads', 'digestBytes', 'quotaCheckTtlMs', 'quotaSpawnIntervalMs', 'approvalWaitSeconds']) {
    if (!Number.isFinite(config[key]) || config[key] < 0) throw new AdvisorError('CODEX_BAD_CONFIG', `${key} must be a non-negative number`);
  }
  if (config.maxWaitSeconds < config.defaultWaitSeconds) config.maxWaitSeconds = config.defaultWaitSeconds;
  if (typeof config.model !== 'string') throw new AdvisorError('CODEX_BAD_CONFIG', 'model must be a string');
  if (typeof config.fallbackModel !== 'string') throw new AdvisorError('CODEX_BAD_CONFIG', 'fallbackModel must be a string');
  if (typeof config.reasoningEffort !== 'string') throw new AdvisorError('CODEX_BAD_CONFIG', 'reasoningEffort must be a string');
  config.reasoningEffort = config.reasoningEffort.trim();
  if (typeof config.cwd !== 'string') throw new AdvisorError('CODEX_BAD_CONFIG', 'cwd must be a string');
  if (!Array.isArray(config.allowedCwdRoots) || config.allowedCwdRoots.some((root) => typeof root !== 'string' || !root.trim())) {
    throw new AdvisorError('CODEX_BAD_CONFIG', 'allowedCwdRoots must be an array of directory paths');
  }
  if (config.developerInstructions !== null && typeof config.developerInstructions !== 'string') {
    throw new AdvisorError('CODEX_BAD_CONFIG', 'developerInstructions must be null (built-in English directive) or a string');
  }
  if (config.usagePrompt !== null && typeof config.usagePrompt !== 'string') {
    throw new AdvisorError('CODEX_BAD_CONFIG', 'usagePrompt must be null (built-in usage text) or a string');
  }
  if (typeof config.stateDir !== 'string') throw new AdvisorError('CODEX_BAD_CONFIG', 'stateDir must be a string');
  if (typeof config.autoHandoffDir !== 'string' || !config.autoHandoffDir || /(^|[\\/])\.\.([\\/]|$)/.test(config.autoHandoffDir) || isAbsolute(config.autoHandoffDir)) {
    throw new AdvisorError('CODEX_BAD_CONFIG', 'autoHandoffDir must be a relative directory inside the workspace');
  }
  if (config.env === null || typeof config.env !== 'object' || Array.isArray(config.env)) {
    throw new AdvisorError('CODEX_BAD_CONFIG', 'env must be an object');
  }
  return config;
}

function resolveNpmCodexBin() {
  try {
    const require = createRequire(import.meta.url);
    const packagePath = require.resolve('@openai/codex/package.json');
    const manifest = require(packagePath);
    const bin = typeof manifest.bin === 'string' ? manifest.bin : manifest.bin?.codex;
    if (bin) return join(dirname(packagePath), bin);
  } catch { /* optional fallback */ }
  return null;
}

/**
 * Locate the Codex CLI. Order: explicit codexCommand -> platform-specific
 * native install (Windows: %LOCALAPPDATA%\OpenAI\Codex\bin\*\codex.exe) ->
 * `codex` on PATH (codex.exe on Windows, codex on Linux/macOS) -> the npm
 * `@openai/codex` package bin. `options` exists for tests (inject platform/env).
 */
export function resolveCodexArgv(config, options = {}) {
  if (Array.isArray(config.codexArgv) && config.codexArgv.length > 0) return [...config.codexArgv];
  const suffix = ['app-server', '--stdio', ...(config.codexArgs ?? [])];
  if (config.codexCommand) return [config.codexCommand, ...suffix];
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const exists = options.existsSync ?? existsSync;
  const readdir = options.readdirSync ?? readdirSync;
  const stat = options.statSync ?? statSync;
  const resolvePackage = options.resolvePackage ?? resolveNpmCodexBin;
  const paths = platform === 'win32' ? pathWin32 : pathPosix;
  const searched = [];
  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA;
    if (localAppData) {
      const base = paths.join(localAppData, 'OpenAI', 'Codex', 'bin');
      if (exists(base)) {
        const candidates = [];
        for (const entry of readdir(base)) {
          const candidate = paths.join(base, entry, 'codex.exe');
          if (exists(candidate)) candidates.push(candidate);
        }
        candidates.sort((a, b) => stat(b).mtimeMs - stat(a).mtimeMs);
        if (candidates.length > 0) return [candidates[0], ...suffix];
        searched.push(paths.join(base, '*', 'codex.exe'));
      } else {
        searched.push(base);
      }
    }
  }
  const names = platform === 'win32' ? ['codex.exe'] : ['codex'];
  const pathDelimiter = platform === 'win32' ? ';' : ':';
  const pathValue = env.PATH ?? env.Path ?? '';
  for (const dir of String(pathValue).split(pathDelimiter)) {
    if (!dir) continue;
    for (const name of names) {
      const candidate = paths.join(dir, name);
      if (exists(candidate)) return [candidate, ...suffix];
      searched.push(candidate);
    }
  }
  try {
    const bin = resolvePackage();
    if (bin) return [bin, ...suffix];
  } catch { /* optional fallback */ }
  throw new AdvisorError('CODEX_NOT_FOUND', 'Codex executable not found; set codexCommand or codexArgv in the plugin config', {
    searched: searched.slice(0, 20),
  });
}

export function buildSubprocessEnv(extra = {}) {
  const env = {};
  for (const key of ENV_KEEP) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return { ...env, ...(extra ?? {}) };
}

function realDirectory(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text || !isAbsolute(text)) {
    throw new AdvisorError('CODEX_CWD_INVALID', `cwd must be an absolute directory path: ${text || '(empty)'}`, { cwd: text || null });
  }
  let real;
  try {
    real = realpathSync(text);
  } catch (err) {
    throw new AdvisorError('CODEX_CWD_INVALID', `cwd is not an accessible directory: ${text}`, { cwd: text, cause: err?.message ?? null });
  }
  let stat;
  try {
    stat = statSync(real);
  } catch (err) {
    throw new AdvisorError('CODEX_CWD_INVALID', `cwd is not an accessible directory: ${text}`, { cwd: text, cause: err?.message ?? null });
  }
  if (!stat.isDirectory()) {
    throw new AdvisorError('CODEX_CWD_INVALID', `cwd is not a directory: ${text}`, { cwd: text });
  }
  return real;
}

/** True when `target` equals `root` or lies underneath it (path-segment aware). */
export function isPathInside(root, target) {
  const rel = relative(root, target);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel));
}

function sameDirectory(left, right) {
  if (!left || !right) return false;
  const normalize = (value) => {
    try { return realpathSync(value); } catch { return resolvePath(value); }
  };
  const a = normalize(left);
  const b = normalize(right);
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

export function normalizeQuota(raw) {
  const rateLimits = raw?.rateLimits ?? raw ?? {};
  const primary = compactWindow(rateLimits.primary);
  const secondary = compactWindow(rateLimits.secondary);
  const exhausted = (secondary?.usedPercent ?? 0) >= 100 ? secondary
    : ((primary?.usedPercent ?? 0) >= 100 ? primary : null);
  return {
    allowed: raw?.ordinaryUsageAllowed !== false && exhausted === null,
    planType: rateLimits.planType ?? raw?.planType ?? null,
    primary,
    secondary,
    resetAt: exhausted?.resetAt ?? null,
    credits: rateLimits.credits ?? null,
  };
}

function compactWindow(window) {
  if (!window) return null;
  const resetsAt = typeof window.resetsAt === 'number' ? window.resetsAt : null;
  return {
    usedPercent: typeof window.usedPercent === 'number' ? window.usedPercent : null,
    windowDurationMins: typeof window.windowDurationMins === 'number' ? window.windowDurationMins : null,
    resetAt: resetsAt ? new Date(resetsAt * 1000).toISOString() : null,
  };
}

export function compactQuota(quota) {
  if (!quota) return null;
  return {
    allowed: quota.allowed !== false,
    planType: quota.planType ?? null,
    primary: quota.primary ?? null,
    secondary: quota.secondary ?? null,
    resetAt: quota.resetAt ?? null,
  };
}

export function mapResumeError(err) {
  const text = `${err?.message ?? ''}`.toLowerCase();
  if (text.includes('no rollout found') || text.includes('thread not found')) return 'CODEX_THREAD_NOT_FOUND';
  if (text.includes('active writer')) return 'CODEX_THREAD_BUSY';
  if (err?.code === 'TIMEOUT') return 'CODEX_TIMEOUT';
  if (err?.code === 'ABORTED') return 'CODEX_CANCELLED';
  return 'CODEX_RESUME_FAILED';
}

export function mapTurnError(error) {
  const info = error?.codexErrorInfo ?? error?.codex_error_info ?? null;
  const text = `${error?.message ?? ''}`.toLowerCase();
  if (info === 'usageLimitExceeded' || info === 'sessionBudgetExceeded') return 'CODEX_QUOTA_EXCEEDED';
  if (text.includes('usage limit') || text.includes('quota')) return 'CODEX_QUOTA_EXCEEDED';
  if (info === 'contextWindowExceeded') return 'CODEX_CONTEXT_EXCEEDED';
  if (info === 'serverOverloaded' || info === 'internalServerError') return 'CODEX_MODEL_UNAVAILABLE';
  if (info === 'unauthorized') return 'CODEX_NOT_LOGGED_IN';
  if (text.includes('not logged in') || text.includes('unauthorized')) return 'CODEX_NOT_LOGGED_IN';
  return 'CODEX_TURN_FAILED';
}

export function hintFor(code) {
  switch (code) {
    case 'CODEX_NOT_FOUND': return 'Install Codex or set codexCommand/codexArgv in the plugin config.';
    case 'CODEX_CWD_NOT_ALLOWED': return 'Pass a cwd inside the plugin\'s allowedCwdRoots, or add the directory to allowedCwdRoots in the codex-advisor plugin config first.';
    case 'CODEX_CWD_INVALID': return 'Pass an existing absolute directory as cwd.';
    case 'CODEX_CWD_MISMATCH': return 'A Codex thread keeps the directory it was created in. Use new_thread=true (optionally with a label) to start a thread in another directory.';
    case 'CODEX_SPAWN_FAILED': return 'Check that the Codex executable runs in this Windows session.';
    case 'CODEX_INIT_FAILED': return 'Run `codex login` and retry; check events.ndjson for the initialize error.';
    case 'CODEX_NOT_LOGGED_IN': return 'Run `codex login` as the Windows user that runs DSH.';
    case 'CODEX_QUOTA_EXCEEDED': return 'Wait for the Codex quota reset time or use an account with available quota.';
    case 'CODEX_MODEL_UNAVAILABLE': return 'The model is overloaded; retry later.';
    case 'CODEX_THREAD_BUSY': return 'Another Codex client holds this thread; close it or wait for the idle recycle.';
    case 'CODEX_THREAD_NOT_FOUND': return 'Use codex_status to list the labeled threads; a missing bound thread is replaced automatically with a re-briefed thread.';
    case 'CODEX_THREAD_MODEL_PINNED': return 'A model is fixed for the lifetime of its thread; start a new thread with new_thread=true to use a different model. Change only effort on an existing thread.';
    case 'CODEX_TIMEOUT': return 'Call codex_poll with the returned turn_id, or codex_cancel to stop the turn.';
    case 'CODEX_CANCELLED': return 'The turn was cancelled.';
    case 'CODEX_NO_THREAD': return 'Call codex_ask first; it creates the advisor thread for this session.';
    case 'CODEX_BAD_ARGS': return 'Check the tool arguments.';
    case 'CODEX_CONTEXT_EXCEEDED': return 'Start a new thread with codex_reset and pass a compact brief.';
    case 'CODEX_APP_SERVER_EXITED': return 'The Codex process exited; retry the call (threads are resumed automatically).';
    default: return null;
  }
}

export class AdvisorManager {
  constructor({ ctx, config, store, logger, spawn, cwdResolver }) {
    this.ctx = ctx;
    this.config = config;
    this.store = store;
    this.logger = logger ?? (() => {});
    this.spawn = spawn;
    this.cwdResolver = cwdResolver;
    this.client = null;
    this.argv = null;
    this.quota = null;
    const storedQuota = typeof this.store.readQuota === 'function' ? this.store.readQuota() : null;
    if (storedQuota && storedQuota.value) this.quota = { at: Number(storedQuota.at) || 0, value: storedQuota.value };
    this.quotaAttemptAt = 0;
    this.approvals = new Map();
    this.prefs = new Map();
    this.modelCatalog = null;
    this.modelCatalogAt = 0;
    this.modelCatalogPending = null;
    this.active = new Map();
    this.lastError = null;
    this.idleTimer = null;
    this.disposed = false;
    this.auto = new AutoResume({
      onDue: (key) => this.autoContinue(key),
      log: (level, data) => this.log(level, data),
    });
    this.autoHandoffChecking = false;
    this.autoHandoffTimer = setInterval(() => { void this.checkAutoHandoffs(); }, 2000);
    this.autoHandoffTimer.unref?.();
  }

  log(level, data) {
    try { this.logger(level, data); } catch { /* ignore */ }
    if (level === 'warn' || level === 'error') {
      try { this.store.event(level, data?.event ?? 'log', data); } catch { /* ignore */ }
    }
  }

  assertAlive() {
    if (this.disposed) throw new AdvisorError('CODEX_DISPOSED', 'the Codex advisor plugin has been disposed');
  }

  sessionKey(exec) {
    const id = exec?.agent?.id;
    return typeof id === 'string' && id ? id : 'global';
  }

  async modelCatalogFor(client, { signal, force = false } = {}) {
    const ttl = Number(this.config.modelCatalogTtlMs) || 300000;
    if (!force && this.modelCatalog && Date.now() - this.modelCatalogAt < ttl) return this.modelCatalog;
    if (this.modelCatalogPending) return this.modelCatalogPending;
    if (!client || typeof client.listModels !== 'function') return this.modelCatalog;
    this.modelCatalogPending = (async () => {
      try {
        const result = await client.listModels({ limit: 100, signal });
        const catalog = catalogFromResponse(result);
        if (catalog.length > 0) {
          this.modelCatalog = catalog;
          this.modelCatalogAt = Date.now();
        }
        return this.modelCatalog;
      } catch (err) {
        this.log('warn', { event: 'model-list-failed', message: err?.message ?? String(err) });
        return this.modelCatalog;
      } finally {
        this.modelCatalogPending = null;
      }
    })();
    return this.modelCatalogPending;
  }

  sourceInfo(record = null) {
    return {
      kind: 'codex-advisor',
      transport: 'codex-app-server',
      plugin: 'dsh-codex-advisor',
      version: PLUGIN_VERSION,
      model: record?.model ?? this.config.model ?? null,
      effort: record?.effort ?? this.config.reasoningEffort ?? null,
    };
  }

  async cwdFor(exec) {
    try {
      if (this.cwdResolver) {
        const value = await this.cwdResolver(exec);
        if (typeof value === 'string' && value) return value;
      }
    } catch (err) {
      this.log('warn', { event: 'cwd-resolve-failed', message: err?.message });
    }
    return this.config.cwd || process.cwd();
  }

  allowedCwdRoots() {
    const roots = [];
    for (const root of this.config.allowedCwdRoots ?? []) {
      try {
        const real = realpathSync(String(root).trim());
        if (statSync(real).isDirectory()) roots.push(real);
      } catch { /* an unusable root allows nothing */ }
    }
    return roots;
  }

  /**
   * Resolve the working directory for one call. Without `args.cwd` this keeps
   * the historical behavior (DSH session workspace, then config.cwd). An
   * explicit per-call `cwd` must be an existing absolute directory whose real
   * path is inside one of `allowedCwdRoots`; an empty allow-list disables the
   * override entirely.
   */
  async resolveCwd(args, exec) {
    const requested = typeof args?.cwd === 'string' ? args.cwd.trim() : '';
    if (!requested) return { cwd: await this.cwdFor(exec), explicit: false };
    const roots = this.allowedCwdRoots();
    const real = realDirectory(requested);
    // Passing the directory already bound to this DSH session adds no new
    // filesystem authority, so it stays allowed even when allowedCwdRoots is
    // empty. Other explicit directories still require the allowlist.
    const bound = this.store.get(this.sessionKey(exec))?.cwd ?? null;
    if (roots.length === 0 && !(bound && sameDirectory(bound, real))) {
      throw new AdvisorError('CODEX_CWD_NOT_ALLOWED', 'per-call cwd is disabled: configure allowedCwdRoots in the codex-advisor plugin config first', { requested_cwd: requested });
    }
    if (!(bound && sameDirectory(bound, real)) && !roots.some((root) => isPathInside(root, real))) {
      throw new AdvisorError('CODEX_CWD_NOT_ALLOWED', `cwd "${real}" is outside the configured allowedCwdRoots`, { requested_cwd: real });
    }
    return { cwd: real, explicit: true };
  }

  async ensureClient(signal) {
    this.assertAlive();
    if (!this.argv) this.argv = resolveCodexArgv(this.config);
    if (this.client && this.client.state !== 'exited' && this.client.state !== 'closed') {
      await this.client.ensureStarted({ signal });
      this.scheduleIdle();
      return this.client;
    }
    const client = new CodexAppServer({
      spawn: this.spawn,
      argv: this.argv,
      cwd: this.config.cwd || process.cwd(),
      env: buildSubprocessEnv(this.config.env),
      logger: (level, data) => this.log(level, data),
      onEvent: (event, data) => this.onClientEvent(event, data),
    });
    this.client = client;
    try {
      await client.ensureStarted({ signal });
    } catch (err) {
      const code = err?.code === 'SPAWN_FAILED' ? 'CODEX_SPAWN_FAILED'
        : err?.code === 'INIT_TIMEOUT' ? 'CODEX_INIT_FAILED'
          : err?.code === 'ABORTED' ? 'CODEX_CANCELLED'
            : err?.code === 'INIT_FAILED' ? 'CODEX_INIT_FAILED'
              : 'CODEX_INIT_FAILED';
      this.lastError = { code, message: err?.message ?? String(err) };
      this.log('error', { event: 'client-start-failed', code, message: err?.message, stderrTail: client.stderr?.slice(-1500) });
      throw new AdvisorError(code, err?.message ?? 'failed to start codex app-server', { stderrTail: client.stderr?.slice(-1500) ?? null });
    }
    this.scheduleIdle();
    return client;
  }

  onClientEvent(event, data) {
    if (event === 'started' || event === 'exited' || event === 'server-request') {
      this.store.event(event === 'exited' ? 'warn' : 'info', `client:${event}`, data ?? {});
    }
    if (event === 'exited') {
      this.lastError = { code: 'CODEX_APP_SERVER_EXITED', message: data?.stderrTail || 'codex app-server exited' };
    }
  }

  async preflightQuota(signal) {
    try {
      const client = await this.ensureClient(signal);
      const now = Date.now();
      if (this.quota && now - this.quota.at < this.config.quotaCheckTtlMs) {
        this.assertQuota(this.quota.value);
        return this.quota.value;
      }
      const raw = await client.rateLimits({ signal });
      const quota = normalizeQuota(raw);
      this.rememberQuota(quota);
      this.assertQuota(quota);
      return quota;
    } catch (err) {
      if (err instanceof AdvisorError) throw err;
      this.log('warn', { event: 'quota-check-failed', message: err?.message });
      const cached = this.quota?.value ?? null;
      if (cached) this.assertQuota(cached);
      return cached;
    }
  }

  assertQuota(quota) {
    if (quota && quota.allowed === false) {
      throw new AdvisorError('CODEX_QUOTA_EXCEEDED', `Codex quota is exhausted${quota.resetAt ? `; it resets at ${quota.resetAt}` : ''}`, { quota });
    }
  }

  // --- quota ---------------------------------------------------------------
  // Refreshing is opportunistic on purpose: a card poll must never spawn an
  // app-server, because a periodic quota timer would defeat idleRecycleMs and
  // keep a Codex child alive forever.

  async refreshQuota(options = {}) {
    const allowSpawn = options.allowSpawn === true;
    const ttl = Number(this.config.quotaCheckTtlMs) || 0;
    if (this.quota && Date.now() - this.quota.at < ttl) return this.quota.value;
    if (!this.client || this.client.state !== 'ready') {
      if (!allowSpawn) return this.quota ? this.quota.value : null;
      // A card poll may wake Codex, but not more than once per interval: the
      // point is a fresh gauge, not a permanently running child process.
      const interval = Number(this.config.quotaSpawnIntervalMs) || 300000;
      if (Date.now() - (this.quotaAttemptAt || 0) < interval) return this.quota ? this.quota.value : null;
      this.quotaAttemptAt = Date.now();
      try {
        return await this.preflightQuota();
      } catch (err) {
        this.log('debug', { event: 'quota-spawn-failed', message: err ? err.message : null });
        return this.quota ? this.quota.value : null;
      }
    }
    try {
      const raw = await withTimeout(this.client.rateLimits({}), 5000);
      return this.rememberQuota(normalizeQuota(raw));
    } catch (err) {
      this.log('debug', { event: 'quota-refresh-failed', message: err ? err.message : null });
      return this.quota ? this.quota.value : null;
    }
  }

  rememberQuota(value) {
    if (!value) return value;
    this.quota = { at: Date.now(), value };
    try {
      if (typeof this.store.setQuota === 'function') this.store.setQuota(this.quota);
    } catch { /* quota is advisory */ }
    return value;
  }

  quotaView() {
    return {
      quota: quotaSummary(this.quota ? this.quota.value : null),
      checked_at: this.quota ? new Date(this.quota.at).toISOString() : null,
    };
  }

  async quotaReport(args, exec) {
    this.assertAlive();
    const value = await this.refreshQuota({ allowSpawn: true });
    const view = this.quotaView();
    return {
      source: this.sourceInfo(this.store.get(this.sessionKey(exec))),
      quota: view.quota,
      checked_at: view.checked_at,
      stale: !value,
      hint: value ? null : 'No Codex connection has reported quota yet; run codex_status or ask once.',
    };
  }

  // --- expensive-model approval -------------------------------------------
  // The gate lives here, not in the UI, so a tool call cannot bypass it. There
  // is deliberately no tool that resolves an approval: only a human click in
  // the card or panel can.

  isExpensive(model) {
    return EXPENSIVE_FAMILIES.has(normalizeFamily(model));
  }

  requiresApproval(model) {
    return this.config.approvalForExpensive === true && this.isExpensive(model);
  }

  approvalFor(key) {
    for (const approval of this.approvals.values()) {
      if (approval.key === key && approval.state === 'pending') return approval;
    }
    return null;
  }

  pendingApprovalFor(key) {
    const approval = this.approvalFor(key);
    if (!approval) return null;
    return {
      id: approval.id,
      model: approval.model,
      effort: approval.effort,
      purpose: approval.purpose,
      preview: approval.preview,
      created_at: new Date(approval.createdAt).toISOString(),
      expires_at: new Date(approval.expiresAt).toISOString(),
    };
  }

  createApproval(input) {
    const key = input.key;
    const existing = this.approvalFor(key);
    if (existing) {
      throw new AdvisorError('CODEX_APPROVAL_BUSY', 'another Codex ask is already waiting for approval in this session', { approval_id: existing.id });
    }
    const seconds = Math.max(1, Math.min(1800, Number(this.config.approvalWaitSeconds) || 300));
    const id = randomUUID();
    const approval = {
      id,
      key,
      model: input.model,
      effort: input.effort,
      purpose: input.purpose || null,
      preview: clipText(input.message, 160),
      createdAt: Date.now(),
      expiresAt: Date.now() + seconds * 1000,
      state: 'pending',
      settle: null,
    };
    this.approvals.set(id, approval);
    return approval;
  }

  resolveApproval(id, decision) {
    const approval = typeof id === 'string' ? this.approvals.get(id) : null;
    if (!approval) return { ok: false, code: 'CODEX_APPROVAL_UNKNOWN' };
    if (approval.state !== 'pending') return { ok: false, code: 'CODEX_APPROVAL_CLOSED', state: approval.state };
    approval.state = decision === 'reject' ? 'rejected' : 'approved';
    if (typeof approval.settle === 'function') approval.settle(approval.state);
    return { ok: true, id: id, state: approval.state };
  }

  waitForApproval(approval, signal) {
    const self = this;
    return new Promise(function (resolve) {
      let done = false;
      function finish(state) {
        if (done) return;
        done = true;
        self.approvals.delete(approval.id);
        resolve(state);
      }
      approval.settle = finish;
      const timer = setTimeout(function () { finish('timeout'); }, Math.max(0, approval.expiresAt - Date.now()));
      if (timer.unref) timer.unref();
      if (signal) {
        if (signal.aborted) { clearTimeout(timer); finish('cancelled'); return; }
        signal.addEventListener('abort', function () { clearTimeout(timer); finish('cancelled'); }, { once: true });
      }
      if (approval.state !== 'pending') { clearTimeout(timer); finish(approval.state); }
    });
  }

  // --- per-session preferences --------------------------------------------
  // The user's explicit choice in the UI outranks the agent's routing hints.

  prefsFor(key) {
    const local = this.prefs.get(key);
    const record = this.store.get(key);
    const stored = record ? record.prefs : null;
    const merged = local || stored || {};
    return {
      model: typeof merged.model === 'string' ? merged.model : '',
      effort: typeof merged.effort === 'string' ? merged.effort : '',
    };
  }

  setPrefs(key, patch) {
    const next = this.prefsFor(key);
    const source = patch || {};
    if (typeof source.model === 'string') {
      next.model = source.model.trim();
      if (next.model) resolveRequestedModel(next.model, this.modelCatalog || []);
    }
    if (typeof source.effort === 'string') {
      const effort = source.effort.trim();
      if (effort && !EFFORT_CHOICES.includes(effort)) {
        throw new AdvisorError('CODEX_BAD_ARGS', 'effort must be one of ' + EFFORT_CHOICES.join(', '));
      }
      next.effort = effort;
    }
    this.prefs.set(key, next);
    if (this.store.get(key)) this.store.update(key, { prefs: next });
    return next;
  }

  // --- opt-in automatic resume after a quota reset ------------------------
  // The authorization is session-scoped and lives only in this process. The
  // UI warning tells the user not to close Codex/DSH or switch proxy while an
  // auto-resume is armed; closing DSH drops the timer and restores manual mode.

  autoStateFor(key) {
    return this.auto.stateFor(key);
  }

  autoWorkspaceForSession(key) {
    try {
      const agents = this.ctx?.get?.('agents');
      const agent = agents?.get?.(key);
      const session = agent?.session;
      if (!session) return null;
      const directories = this.ctx?.get?.('workingDirectory');
      if (directories && typeof directories.get === 'function') {
        const cwd = directories.get(session);
        if (typeof cwd === 'string' && cwd) return cwd;
      }
      const cwd = session.header?.cwd;
      return typeof cwd === 'string' && cwd ? cwd : null;
    } catch { return null; }
  }

  setAutoMode(key, enabled) {
    const value = this.auto.setEnabled(key, enabled, { workspace: this.autoWorkspaceForSession(key) });
    this.log('info', { event: 'auto-mode', sessionKey: key, enabled, state: value.state });
    return value;
  }

  /** A Codex-hook event may feed file-gated auto states authorized for its workspace. */
  noteExternalQuotaFailure({ workspace, failedAt, resetAt = null, threadId = null, incidentId = null }) {
    const keys = this.auto.keysForWorkspace(workspace);
    const affected = [];
    for (const key of keys) {
      const current = this.auto.stateFor(key);
      if (['waiting_handoff', 'waiting', 'sending'].includes(current.state)) continue; // DSH-path duplicate or already looping
      this.auto.noteFailure(key, { failedAt, resetAt, threadId, workspace, ...(incidentId ? { incidentId } : {}) });
      affected.push(key);
    }
    if (affected.length > 0) this.log('info', { event: 'external-auto-failure', workspace, sessions: affected.length });
    return affected;
  }

  recordAutoQuotaFailure(key, { failedAt = null, resetAt = null, threadId = null, workspace = null } = {}) {
    try {
      const record = this.store.get(key);
      const recent = record?.lastFailure?.code === 'CODEX_QUOTA_EXCEEDED' ? record.lastFailure : null;
      const boundWorkspace = typeof record?.cwd === 'string' && record.cwd ? record.cwd : workspace;
      let stamp = failedAt;
      if (!stamp && recent) {
        const recentAt = Date.parse(recent.at);
        if (Number.isFinite(recentAt) && Math.abs(Date.now() - recentAt) < 10000) stamp = recent.at;
      }
      if (!stamp) stamp = new Date().toISOString();
      this.auto.noteFailure(key, {
        failedAt: stamp,
        resetAt: resetAt ?? recent?.resetAt ?? null,
        threadId: threadId ?? record?.threadId ?? null,
        workspace: boundWorkspace,
      });
    } catch (err) {
      this.log('warn', { event: 'auto-quota-note-failed', sessionKey: key, message: err?.message ?? String(err) });
    }
  }

  async checkAutoHandoffs() {
    if (this.disposed || this.autoHandoffChecking) return;
    this.autoHandoffChecking = true;
    try {
      for (const pending of this.auto.pendingHandoffs()) {
        if (!pending.workspace) continue;
        const notBefore = Date.parse(pending.failedAt);
        if (autoHandoffReady(pending.workspace, {
          handoffDir: this.config.autoHandoffDir || AUTO_HANDOFF_DIR,
          notBefore: Number.isFinite(notBefore) ? notBefore : 0,
        })) {
          const validation = validateHandoffBundle(pending.workspace, {
            handoffDir: this.config.autoHandoffDir || AUTO_HANDOFF_DIR,
            expected: { incidentId: pending.incidentId, failedAt: pending.failedAt, resetAt: pending.resetAt },
          });
          this.auto.setHandoffValidation(pending.key, validation);
          if (validation.ok) this.auto.markHandoffReady(pending.key);
        }
      }
    } catch (err) {
      this.log('warn', { event: 'auto-handoff-watch-failed', message: err?.message ?? String(err) });
    } finally {
      this.autoHandoffChecking = false;
    }
  }

  async autoContinue(key) {
    this.assertAlive();
    const state = this.auto.stateFor(key);
    if (!state.enabled || (state.state !== 'waiting' && state.state !== 'sending') || !state.workspace) {
      throw new AdvisorError('CODEX_AUTO_NOT_ARMED', 'automatic continuation has no verified handoff waiting to send');
    }
    const validation = validateHandoffBundle(state.workspace, {
      handoffDir: this.config.autoHandoffDir || AUTO_HANDOFF_DIR,
      expected: { incidentId: state.incident_id, failedAt: state.failed_at, resetAt: state.reset_at },
      includeText: true,
    });
    this.auto.setHandoffValidation(key, validation);
    if (!validation.ok) {
      throw new AdvisorError('CODEX_AUTO_HANDOFF_INVALID', `automatic continuation refused: the handoff contract failed (${validation.primary_code})`, {
        workspace: state.workspace,
        primary_code: validation.primary_code,
        errors: validation.errors.slice(0, 5),
      });
    }
    // This workspace came from DSH's own working-directory resolution (or a
    // validated external event), not from an arbitrary per-call cwd override.
    // allowedCwdRoots governs explicit codex_ask cwd values; auto mode only
    // needs the DSH-home safety check here.
    if (!autoWorkspaceAllowed(state.workspace)) {
      throw new AdvisorError('CODEX_AUTO_WORKSPACE_DENIED', `automatic continuation refused the workspace: ${state.workspace}`);
    }
    const currentWorkspace = this.autoWorkspaceForSession(key);
    if (!currentWorkspace || !sameDirectory(currentWorkspace, state.workspace)) {
      throw new AdvisorError('CODEX_AUTO_WORKSPACE_CHANGED', 'automatic continuation refused: the DSH session workspace no longer equals the verified handoff workspace', {
        workspace: state.workspace,
        current_workspace: currentWorkspace,
      });
    }
    const controller = typeof this.ctx?.get === 'function' ? this.ctx.get('sessionController') : undefined;
    if (!controller || typeof controller.prompt !== 'function') {
      throw new AdvisorError('CODEX_AUTO_NO_SESSION_CONTROLLER', 'DSH sessionController is unavailable for an automatic continuation');
    }
    const prompt = buildAutoContinueDSHPrompt({
      workspace: state.workspace,
      failedAt: state.failed_at,
      resetAt: state.reset_at,
      dueAt: state.due_at,
      handoffDir: this.config.autoHandoffDir || AUTO_HANDOFF_DIR,
      continueText: validation.texts?.continue,
    });
    this.log('info', { event: 'auto-resume-dispatch', sessionKey: key, workspace: state.workspace });
    await controller.prompt({
      requestId: randomUUID(),
      sessionId: key,
      mode: 'queue',
      content: [{ type: 'text', text: prompt }],
    }, new AbortController().signal);
    this.log('info', { event: 'auto-resume-wake-accepted', sessionKey: key, workspace: state.workspace });
    return { accepted: true };
  }

  async cancelForSession(key, args) {
    return this.cancel(args || {}, { agent: { id: key } });
  }

  async ensureThread({ key, cwd, threadId, reset, signal, model, effort, label }) {
    const client = await this.ensureClient(signal);
    const record = this.store.get(key);
    const target = threadId ?? record?.threadId ?? null;
    const developerInstructions = resolveDeveloperInstructions(this.config);
    let recovered = false;
    let recoveryBrief = '';
    if (target && reset !== true) {
      try {
        const thread = await client.resumeThread(target, { signal, developerInstructions });
        const bound = this.store.bind(key, thread, {
          cwd,
          model: record?.model ?? model,
          effort: effort ?? record?.effort,
          label: record?.label ?? label,
        });
        return { thread, record: bound, recovered: false, resumed: true, recoveryBrief: '' };
      } catch (err) {
        const code = mapResumeError(err);
        if (code === 'CODEX_THREAD_BUSY') {
          throw new AdvisorError(code, `Codex thread ${target} is held by another writer (is it open in Codex Desktop?)`, {
            thread_id: target,
            cause: err?.message ?? null,
          });
        }
        if (code !== 'CODEX_THREAD_NOT_FOUND') {
          throw new AdvisorError(code, err?.message ?? 'thread/resume failed', { thread_id: target, cause: err?.message ?? null });
        }
        recovered = true;
        recoveryBrief = this.store.brief(key);
        this.store.update(key, { lastResumeError: err?.message ?? null });
        this.log('warn', { event: 'thread-resume-failed', threadId: target, message: err?.message });
      }
    }
    const thread = await client.startThread({
      cwd,
      sandbox: this.config.sandbox,
      approvalPolicy: this.config.approvalPolicy,
      model: model ?? record?.model ?? (this.config.model || undefined),
      developerInstructions,
      signal,
    });
    const bound = this.store.bind(key, thread, {
      cwd,
      model: model ?? record?.model ?? this.config.model,
      effort: effort ?? record?.effort ?? this.config.reasoningEffort,
      label: label ?? record?.label,
      carryDigest: recovered,
    });
    return { thread, record: bound, recovered, resumed: false, recoveryBrief };
  }

  async ask(args, exec) {
    this.assertAlive();
    const message = typeof args?.message === 'string' ? args.message : '';
    if (!message.trim()) throw new AdvisorError('CODEX_BAD_ARGS', 'message must be a non-empty string');
    if (message.length > 65536) throw new AdvisorError('CODEX_BAD_ARGS', 'message must be at most 65536 characters');
    const purpose = typeof args?.purpose === 'string' && args.purpose.trim() ? args.purpose.trim() : null;
    if (purpose && !PURPOSE_CHOICES.includes(purpose)) {
      throw new AdvisorError('CODEX_BAD_ARGS', `purpose must be one of ${PURPOSE_CHOICES.join(', ')}`);
    }
    const requestedModel = typeof args?.model === 'string' && args.model.trim() ? args.model.trim() : null;
    const requestedEffort = typeof args?.effort === 'string' && args.effort.trim() ? args.effort.trim() : null;
    if (requestedEffort && !EFFORT_CHOICES.includes(requestedEffort)) {
      throw new AdvisorError('CODEX_BAD_ARGS', `effort must be one of ${EFFORT_CHOICES.join(', ')}`);
    }
    const key = this.sessionKey(exec);
    const waitSeconds = clampNumber(args?.wait_seconds, this.config.defaultWaitSeconds, 0, this.config.maxWaitSeconds);
    const brief = typeof args?.brief === 'string' ? args.brief.trim() : '';
    const reset = args?.reset === true;
    let newThread = reset || args?.new_thread === true;
    const selector = typeof args?.thread === 'string' && args.thread.trim() ? args.thread.trim()
      : (typeof args?.thread_id === 'string' && args.thread_id.trim() ? args.thread_id.trim() : null);
    if (newThread && selector) {
      throw new AdvisorError('CODEX_BAD_ARGS', 'thread/thread_id cannot be combined with new_thread');
    }
    const { cwd, explicit: explicitCwd } = await this.resolveCwd(args, exec);
    let quota;
    try {
      quota = await this.preflightQuota(exec?.signal);
    } catch (err) {
      if (err instanceof AdvisorError && err.code === 'CODEX_QUOTA_EXCEEDED') {
        err.details = { ...(err.details ?? {}), workspace: cwd };
      }
      throw err;
    }
    const client = await this.ensureClient(exec?.signal);

    let record = this.store.get(key);
    const threads = this.store.threads(key);
    let selectedThreadId = null;
    let selectedThread = null;
    if (selector) {
      const selected = findThread(threads, selector);
      if (!selected) {
        throw new AdvisorError('CODEX_THREAD_NOT_FOUND', `no Codex thread matches "${selector}"`, {
          threads: threads.map((thread) => ({ thread_id: thread.threadId, label: thread.label, model: thread.model })),
        });
      }
      selectedThread = selected;
      selectedThreadId = selected.threadId;
      if (selected.threadId !== record?.threadId) {
        record = this.store.switchThread(key, selected.threadId);
      }
    }

    let model;
    let effort;
    let label;
    let routing = null;
    let creatingThread = newThread || !record?.threadId;
    let catalog = null;
    const prefs = this.prefsFor(key);
    const prefModel = prefs.model || null;
    const prefEffort = prefs.effort || null;
    if (creatingThread || prefModel) {
      catalog = await this.modelCatalogFor(client, { signal: exec?.signal });
    }
    if (prefModel && !creatingThread) {
      const current = record && record.model ? record.model : null;
      const resolved = resolveRequestedModel(prefModel, catalog || [], this.config.fallbackModel);
      if (!current || (current !== resolved && normalizeFamily(current) !== normalizeFamily(resolved || prefModel))) {
        creatingThread = true;
        newThread = true;
      }
    }
    if (explicitCwd && !newThread) {
      const boundThreadId = selectedThreadId ?? record?.threadId ?? null;
      const knownCwd = selectedThread?.cwd ?? (record?.threadId === boundThreadId ? record?.cwd : null);
      if (boundThreadId && knownCwd && !sameDirectory(knownCwd, cwd)) {
        throw new AdvisorError('CODEX_CWD_MISMATCH', `Codex thread ${boundThreadId} is bound to ${knownCwd}; start a new thread with new_thread=true to use ${cwd}`, {
          thread_id: boundThreadId,
          thread_cwd: knownCwd,
          requested_cwd: cwd,
        });
      }
    }
    if (requestedModel && !isKnownModel(requestedModel, catalog ?? [])) {
      throw new AdvisorError('CODEX_BAD_ARGS', `unknown model "${requestedModel}"; use an id offered by this account or a family alias (${MODEL_FAMILIES.join(', ')})`);
    }
    if (creatingThread) {
      model = modelForNewThread({ model: prefModel || requestedModel, purpose }, this.config, catalog);
      effort = effortForTurn({ effort: requestedEffort, purpose }, this.config, this.config.reasoningEffort, model);
      label = newThreadLabel(args, message);
      const wanted = requestedFamilyFor({ model: prefModel || requestedModel, purpose, config: this.config });
      const resolved = normalizeFamily(model);
      if (wanted && wanted !== resolved) {
        routing = { requested_family: wanted, resolved_model: model };
        this.log('warn', { event: 'model-family-fallback', requested_family: wanted, resolved_model: model });
      }
    } else {
      const activeModel = record?.model || (this.config.model || '').trim() || FALLBACK_MODEL.terra;
      if (requestedModel && requestedModel !== activeModel) {
        throw new AdvisorError('CODEX_THREAD_MODEL_PINNED', `this Codex thread uses ${activeModel}; start a new thread to switch model`, {
          thread_id: record?.threadId ?? null,
          current_model: activeModel,
          requested_model: requestedModel,
          hint: 'Use codex_ask with new_thread=true (and a label/purpose) for the new model; keep effort changes on the existing thread.',
        });
      }
      model = activeModel;
      effort = effortForTurn({ effort: requestedEffort, purpose }, this.config, this.config.reasoningEffort, activeModel);
      label = record?.label ?? null;
    }

    if (prefEffort) effort = effortForModel(model, prefEffort);

    // A human must approve every expensive ask before any quota is spent.
    // Blocking here keeps codex_ask's contract (it returns the answer), and a
    // timeout is reported instead of silently sending the request.
    if (this.requiresApproval(model)) {
      const approval = this.createApproval({ key, model, effort, purpose, message });
      this.log('info', { event: 'approval-requested', approval_id: approval.id, model, effort });
      const decision = await this.waitForApproval(approval, exec?.signal);
      if (decision === 'rejected') {
        throw new AdvisorError('CODEX_APPROVAL_REJECTED', 'the user rejected this expensive Codex ask', { approval_id: approval.id, model, effort });
      }
      if (decision === 'timeout') {
        throw new AdvisorError('CODEX_APPROVAL_TIMEOUT', 'no approval within ' + this.config.approvalWaitSeconds + 's; ask again to retry', { approval_id: approval.id, model, effort });
      }
      if (decision === 'cancelled') {
        throw new AdvisorError('CODEX_CANCELLED', 'the ask was cancelled while waiting for approval', { approval_id: approval.id });
      }
      this.log('info', { event: 'approval-granted', approval_id: approval.id, model });
    }

    const { thread, recovered, resumed, recoveryBrief } = await this.ensureThread({
      key,
      cwd,
      threadId: selectedThreadId ?? undefined,
      reset: newThread,
      signal: exec?.signal,
      model,
      effort,
      label,
    });
    const boundModel = this.store.get(key)?.model ?? model;
    const active = client.activeTurns.get(thread.id);
    if (active) {
      throw new AdvisorError('CODEX_THREAD_BUSY', 'a turn is already running on this Codex thread', {
        thread_id: thread.id,
        turn_id: active.turnId,
      });
    }
    const parts = [];
    if (recovered) {
      const digest = recoveryBrief || this.store.brief(key);
      if (digest) parts.push(digest);
    }
    if (!resumed && brief) parts.push(brief);
    parts.push(message);
    const text = parts.join('\n\n');
    let session;
    try {
      session = await client.startTurn({
        threadId: thread.id,
        text,
        model: boundModel || undefined,
        effort: effort || undefined,
      });
    } catch (err) {
      throw mapTransportError(err);
    }
    this.active.set(thread.id, { key, session, startedAt: Date.now() });
    session.completion.then((snapshot) => {
      const current = this.active.get(thread.id);
      if (current?.session !== session) return;
      this.active.delete(thread.id);
      try {
        this.persistCompletion(key, message, snapshot ?? session.snapshot(), boundModel, effort);
      } catch (err) {
        this.log('warn', { event: 'persist-completion-failed', threadId: thread.id, message: err?.message });
      }
    }).catch((err) => {
      this.log('warn', { event: 'completion-rejected', threadId: thread.id, message: err?.message });
    });
    this.store.update(key, { lastAskAt: new Date().toISOString(), lastError: null, effort });
    this.scheduleIdle();
    const waited = await waitForCompletion(session.completion, waitSeconds * 1000, exec?.signal);
    return this.finishTurn({
      session, key, threadId: thread.id, waited, message, recovered, resumed, quota,
      model: boundModel, effort, routing,
    });
  }

  persistCompletion(key, message, snapshot, model, effort) {
    if (!snapshot) return;
    const activity = activityOf(snapshot);
    if (snapshot.status === 'completed') {
      const answer = typeof snapshot.answer === 'string' ? snapshot.answer : '';
      if (!answer.trim()) {
        this.store.update(key, {
          lastFailure: {
            status: 'failed',
            code: 'CODEX_EMPTY_ANSWER',
            message: 'Codex completed the turn without a textual answer',
            at: new Date().toISOString(),
          },
          activity,
        });
        return;
      }
      this.store.update(key, { lastFailure: null });
      this.store.recordTurn(key, { ask: message, answer, turnId: snapshot.turnId, model, effort, activity });
      this.scheduleIdle();
      return;
    }
    if (snapshot.status === 'interrupted' || snapshot.status === 'cancelled') {
      this.store.update(key, {
        lastFailure: {
          status: 'cancelled',
          code: 'CODEX_CANCELLED',
          message: 'Codex interrupted the turn',
          at: new Date().toISOString(),
        },
        activity,
      });
      return;
    }
    if (snapshot.status === 'failed') {
      const code = mapTurnError(snapshot.error);
      if (code === 'CODEX_QUOTA_EXCEEDED') this.quota = null;
      this.store.update(key, {
        lastFailure: {
          status: 'failed',
          code,
          message: snapshot.error?.message ?? 'Codex turn failed',
          at: new Date().toISOString(),
        },
        activity,
      });
    }
  }

  async finishTurn({ session, key, threadId, waited, message, recovered, resumed, quota, model = null, effort = null, routing = null }) {
    const record = this.store.get(key);
    const turnModel = model ?? record?.model ?? null;
    const turnEffort = effort ?? record?.effort ?? this.config.reasoningEffort ?? null;
    const base = {
      source: this.sourceInfo(record),
      thread_id: threadId,
      turn_id: session.turnId ?? null,
      model: turnModel,
      effort: turnEffort,
      recovered: recovered ? 'new-thread' : 'same-thread',
      ...(routing ? { model_fallback: routing } : {}),
    };
    if (waited.kind === 'timeout') {
      return {
        ...base,
        status: 'running',
        partial_answer: session.partialAnswer ?? null,
        notice: 'the turn is still running; call codex_poll with this turn_id to collect the answer',
        quota: compactQuota(quota ?? this.quota?.value ?? null),
      };
    }
    if (waited.kind === 'aborted') {
      await session.interrupt();
      await waitForCompletion(session.completion, 5000, null);
      this.store.update(key, {
        lastFailure: {
          status: 'cancelled',
          code: 'CODEX_CANCELLED',
          message: 'the DSH tool call was cancelled',
          at: new Date().toISOString(),
        },
      });
      return {
        ...base,
        status: 'cancelled',
        code: 'CODEX_CANCELLED',
        message: 'the DSH tool call was cancelled; turn/interrupt was sent',
        hint: hintFor('CODEX_CANCELLED'),
      };
    }
    const snapshot = waited.value ?? session.snapshot();
    const activity = activityOf(snapshot);
    if (snapshot.status === 'completed') {
      const answer = typeof snapshot.answer === 'string' ? snapshot.answer : '';
      if (!answer.trim()) {
        this.store.update(key, {
          lastFailure: {
            status: 'failed',
            code: 'CODEX_EMPTY_ANSWER',
            message: 'Codex completed the turn without a textual answer',
            at: new Date().toISOString(),
          },
          activity,
        });
        return {
          ...base,
          status: 'failed',
          code: 'CODEX_EMPTY_ANSWER',
          message: 'Codex completed the turn without a textual answer',
          activity,
          hint: 'Retry the request; if it repeats, ask Codex to answer with a short summary.',
        };
      }
      this.auto?.markSuccess(key);
      this.store.update(key, { lastFailure: null });
      this.store.recordTurn(key, { ask: message, answer, turnId: snapshot.turnId, model: turnModel, effort: turnEffort, activity });
      this.scheduleIdle();
      return {
        ...base,
        status: 'completed',
        answer,
        activity,
        quota: compactQuota(quota ?? this.quota?.value ?? null),
      };
    }
    if (snapshot.status === 'interrupted') {
      this.store.update(key, {
        lastFailure: {
          status: 'cancelled',
          code: 'CODEX_CANCELLED',
          message: 'Codex interrupted the turn',
          at: new Date().toISOString(),
        },
        activity,
      });
      return {
        ...base,
        status: 'cancelled',
        code: 'CODEX_CANCELLED',
        message: 'Codex interrupted the turn',
        activity,
      };
    }
    const code = mapTurnError(snapshot.error);
    const quotaAtFailure = code === 'CODEX_QUOTA_EXCEEDED' ? compactQuota(this.quota?.value ?? null) : null;
    if (code === 'CODEX_QUOTA_EXCEEDED') this.quota = null;
    this.store.update(key, {
      lastFailure: {
        status: 'failed',
        code,
        message: snapshot.error?.message ?? 'Codex turn failed',
        at: new Date().toISOString(),
        ...(quotaAtFailure?.resetAt ? { resetAt: quotaAtFailure.resetAt } : {}),
      },
      activity,
    });
    const error = new AdvisorError(code, snapshot.error?.message ?? 'Codex turn failed', {
      thread_id: threadId,
      turn_id: snapshot.turnId,
      activity,
      quota: quotaAtFailure ?? undefined,
    });
    this.lastError = { code, message: error.message };
    this.log('warn', { event: 'turn-failed', code, threadId, turnId: snapshot.turnId, message: snapshot.error?.message });
    throw error;
  }

  async poll(args, exec) {
    this.assertAlive();
    const key = this.sessionKey(exec);
    const record = this.store.get(key);
    const threadId = typeof args?.thread_id === 'string' && args.thread_id ? args.thread_id : record?.threadId;
    if (!threadId) throw new AdvisorError('CODEX_NO_THREAD', 'no Codex thread is bound to this DSH session yet');
    const client = await this.ensureClient(exec?.signal);
    const session = client.activeTurns.get(threadId);
    const requestedTurn = typeof args?.turn_id === 'string' && args.turn_id ? args.turn_id : null;
    if (!session) {
      const same = !requestedTurn || requestedTurn === record?.lastTurnId;
      if (record?.lastFailure?.code === 'CODEX_QUOTA_EXCEEDED') {
        const workspace = record?.cwd ?? null;
        this.recordAutoQuotaFailure(key, {
          failedAt: record.lastFailure.at,
          resetAt: record.lastFailure.resetAt ?? null,
          threadId,
          workspace,
        });
      }
      return {
        source: this.sourceInfo(record),
        status: 'idle',
        thread_id: threadId,
        turn_id: record?.lastTurnId ?? null,
        answer: same ? (record?.digest?.lastAnswer ?? null) : null,
        last_failure: record?.lastFailure ?? null,
        notice: 'no turn is currently running on this thread',
      };
    }
    if (requestedTurn && session.turnId && requestedTurn !== session.turnId) {
      throw new AdvisorError('CODEX_TURN_NOT_FOUND', `turn ${requestedTurn} is not the active turn on this thread`, {
        thread_id: threadId,
        turn_id: session.turnId,
      });
    }
    const waitSeconds = clampNumber(args?.wait_seconds, Math.min(60, this.config.defaultWaitSeconds), 0, 600);
    const waited = await waitForCompletion(session.completion, waitSeconds * 1000, exec?.signal);
    return this.finishTurn({ session, key, threadId, waited, message: null, recovered: false, resumed: true, quota: this.quota?.value ?? null });
  }

  async cancel(args, exec) {
    this.assertAlive();
    const key = this.sessionKey(exec);
    const record = this.store.get(key);
    const threadId = typeof args?.thread_id === 'string' && args.thread_id ? args.thread_id : record?.threadId;
    if (!threadId) throw new AdvisorError('CODEX_NO_THREAD', 'no Codex thread is bound to this DSH session yet');
    const client = await this.ensureClient(exec?.signal);
    const session = client.activeTurns.get(threadId);
    if (!session) return { source: this.sourceInfo(record), status: 'idle', thread_id: threadId, notice: 'no turn is currently running on this thread' };
    const turnId = session.turnId ?? null;
    await session.interrupt();
    const waited = await waitForCompletion(session.completion, 5000, null);
    const snapshot = waited.kind === 'completed' ? waited.value : session.snapshot();
    return {
      source: this.sourceInfo(record),
      status: snapshot.status === 'interrupted' ? 'cancelled' : (snapshot.status ?? 'cancelled'),
      thread_id: threadId,
      turn_id: turnId,
      answer: snapshot.answer ?? null,
      notice: 'turn/interrupt was sent',
    };
  }

  snapshot(args, exec) {
    const key = this.sessionKey(exec);
    const record = this.store.get(key);
    const threads = this.store.threads(key);
    const source = this.sourceInfo(record);
    if (!record) {
      return {
        source,
        status: 'empty',
        thread_id: null,
        active_thread_id: null,
        threads,
        label: null,
        model: this.config.model || null,
        effort: this.config.reasoningEffort || null,
        asks: 0,
        last_ask_at: null,
        last_ask: null,
        last_answer_at: null,
        last_answer: null,
        last_failure: null,
        last_activity: null,
        quota: quotaSummary(this.quota ? this.quota.value : null),
        pending_approval: this.pendingApprovalFor(key),
        prefs: this.prefsFor(key),
        auto_mode: this.autoStateFor(key),
      };
    }
    const digest = record.digest ?? {};
    return {
      source,
      status: record.lastAnswerAt ? 'ready' : 'bound',
      thread_id: record.threadId,
      active_thread_id: record.threadId,
      threads,
      label: record.label ?? null,
      model: record.model ?? this.config.model ?? null,
      effort: record.effort ?? this.config.reasoningEffort ?? null,
      asks: Array.isArray(digest.asks) ? digest.asks.length : 0,
      last_ask_at: record.lastAskAt ?? null,
      last_ask: Array.isArray(digest.asks) && digest.asks.length > 0 ? clipText(digest.asks.at(-1), 500) : null,
      last_answer_at: record.lastAnswerAt ?? null,
      last_answer: typeof digest.lastAnswer === 'string' ? clipText(digest.lastAnswer, 400) : null,
      last_failure: record.lastFailure
        ? { ...record.lastFailure, message: clipText(record.lastFailure.message, 300) }
        : null,
      last_activity: record.activity ?? null,
      quota: quotaSummary(this.quota ? this.quota.value : null),
      pending_approval: this.pendingApprovalFor(key),
      prefs: this.prefsFor(key),
      auto_mode: this.autoStateFor(key),
    };
  }

  async history(args, exec) {
    this.assertAlive();
    const key = this.sessionKey(exec);
    const record = this.store.get(key);
    const threads = this.store.threads(key);
    const selector = typeof args?.thread === 'string' && args.thread.trim() ? args.thread.trim()
      : (typeof args?.thread_id === 'string' && args.thread_id.trim() ? args.thread_id.trim() : null);
    const selected = selector ? findThread(threads, selector) : (record ? threads.find((thread) => thread.threadId === record.threadId) : null);
    if (!selected) {
      if (selector) {
        throw new AdvisorError('CODEX_THREAD_NOT_FOUND', `no Codex thread matches "${selector}"`, {
          threads: threads.map((thread) => ({ thread_id: thread.threadId, label: thread.label, model: thread.model })),
        });
      }
      throw new AdvisorError('CODEX_NO_THREAD', 'no Codex thread is bound to this DSH session yet');
    }
    const threadId = selected.threadId;
    const limit = clampNumber(args?.limit, 5, 1, 20);
    const client = await this.ensureClient(exec?.signal);
    let raw;
    try {
      raw = await client.readThread(threadId, { signal: exec?.signal });
    } catch (err) {
      const code = mapResumeError(err);
      throw new AdvisorError(code, err?.message ?? 'thread/read failed', { thread_id: threadId, cause: err?.message ?? null });
    }
    const thread = raw?.thread ?? raw ?? {};
    const turnMeta = this.store.turnMeta(key, threadId);
    const allTurns = Array.isArray(thread.turns) ? thread.turns : [];
    const turns = allTurns.slice(-limit).map((turn) => summarizeTurn(turn, turnMeta));
    this.scheduleIdle();
    const lastMeta = Object.values(turnMeta).at(-1) ?? null;
    return {
      source: this.sourceInfo(selected),
      thread_id: threadId,
      active_thread_id: record?.threadId ?? null,
      threads,
      label: selected.label ?? null,
      model: selected.model ?? thread.model ?? this.config.model ?? null,
      effort: lastMeta?.effort ?? selected.effort ?? this.config.reasoningEffort ?? null,
      total_turns: allTurns.length,
      returned: turns.length,
      turns,
      active_turn: this.client && this.client.activeTurns.get(threadId)
        ? { turn_id: this.client.activeTurns.get(threadId).turnId ?? null }
        : null,
      pending_approval: this.pendingApprovalFor(key),
      quota: quotaSummary(this.quota ? this.quota.value : null),
      prefs: this.prefsFor(key),
    };
  }

  async status(args, exec) {
    const key = this.sessionKey(exec);
    let quota = this.quota?.value ?? null;
    let loaded = null;
    try {
      if (this.client?.state === 'ready') {
        const raw = await withTimeout(this.client.rateLimits({}), 5000);
        quota = normalizeQuota(raw);
        this.rememberQuota(quota);
      }
    } catch (err) {
      this.log('debug', { event: 'status-quota-failed', message: err?.message });
    }
    try {
      if (this.client?.state === 'ready') {
        const value = await withTimeout(this.client.loadedThreads({}), 5000);
        loaded = Array.isArray(value?.data) ? value.data : null;
      }
    } catch { /* optional */ }
    const record = this.store.get(key);
    const threads = this.store.threads(key);
    return {
      source: this.sourceInfo(record),
      status: 'ok',
      threads,
      active_thread_id: record?.threadId ?? null,
      codex: {
        version: this.client?.version ?? null,
        userAgent: this.client?.userAgent ?? null,
        codexHome: this.client?.codexHome ?? null,
        state: this.client?.state ?? 'idle',
        argv: this.argv ?? null,
      },
      routing: {
        default_purpose: DEFAULT_PURPOSE,
        policy: Object.fromEntries(Object.entries(PURPOSE_POLICY).map(([purpose, value]) => [purpose, {
          family: value.family,
          model: value.model,
          effort: value.effort,
          label: value.label,
        }])),
        latest: latestByFamily(this.modelCatalog ?? [], this.config.fallbackModel),
        catalog: Array.isArray(this.modelCatalog) ? this.modelCatalog.map((entry) => entry.id) : null,
        catalog_at: this.modelCatalogAt || null,
      },
      thread: record ? {
        thread_id: record.threadId,
        label: record.label ?? null,
        generation: record.generation,
        cwd: record.cwd,
        model: record.model,
        effort: record.effort ?? null,
        last_turn_id: record.lastTurnId,
        last_ask_at: record.lastAskAt,
        last_answer_at: record.lastAnswerAt,
      } : null,
      active_turn: this.client?.activeTurns.get(record?.threadId)
        ? { turn_id: this.client.activeTurns.get(record.threadId).turnId }
        : null,
      loaded_threads: loaded,
      quota: compactQuota(quota),
      quota_windows: quotaSummary(quota),
      pending_approval: this.pendingApprovalFor(key),
      prefs: this.prefsFor(key),
      last_error: this.lastError,
      state_dir: this.store.dir,
      config: {
        sandbox: this.config.sandbox,
        approvalPolicy: this.config.approvalPolicy,
        model: this.config.model || null,
        fallbackModel: this.config.fallbackModel || null,
        reasoningEffort: this.config.reasoningEffort || null,
        allowedCwdRoots: [...(this.config.allowedCwdRoots ?? [])],
        approvalForExpensive: this.config.approvalForExpensive,
        defaultWaitSeconds: this.config.defaultWaitSeconds,
        maxWaitSeconds: this.config.maxWaitSeconds,
        idleRecycleMs: this.config.idleRecycleMs,
      },
      tools: [...TOOL_NAMES],
    };
  }

  async reset(args, exec) {
    this.assertAlive();
    const key = this.sessionKey(exec);
    const { cwd } = await this.resolveCwd(args, exec);
    await this.preflightQuota(exec?.signal).catch(() => null);
    const client = await this.ensureClient(exec?.signal);
    const existing = this.store.get(key);
    const catalog = await this.modelCatalogFor(client, { signal: exec?.signal });
    const requestedModel = typeof args?.model === 'string' && args.model.trim() ? args.model.trim() : null;
    if (requestedModel && !isKnownModel(requestedModel, catalog ?? [])) {
      throw new AdvisorError('CODEX_BAD_ARGS', `unknown model "${requestedModel}"; use a known id or family (${MODEL_FAMILIES.join(', ')})`);
    }
    const model = modelForNewThread(args, this.config, catalog);
    const effort = effortForTurn(args, this.config, this.config.reasoningEffort, model);
    const label = newThreadLabel(args, typeof args?.reason === 'string' ? args.reason : 'New Codex thread');
    const thread = await client.startThread({
      cwd,
      sandbox: this.config.sandbox,
      approvalPolicy: this.config.approvalPolicy,
      model: model || undefined,
      developerInstructions: resolveDeveloperInstructions(this.config),
      signal: exec?.signal,
    });
    const record = this.store.bind(key, thread, { cwd, model, effort, label });
    return {
      source: this.sourceInfo(record),
      status: 'reset',
      old_thread_id: existing?.threadId ?? null,
      thread_id: thread.id,
      label,
      model,
      effort,
      generation: record.generation,
      threads: this.store.threads(key),
      reason: typeof args?.reason === 'string' ? args.reason : null,
    };
  }

  scheduleIdle() {
    this.clearIdle();
    if (!this.config.idleRecycleMs) return;
    this.idleTimer = setTimeout(async () => {
      const client = this.client;
      if (!client) return;
      if (client.activeTurns.size > 0) { this.scheduleIdle(); return; }
      if (this.auto?.hasWaiting()) { this.scheduleIdle(); return; }
      this.client = null;
      try { await client.close(); } catch { /* ignore */ }
      this.store.event('info', 'idle-recycle', { argv: this.argv?.[0] ?? null });
    }, this.config.idleRecycleMs);
    this.idleTimer.unref?.();
  }

  clearIdle() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  async dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.clearIdle();
    if (this.autoHandoffTimer) {
      clearInterval(this.autoHandoffTimer);
      this.autoHandoffTimer = null;
    }
    this.auto?.dispose();
    for (const { session } of this.active.values()) {
      try { await session.interrupt(); } catch { /* ignore */ }
    }
    this.active.clear();
    const client = this.client;
    this.client = null;
    if (client) {
      try { await client.close(); } catch (err) { this.log('warn', { event: 'dispose-close-failed', message: err?.message }); }
    }
    try {
      this.store.setBridge({ pid: process.pid, stoppedAt: new Date().toISOString() });
    } catch { /* ignore */ }
  }
}

function mapTransportError(err) {
  if (err instanceof AdvisorError) return err;
  const text = `${err?.message ?? ''}`.toLowerCase();
  if (text.includes('no rollout found')) return new AdvisorError('CODEX_THREAD_NOT_FOUND', err?.message ?? 'thread not found', {});
  if (text.includes('active writer')) return new AdvisorError('CODEX_THREAD_BUSY', err?.message ?? 'thread busy', {});
  if (err?.code === 'TIMEOUT') return new AdvisorError('CODEX_TIMEOUT', err?.message ?? 'timed out', {});
  if (err?.code === 'ABORTED') return new AdvisorError('CODEX_CANCELLED', err?.message ?? 'aborted', {});
  return new AdvisorError('CODEX_TURN_START_FAILED', err?.message ?? 'turn/start failed', { cause: err?.message ?? null });
}

function summarizeTurn(turn, turnMeta = null) {
  const items = Array.isArray(turn?.items) ? turn.items : [];
  const asks = [];
  const answers = [];
  const commands = [];
  const files = [];
  for (const item of items) {
    const type = String(item?.type ?? item?.itemType ?? '').toLowerCase();
    if (type.includes('usermessage') || type.includes('user_message')) {
      const text = itemText(item);
      if (text) asks.push(text);
    } else if (type.includes('agentmessage') || type.includes('agent_message')) {
      const text = itemText(item);
      if (text) answers.push(text);
    } else if (type.includes('commandexecution') || type.includes('command_execution')) {
      commands.push({
        command: clipText(item?.command ?? item?.cmd ?? '', 500),
        status: item?.status ?? null,
        exit_code: item?.exitCode ?? item?.exit_code ?? null,
      });
    } else if (type.includes('filechange') || type.includes('file_change')) {
      files.push(...itemPaths(item));
    }
  }
  const fallbackAsk = typeof turn?.text === 'string' ? turn.text : '';
  const meta = turn?.id && turnMeta ? turnMeta[turn.id] ?? null : null;
  return {
    turn_id: turn?.id ?? null,
    status: turn?.status ?? null,
    created_at: turn?.createdAt ?? turn?.startedAt ?? turn?.created_at ?? null,
    model: meta?.model ?? null,
    effort: meta?.effort ?? null,
    ask: asks.length > 0 ? clipText(asks.at(-1), 1000) : (fallbackAsk ? clipText(fallbackAsk, 1000) : null),
    answer: answers.length > 0 ? clipText(answers.at(-1), 2000) : null,
    error: typeof turn?.error === 'string'
      ? clipText(turn.error, 1000)
      : (turn?.error?.message ? clipText(turn.error.message, 1000) : null),
    commands,
    files: [...new Set(files)],
  };
}

function itemText(item) {
  if (typeof item?.text === 'string') return item.text;
  const content = item?.content;
  if (Array.isArray(content)) {
    return content.map((part) => (typeof part === 'string' ? part : (part?.text ?? ''))).filter(Boolean).join('\n');
  }
  return '';
}

function itemPaths(item) {
  const paths = [];
  if (Array.isArray(item?.paths)) paths.push(...item.paths);
  if (typeof item?.path === 'string') paths.push(item.path);
  if (Array.isArray(item?.changes)) {
    for (const change of item.changes) {
      if (typeof change === 'string') paths.push(change);
      else if (change?.path) paths.push(change.path);
    }
  }
  return paths.filter((path) => typeof path === 'string' && path);
}

function clipText(value, max) {
  const text = String(value ?? '');
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function activityOf(snapshot) {
  if (!snapshot) return null;
  const files = Array.isArray(snapshot.files) ? snapshot.files : [];
  const commands = Array.isArray(snapshot.commands) ? snapshot.commands : [];
  const declined = (snapshot.declinedApprovals ?? 0) + (snapshot.declinedItems ?? 0);
  if (files.length === 0 && commands.length === 0 && declined === 0) return null;
  return { files, commands, declined };
}

function clampNumber(value, fallback, min, max) {
  const number = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : fallback;
  return Math.min(max, Math.max(min, number));
}

function waitForCompletion(promise, timeoutMs, signal) {
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
      resolve(value);
    };
    const onAbort = () => finish({ kind: 'aborted' });
    if (signal?.aborted) { onAbort(); return; }
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => finish({ kind: 'timeout' }), Math.max(0, timeoutMs));
    timer.unref?.();
    promise.then((value) => finish({ kind: 'completed', value }));
  });
}

function withTimeout(promise, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out after ${timeoutMs}ms`)), timeoutMs);
    timer.unref?.();
    promise.then((value) => { clearTimeout(timer); resolve(value); }, (err) => { clearTimeout(timer); reject(err); });
  });
}

export function usageSectionText(config) {
  const approvalLine = config.approvalForExpensive
    ? '- Expensive models (terra, sol, astra; anything above luna) need the user to approve each ask in the card or panel before it is sent. `codex_ask` waits for that click and then reports CODEX_APPROVAL_REJECTED or CODEX_APPROVAL_TIMEOUT instead of sending. `codex_quota` reads remaining five-hour and weekly quota without spending any.'
    : '- Expensive-model approval is disabled (approvalForExpensive=false): asks are sent without a human click. Check `codex_quota` before large batches.';
  const cwdLine = (config.allowedCwdRoots?.length ?? 0) > 0
    ? '- The working directory defaults to the DSH session workspace. Pass `cwd` (an absolute directory inside the configured allowedCwdRoots) to run a thread in another directory. A thread keeps the directory it was created in; switching directories needs `new_thread=true`.'
    : '- The working directory defaults to the DSH session workspace; per-call `cwd` is disabled until allowedCwdRoots is configured.';
  const sandboxNote = config.sandbox === 'danger-full-access'
    ? '- Sandbox is danger-full-access: Codex runs commands with your full user rights and no sandbox. Only dispatch tasks you trust, keep cwd inside allowedCwdRoots, and review the resulting diff.'
    : null;
  return [
    '## Codex advisor (multi-thread)',
    '',
    'Codex is a complementary reasoning partner, not a second DSH. Use it where an independent plan, hard architecture review, or final acceptance adds real value.',
    'A DSH session can own several persistent, labeled Codex threads. The active thread is the default.',
    '',
    'Thread lifecycle:',
    '- Continue the active thread for the same objective, iterative implementation, debugging the same area, or follow-up on the same work.',
    '- Start a new thread only for a materially different aspect, a fresh high-stakes review, or a task that needs a different model class. Do not start a thread per message; one thread per coherent aspect.',
    '- Use `label` for a human-readable topic. Use `codex_status` to see labeled threads; use `thread` to continue one; `codex_history` reads it without switching.',
    '',
    'Routing (caller chooses purpose; the plugin applies the table, it does not infer from text):',
    '- `architecture`: astra / max. Hard architecture and irreversible tradeoffs.',
    '- `plan`: astra / high. Implementation strategy and sequencing.',
    '- `review`: sol / max. Independent correctness, security, or design review.',
    '- `accept`: astra / high. Final acceptance of completed work.',
    '- `implement`: sol / medium. Multi-file implementation with real integration risk.',
    '- `debug`: sol / medium. Root-cause investigation of a failing system.',
    '- `explore`: terra / high. Open-ended reconnaissance or option comparison; no production writes.',
    '- `general`: terra / medium. Default fallback for cross-cutting work that fits no narrower intent.',
    '- `verify`: luna / max. Bounded test, CI, or reproduction verification. Luna is floored at max.',
    '- `routine`: luna / max. Mechanical, high-certainty, low-blast-radius operations. Luna is floored at max.',
    '- Model policy names a family (astra/sol/terra/luna), not a frozen version: the newest visible Codex model in that family is selected from `model/list`. A short message can be hard architecture; a long message can be routine. Judge importance and ambiguity, not size.',
    '- If the requested family is not offered by the current Codex account, the plugin falls back to `fallbackModel` when configured, otherwise to the account default from `model/list`. The tool result reports the actual `model`, and `model_fallback` when a fallback happened.',
    '- A model is fixed for a thread. To change model, create a new thread; do not repeatedly switch models inside one coherent advisor conversation. Effort can change on every ask (`low`, `medium`, `high`, `xhigh`, `max`, `ultra`).',
    '',
    'Usage:',
    `- \`codex_ask\` sends one message (sandbox: ${config.sandbox}); send only the delta. Use \`purpose\` when model/effort are omitted.`,
    '- For a new thread, put durable context in `brief`; afterwards send deltas.',
    '- Do not paste large files: pass paths. The advisor reads the working directory itself.',
    cwdLine,
    '- Long turns: call `codex_ask` with a small `wait_seconds`, then `codex_poll` with the returned `turn_id`.',
    '- `codex_cancel` interrupts; `codex_status` shows health/quota/threads; `codex_history` returns turns with per-turn model/effort.',
    approvalLine,
    ...(sandboxNote ? [sandboxNote] : []),
    '- Answers follow the thread\'s developer instructions (the built-in default asks for English). When you use a `codex_*` result, label it explicitly as **Codex advisor** and include its thread/turn; never present Codex\'s answer as your own.',
    '- The advisor may modify the working directory (workspace-write). Review `activity.files` and the resulting diff before accepting its work.',
  ].join('\n');
}

const RESULT_SCHEMA = { type: 'object', additionalProperties: true };

export function buildTools(manager) {
  const make = (definition) => ({
    ...definition,
    isConcurrencySafe: () => false,
    output: {
      schema: RESULT_SCHEMA,
      render: (_args, value) => renderToolResult(definition.name, value),
    },
  });

  return [
    make({
      name: 'codex_ask',
      description: [
        'Ask a persistent Codex advisor thread for this DSH session.',
        'A DSH session can own several labeled Codex threads; the active one is used by default. Continue a thread for related work; start a new thread only for a genuinely different aspect, a fresh high-stakes review, or a different model class. Do not create a thread per message.',
        'A model is fixed for the thread lifetime. Choose it when starting a thread by task difficulty and importance, not by message length: gpt-6-astra for the hardest/highest-stakes work, gpt-6.1-sol for complex implementation/debugging, gpt-6.1-terra for balanced work, gpt-6-luna for routine verification. Effort can change on every ask.',
        'Send only the new request; use `brief` when creating a thread. Answers follow the thread\'s developer instructions (the built-in default asks for English).',
        'Returns the final answer within `wait_seconds`; otherwise status=running with a turn_id for codex_poll.',
        'The working directory defaults to the DSH session workspace; pass `cwd` (absolute, inside the configured allowedCwdRoots) to run the thread elsewhere. A thread keeps the directory it was created in, so switching directories needs new_thread=true.',
        'If the requested model family is not offered by the account, the plugin falls back to fallbackModel or the account default; the result reports model_fallback.',
        'The advisor runs under the user\'s ChatGPT/Codex login and may modify the session working directory.',
        'This is external Codex output; attribute it explicitly when you use it.',
      ].join(' '),
      parameters: {
        type: 'object',
        properties: {
          message: { type: 'string', description: 'The new request for the advisor. Do not repeat context the thread already has.' },
          wait_seconds: { type: 'integer', minimum: 0, maximum: 1800, default: 180, description: 'How long to wait for the final answer before returning a running turn.' },
          brief: { type: 'string', description: 'Durable context for a newly created thread (new_thread/reset/recovery).' },
          thread: { type: 'string', description: 'Continue an existing Codex thread by its label (or id). Defaults to the active thread. Cannot be combined with new_thread.' },
          thread_id: { type: 'string', description: 'Exact existing thread id, when known. Prefer thread labels.' },
          new_thread: { type: 'boolean', default: false, description: 'Create a new Codex thread for a materially different aspect or a different model. Keep one thread per coherent aspect.' },
          label: { type: 'string', description: 'Human-readable label for a new thread; defaults to a short form of message.' },
          model: {
            type: 'string',
            description: 'New thread only. Exact model id or family alias (astra/sol/terra/luna); a family alias resolves to the newest visible version from Codex model/list. Omitted uses purpose policy or config. Naming a different model on an existing thread is rejected.',
          },
          effort: {
            type: 'string',
            enum: [...EFFORT_CHOICES],
            description: 'Reasoning effort for this turn; may change between turns on the same thread. Omitted uses purpose policy or config. Luna models are floored at max.',
          },
          purpose: {
            type: 'string',
            enum: [...PURPOSE_CHOICES],
            description: 'Routing intent, not a description of message length. architecture: astra max. plan: astra high. review: sol max. accept: astra high. implement/debug: sol medium. explore: terra high. general: terra medium (default fallback). verify/routine: luna max; Luna is floored at max. Effort may be raised per turn; model is pinned when the thread is created.',
          },
          reset: { type: 'boolean', default: false, description: 'Deprecated alias for new_thread=true.' },
          cwd: {
            type: 'string',
            description: 'Optional absolute working directory for a new thread, or for continuing a thread already bound to that directory. Must resolve inside the plugin\'s allowedCwdRoots; omitted uses the DSH session workspace. Changing directories requires new_thread=true.',
          },
        },
        required: ['message'],
      },
      timeoutMs: manager.config.maxWaitSeconds * 1000 + 30000,
      execute: (args, exec) => runTool(manager, 'ask', args, exec),
    }),
    make({
      name: 'codex_poll',
      description: 'Fetch the result of a running or finished Codex advisor turn. Waits up to wait_seconds; returns status=running if it is still working.',
      parameters: {
        type: 'object',
        properties: {
          thread_id: { type: 'string', description: 'Defaults to this session\'s bound thread.' },
          turn_id: { type: 'string', description: 'The turn to collect; defaults to the active turn.' },
          wait_seconds: { type: 'integer', minimum: 0, maximum: 600, default: 60 },
        },
      },
      timeoutMs: 600 * 1000 + 30000,
      execute: (args, exec) => runTool(manager, 'poll', args, exec),
    }),
    make({
      name: 'codex_cancel',
      description: 'Interrupt the running Codex advisor turn on this session\'s thread (sends turn/interrupt).',
      parameters: {
        type: 'object',
        properties: {
          thread_id: { type: 'string', description: 'Defaults to this session\'s bound thread.' },
          turn_id: { type: 'string', description: 'Optional expected turn id.' },
        },
      },
      timeoutMs: 60000,
      execute: (args, exec) => runTool(manager, 'cancel', args, exec),
    }),
    make({
      name: 'codex_status',
      description: 'Health and state of the Codex advisor: app-server, labeled threads, active thread, quota, last error.',
      parameters: { type: 'object', properties: {} },
      timeoutMs: 60000,
      execute: (args, exec) => runTool(manager, 'status', args, exec),
    }),
    make({
      name: 'codex_quota',
      description: [
        'Read the Codex account rate-limit windows without starting a turn.',
        'Returns the five-hour window and the weekly window as remaining percentages, plus the reset time when Codex reports one.',
        'Use it when the user asks how much Codex quota is left, or before planning a large batch of expensive asks.',
      ].join(' '),
      parameters: { type: 'object', properties: {} },
      execute: (args, exec) => runTool(manager, 'quotaReport', args, exec),
    }),
    make({
      name: 'codex_history',
      description: [
        'Read a Codex advisor thread history: turns, asks, final answers, commands and file changes.',
        'Use it to show exactly which parts came from Codex; forward the source field as provenance.',
        'Per-turn model/effort metadata is included when available. Returns the last `limit` turns.',
      ].join(' '),
      parameters: {
        type: 'object',
        properties: {
          thread: { type: 'string', description: 'Thread label (or id) to read; defaults to the active thread.' },
          thread_id: { type: 'string', description: 'Exact thread id, when known.' },
          limit: { type: 'integer', minimum: 1, maximum: 20, default: 5 },
        },
      },
      timeoutMs: 60000,
      execute: (args, exec) => runTool(manager, 'history', args, exec),
    }),
    make({
      name: 'codex_reset',
      description: 'Start a new Codex advisor thread for this DSH session (the old thread is kept and labeled). Prefer codex_ask with new_thread=true for normal new aspects.',
      parameters: {
        type: 'object',
        properties: {
          reason: { type: 'string', description: 'Why a new thread is needed; recorded in diagnostics and used as the label fallback.' },
          label: { type: 'string', description: 'Human-readable label for the new thread.' },
          cwd: { type: 'string', description: 'Optional absolute working directory for the new thread; must resolve inside the plugin\'s allowedCwdRoots. Omitted uses the DSH session workspace.' },
          model: { type: 'string', description: 'New thread only. Exact model id or family alias; a family alias resolves to the newest visible Codex model in that family.' },
          effort: { type: 'string', enum: [...EFFORT_CHOICES], description: 'Default effort for the new thread.' },
          purpose: { type: 'string', enum: [...PURPOSE_CHOICES], description: 'New thread routing intent: architecture/plan/review/accept -> astra; implement/debug -> sol; explore/general -> terra; verify/routine -> luna. Latest family version is resolved from Codex model/list.' },
        },
      },
      timeoutMs: 120000,
      execute: (args, exec) => runTool(manager, 'reset', args, exec),
    }),
  ];
}

async function runTool(manager, method, args, exec) {
  try {
    return await manager[method](args ?? {}, exec);
  } catch (err) {
    if (err instanceof AdvisorError) {
      if (err.code === 'CODEX_QUOTA_EXCEEDED' && (method === 'ask' || method === 'poll')) {
        const workspace = manager.store.get(manager.sessionKey(exec))?.cwd
          ?? err.details?.workspace
          ?? manager.autoWorkspaceForSession(manager.sessionKey(exec))
          ?? null;
        manager.recordAutoQuotaFailure(manager.sessionKey(exec), {
          resetAt: err.details?.quota?.resetAt ?? null,
          threadId: err.details?.thread_id ?? null,
          workspace,
        });
      }
      return {
        source: manager.sourceInfo(),
        status: 'failed',
        code: err.code,
        message: err.message,
        hint: hintFor(err.code),
        ...(err.details ?? {}),
      };
    }
    return {
      source: manager.sourceInfo(),
      status: 'failed',
      code: 'CODEX_INTERNAL',
      message: err?.message ?? String(err),
      hint: 'Check events.ndjson in the advisor state directory.',
    };
  }
}

export function renderToolResult(name, value) {
  if (!value || typeof value !== 'object') return [{ type: 'text', text: String(value ?? '') }];
  if (name === 'codex_status') return [{ type: 'text', text: JSON.stringify(value, null, 2) }];
  if (name === 'codex_history') return [{ type: 'text', text: renderHistory(value) }];
  const lines = [];
  if (value.source) {
    const src = value.source;
    lines.push(`source: ${src.kind ?? 'codex-advisor'} (external Codex)  plugin: ${src.plugin ?? 'dsh-codex-advisor'} ${src.version ?? ''}`.trim());
    const model = value.model ?? src.model;
    const effort = value.effort ?? src.effort;
    if (model || effort) lines.push(`model: ${model ?? 'default'}  effort: ${effort ?? 'default'}`);
    if (value.model_fallback && typeof value.model_fallback === 'object') {
      lines.push(`model fallback: requested ${value.model_fallback.requested_family ?? '?'} family, using ${value.model_fallback.resolved_model ?? model ?? '?'}`);
    }
  }
  lines.push(`status: ${value.status ?? 'unknown'}${value.code ? ` (${value.code})` : ''}`);
  if (value.last_failure) {
    lines.push(`last failure: ${value.last_failure.code ?? 'unknown'} - ${value.last_failure.message ?? ''}`.trim());
  }
  if (value.thread_id) lines.push(`thread: ${value.thread_id}${value.turn_id ? `  turn: ${value.turn_id}` : ''}`);
  if (value.recovered === 'new-thread') lines.push('notice: the previous Codex thread could not be resumed; a new thread was started with a compact digest.');
  if (value.notice) lines.push(value.notice);
  if (typeof value.answer === 'string' && value.answer) {
    lines.push('', value.answer);
  } else if (typeof value.partial_answer === 'string' && value.partial_answer) {
    lines.push('', value.partial_answer);
  } else if (value.message) {
    lines.push('', value.message);
  }
  if (value.activity) {
    const files = value.activity.files ?? [];
    const commands = value.activity.commands ?? [];
    if (files.length > 0) {
      const paths = [...new Set(files.flatMap((file) => file.paths ?? []))].slice(0, 20);
      lines.push('', `files changed: ${paths.length > 0 ? paths.join(', ') : files.length}`);
    }
    if (commands.length > 0) lines.push(`commands run: ${commands.length}`);
    if (value.activity.declined) lines.push(`approvals declined: ${value.activity.declined}`);
  }
  if (value.quota?.resetAt) lines.push('', `quota reset: ${value.quota.resetAt}`);
  if (value.hint) lines.push('', `hint: ${value.hint}`);
  return [{ type: 'text', text: lines.join('\n') }];
}

function renderHistory(value) {
  const source = value.source ?? {};
  const lines = [];
  lines.push(`source: ${source.kind ?? 'codex-advisor'} (external Codex)  plugin: ${source.plugin ?? 'dsh-codex-advisor'} ${source.version ?? ''}`.trim());
  lines.push(`thread: ${value.thread_id ?? 'unknown'}  model: ${value.model ?? source.model ?? 'default'}  effort: ${value.effort ?? source.effort ?? 'default'}`);
  lines.push(`turns: ${value.returned ?? 0}/${value.total_turns ?? value.returned ?? 0}`);
  for (const turn of value.turns ?? []) {
    lines.push('', `- ${turn.turn_id ?? 'turn'} [${turn.status ?? 'unknown'}]`);
    if (turn.ask) lines.push(`  ask: ${turn.ask}`);
    if (turn.answer) lines.push(`  answer: ${turn.answer}`);
    if (turn.commands?.length) {
      lines.push(`  commands: ${turn.commands.map((command) => `${command.command}${command.status ? ` (${command.status})` : ''}`).join(' | ')}`);
    }
    if (turn.files?.length) lines.push(`  files: ${turn.files.join(', ')}`);
  }
  return lines.join('\n');
}
