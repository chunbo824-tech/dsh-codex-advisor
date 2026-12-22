/**
 * dsh-codex-advisor — persistent Codex advisor for DSH sessions.
 *
 * A Host-only Cordis plugin: one Codex app-server child, one persistent Codex
 * thread per DSH session, five tools, and a durable session -> thread binding.
 */
import os from 'node:os';
import { join } from 'node:path';
import {
  AdvisorManager,
  PLUGIN_VERSION,
  TOOL_NAMES,
  buildTools,
  resolveConfig,
  resolveUsagePrompt,
} from './lib/manager.mjs';
import { AdvisorStore } from './lib/store.mjs';
import { nodeSpawn } from './lib/spawn.mjs';
import { UpdateService } from './lib/update.mjs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PANEL_DOCK_SPEC, PANEL_DOCK_VERSION, needsInstall, readInstalledVersion } from './lib/panel-dock.mjs';

export const name = 'codex-advisor';
export const inject = ['tools'];
const activeManagers = new WeakMap();

/** Quota coordinator access to the embedded Advisor manager for this plugin context. */
export function managerForContext(ctx) {
  return activeManagers.get(ctx) ?? null;
}

export function apply(ctx, rawConfig = {}) {
  const config = resolveConfig(rawConfig ?? {});
  if (!config.enabled) return;
  const logger = makeLogger(ctx);
  const log = (level, data) => {
    try {
      const fn = logger[level] ?? logger.info;
      fn?.(data);
    } catch { /* ignore */ }
  };

  const dshHome = process.env.DSH_HOME || join(os.homedir(), '.dsh');
  const stateDir = config.stateDir || join(dshHome, 'codex-advisor');
  const store = new AdvisorStore({
    dir: stateDir,
    maxThreads: config.maxThreads,
    digestBytes: config.digestBytes,
    logger: log,
  });
  try {
    store.load();
    store.setBridge({
      pid: process.pid,
      startedAt: new Date().toISOString(),
      plugin: 'dsh-codex-advisor',
      version: PLUGIN_VERSION,
      sandbox: config.sandbox,
    });
    store.event('info', 'activate', { pid: process.pid, stateDir, sandbox: config.sandbox });
  } catch (err) {
    log('warn', { event: 'state-init-failed', message: err?.message ?? String(err) });
  }

  const subprocess = typeof ctx.get === 'function' ? ctx.get('subprocess') : ctx.subprocess;
  const spawn = typeof subprocess?.spawn === 'function' ? subprocess.spawn.bind(subprocess) : nodeSpawn();
  const workingDirectory = typeof ctx.get === 'function' ? ctx.get('workingDirectory') : ctx.workingDirectory;
  const cwdResolver = async (exec) => {
    try {
      if (workingDirectory?.ensure && exec?.agent) return await workingDirectory.ensure(exec.agent);
    } catch (err) {
      log('warn', { event: 'cwd-resolve-failed', message: err?.message ?? String(err) });
    }
    return config.cwd || process.cwd();
  };

  const manager = new AdvisorManager({ ctx, config, store, logger: log, spawn, cwdResolver });
  activeManagers.set(ctx, manager);
  const updateService = new UpdateService(ctx, { currentVersion: PLUGIN_VERSION });
  // Registration health is surfaced through /ping so a DSH release that changes
  // the tool registry contract is diagnosable without reading host logs.
  const toolHealth = { registered: [], failed: [] };

  const tools = typeof ctx.get === 'function' ? ctx.get('tools') : ctx.tools;
  if (!tools || typeof tools.register !== 'function') {
    log('warn', { event: 'tools-service-missing' });
    return;
  }
  const disposers = [];
  queueWebRoutes(ctx, manager, updateService, disposers, log, 0, toolHealth);
  for (const definition of buildTools(manager)) {
    try {
      const dispose = tools.register(definition);
      if (typeof dispose === 'function') disposers.push(dispose);
      toolHealth.registered.push(definition.name);
    } catch (err) {
      toolHealth.failed.push(definition.name);
      log('warn', { event: 'tool-register-failed', tool: definition.name, message: err?.message ?? String(err) });
    }
  }

  try {
    const systemPrompt = typeof ctx.get === 'function' ? ctx.get('systemPrompt') : ctx.systemPrompt;
    const usageText = resolveUsagePrompt(config);
    if (systemPrompt && typeof systemPrompt.section === 'function' && usageText.trim()) {
      const dispose = systemPrompt.section({
        name: 'codex-advisor:usage',
        order: config.promptSectionOrder,
        text: usageText,
      });
      if (typeof dispose === 'function') disposers.push(dispose);
    }
  } catch (err) {
    log('warn', { event: 'prompt-section-failed', message: err?.message ?? String(err) });
  }

  const dispose = async () => {
    if (activeManagers.get(ctx) === manager) activeManagers.delete(ctx);
    for (const disposer of disposers.reverse()) {
      try { await disposer?.(); } catch { /* ignore */ }
    }
    await manager.dispose();
  };
  if (typeof ctx.on === 'function') {
    ctx.on('dispose', dispose);
  } else if (typeof process.once === 'function') {
    process.once('exit', () => { dispose().catch(() => {}); });
  }
  let registeredTools = null;
  try {
    if (typeof tools.getAll === 'function') {
      const entries = tools.getAll();
      if (Array.isArray(entries)) {
        registeredTools = entries
          .map((entry) => entry?.name)
          .filter((name) => typeof name === 'string' && TOOL_NAMES.includes(name));
      }
    }
  } catch { /* registry shape differs across DSH releases */ }
  log('info', {
    event: 'activated',
    stateDir,
    sandbox: config.sandbox,
    tools: [...TOOL_NAMES],
    registered: [...toolHealth.registered],
    failed: [...toolHealth.failed],
    registryReports: registeredTools,
  });
}

const JSON_HEADERS = Object.freeze({
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
});


function queueWebRoutes(ctx, manager, updateService, disposers, log, attempt = 0, toolHealth = null) {
  const webServer = safeGet(ctx, 'webServer');
  if (webServer && typeof webServer.register === 'function') {
    registerWebRoutes(ctx, manager, updateService, disposers, log, toolHealth);
    return;
  }
  if (attempt >= 40) {
    log('warn', { event: 'web-routes-unavailable' });
    return;
  }
  const timer = setTimeout(() => queueWebRoutes(ctx, manager, updateService, disposers, log, attempt + 1, toolHealth), 250);
  timer.unref?.();
  disposers.push(() => clearTimeout(timer));
}

function clearStaleRoutes(webServer, log) {
  const prefix = '/plugins/dsh-codex-advisor/';
  const removed = [];
  try {
    const exact = webServer?.exact;
    if (exact instanceof Map) {
      for (const [key] of [...exact.entries()]) {
        if (String(key).includes(prefix)) {
          removed.push(String(key));
          exact.delete(key);
        }
      }
    } else if (exact && typeof exact === 'object') {
      for (const key of Object.keys(exact)) {
        if (key.includes(prefix)) {
          removed.push(key);
          delete exact[key];
        }
      }
    }
  } catch (err) {
    log('warn', { event: 'stale-route-cleanup-failed', message: err?.message ?? String(err) });
    return;
  }
  if (removed.length > 0) log('warn', { event: 'stale-routes-cleared', count: removed.length, paths: removed });
}

function registerWebRoutes(ctx, manager, updateService, disposers, log, toolHealth = null) {
  let webServer;
  try {
    webServer = typeof ctx.get === 'function' ? ctx.get('webServer') : ctx.webServer;
  } catch {
    webServer = null;
  }
  if (!webServer || typeof webServer.register !== 'function') {
    log('debug', { event: 'web-routes-unavailable' });
    return;
  }
  log('info', { event: 'web-routes-registered', version: PLUGIN_VERSION });
  const register = (path, handler) => {
    try {
      const dispose = webServer.register({ kind: 'exact', path, handler });
      if (typeof dispose === 'function') disposers.push(dispose);
    } catch (err) {
      log('warn', { event: 'web-route-register-failed', path, message: err?.message ?? String(err) });
    }
  };
  register('/plugins/dsh-codex-advisor/ping', (request, response) => {
    writeJson(response, 200, {
      ok: true,
      version: PLUGIN_VERSION,
      tools: toolHealth ? [...toolHealth.registered] : [...TOOL_NAMES],
      failed_tools: toolHealth ? [...toolHealth.failed] : [],
    });
  });
  register('/plugins/dsh-codex-advisor/update', async (request, response) => {
    if (!acceptReadRequest(ctx, request, response)) return;
    try {
      const query = queryOf(request);
      const force = query.searchParams.get('refresh') === '1' || query.searchParams.get('force') === '1';
      writeJson(response, 200, await updateService.check(force));
    } catch (err) {
      writeJson(response, 500, { ok: false, code: 'UPDATE_CHECK_FAILED', message: err?.message ?? String(err) });
    }
  });
  register('/plugins/dsh-codex-advisor/update/apply', async (request, response) => {
    if (!acceptApplyRequest(ctx, request, response)) return;
    try {
      const body = await readJsonBody(request);
      const result = await updateService.apply({ spec: body?.spec });
      writeJson(response, result.ok ? 200 : 409, result);
    } catch (err) {
      writeJson(response, 500, { ok: false, code: 'UPDATE_APPLY_FAILED', message: err?.message ?? String(err) });
    }
  });
  register('/plugins/dsh-codex-advisor/install-panel-dock', async (request, response) => {
    if (!acceptApplyRequest(ctx, request, response)) return;
    try {
      const pluginManager = safeGet(ctx, 'pluginManager');
      if (!pluginManager || typeof pluginManager.installBundle !== 'function') {
        writeJson(response, 409, {
          ok: false,
          code: 'PANEL_DOCK_INSTALL_UNAVAILABLE',
          message: 'No plugin manager is available in this profile; install dsh-panel-dock manually.',
          spec: PANEL_DOCK_SPEC,
        });
        return;
      }
      // Never downgrade: an older pin must not replace a newer installed copy.
      const installedVersion = readInstalledVersion(dirname(dirname(fileURLToPath(import.meta.url))));
      if (!needsInstall(installedVersion)) {
        log('info', { event: 'panel-dock-up-to-date', installedVersion, target: PANEL_DOCK_VERSION });
        writeJson(response, 200, {
          ok: true,
          spec: PANEL_DOCK_SPEC,
          installedVersion,
          targetVersion: PANEL_DOCK_VERSION,
          application: 'up-to-date',
          reload: false,
        });
        return;
      }
      const install = await pluginManager.installBundle(PANEL_DOCK_SPEC, { enabled: true, saveExact: true });
      const applied = install?.ok !== false && install?.application !== 'failed';
      log(applied ? 'info' : 'warn', {
        event: 'panel-dock-install',
        spec: PANEL_DOCK_SPEC,
        application: install?.application,
        error: install?.error?.message ?? install?.message,
      });
      writeJson(response, applied ? 200 : 502, {
        ok: applied,
        spec: PANEL_DOCK_SPEC,
        installedVersion,
        targetVersion: PANEL_DOCK_VERSION,
        application: install?.application ?? (applied ? 'applied' : 'failed'),
        message: install?.error?.message ?? install?.message ?? install?.error?.code,
        reload: applied,
      });
    } catch (err) {
      writeJson(response, 500, {
        ok: false,
        code: 'PANEL_DOCK_INSTALL_FAILED',
        message: err?.message ?? String(err),
        spec: PANEL_DOCK_SPEC,
      });
    }
  });
  register('/plugins/dsh-codex-advisor/cancel', async (request, response) => {
    if (!acceptApplyRequest(ctx, request, response)) return;
    try {
      const body = await readJsonBody(request);
      const key = typeof body?.session_id === 'string' && body.session_id ? body.session_id : null;
      if (!key) {
        writeJson(response, 400, { ok: false, code: 'CODEX_BAD_ARGS', message: 'session_id is required' });
        return;
      }
      writeJson(response, 200, { ok: true, ...(await manager.cancelForSession(key, {})) });
    } catch (err) {
      writeJson(response, 500, { ok: false, code: err?.code ?? 'CODEX_INTERNAL', message: err?.message ?? String(err) });
    }
  });
  register('/plugins/dsh-codex-advisor/approval', async (request, response) => {
    if (!acceptApplyRequest(ctx, request, response)) return;
    try {
      const body = await readJsonBody(request);
      const id = typeof body?.id === 'string' ? body.id : '';
      if (!id) {
        writeJson(response, 400, { ok: false, code: 'CODEX_BAD_ARGS', message: 'id is required' });
        return;
      }
      const result = manager.resolveApproval(id, body?.decision === 'reject' ? 'reject' : 'approve');
      log('info', { event: 'approval-decision', id, decision: body?.decision === 'reject' ? 'reject' : 'approve', ok: result.ok });
      writeJson(response, result.ok ? 200 : 409, result);
    } catch (err) {
      writeJson(response, 500, { ok: false, code: err?.code ?? 'CODEX_INTERNAL', message: err?.message ?? String(err) });
    }
  });
  register('/plugins/dsh-codex-advisor/prefs', async (request, response) => {
    if (!acceptApplyRequest(ctx, request, response)) return;
    try {
      const body = await readJsonBody(request);
      const key = typeof body?.session_id === 'string' && body.session_id ? body.session_id : null;
      if (!key) {
        writeJson(response, 400, { ok: false, code: 'CODEX_BAD_ARGS', message: 'session_id is required' });
        return;
      }
      const prefs = manager.setPrefs(key, {
        model: typeof body?.model === 'string' ? body.model : undefined,
        effort: typeof body?.effort === 'string' ? body.effort : undefined,
      });
      writeJson(response, 200, { ok: true, prefs });
    } catch (err) {
      writeJson(response, 500, { ok: false, code: err?.code ?? 'CODEX_INTERNAL', message: err?.message ?? String(err) });
    }
  });
  register('/plugins/dsh-codex-advisor/auto', async (request, response) => {
    if (!acceptApplyRequest(ctx, request, response)) return;
    try {
      const body = await readJsonBody(request);
      const key = typeof body?.session_id === 'string' && body.session_id ? body.session_id : null;
      if (!key) {
        writeJson(response, 400, { ok: false, code: 'CODEX_BAD_ARGS', message: 'session_id is required' });
        return;
      }
      if (typeof body?.enabled !== 'boolean') {
        writeJson(response, 400, { ok: false, code: 'CODEX_BAD_ARGS', message: 'enabled must be a boolean' });
        return;
      }
      const autoMode = manager.setAutoMode(key, body.enabled);
      log('info', { event: 'auto-mode-request', sessionKey: key, enabled: body.enabled, state: autoMode.state });
      writeJson(response, 200, { ok: true, auto_mode: autoMode });
    } catch (err) {
      writeJson(response, 500, { ok: false, code: err?.code ?? 'CODEX_INTERNAL', message: err?.message ?? String(err) });
    }
  });
  // Opportunistic refresh: only queries when a Codex client is already up, so a
  // card poll never spawns one.
  register('/plugins/dsh-codex-advisor/snapshot', async (request, response) => {
    if (!acceptReadRequest(ctx, request, response)) return;
    try {
      await manager.refreshQuota({ allowSpawn: false });
      writeJson(response, 200, manager.snapshot({}, routeExec(request)));
    } catch (err) {
      writeJson(response, 500, { ok: false, code: 'CODEX_INTERNAL', message: err?.message ?? String(err) });
    }
  });
  register('/plugins/dsh-codex-advisor/history', async (request, response) => {
    if (!acceptReadRequest(ctx, request, response)) return;
    const query = queryOf(request);
    const threadId = query.searchParams.get('thread_id') || undefined;
    const thread = query.searchParams.get('thread') || undefined;
    const limit = Number(query.searchParams.get('limit') ?? 5);
    try {
      const value = await manager.history({ thread_id: threadId, thread, limit }, routeExec(request));
      writeJson(response, 200, value);
    } catch (err) {
      if (err?.code === 'CODEX_NO_THREAD') {
        writeJson(response, 200, {
          source: manager.sourceInfo(),
          status: 'empty',
          thread_id: null,
          active_thread_id: null,
          threads: manager.snapshot({}, routeExec(request)).threads ?? [],
          model: null,
          effort: null,
          total_turns: 0,
          returned: 0,
          turns: [],
        });
        return;
      }
      writeJson(response, 500, { ok: false, code: err?.code ?? 'CODEX_INTERNAL', message: err?.message ?? String(err) });
    }
  });
}

function acceptReadRequest(ctx, request, response) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    writeJson(response, 405, { error: 'method-not-allowed' }, { allow: 'GET, HEAD' });
    return false;
  }
  const rejection = connectionRejection(ctx, request);
  if (rejection !== null) {
    writeJson(response, rejection, { error: 'unauthorized' });
    return false;
  }
  if (request.method === 'HEAD') {
    response.writeHead(200, JSON_HEADERS);
    response.end();
    return false;
  }
  return true;
}

function acceptApplyRequest(ctx, request, response) {
  if (request.method !== 'POST') {
    writeJson(response, 405, { error: 'method-not-allowed' }, { allow: 'POST' });
    return false;
  }
  const rejection = connectionRejection(ctx, request);
  if (rejection !== null) {
    writeJson(response, rejection, { error: 'unauthorized' });
    return false;
  }
  return true;
}

/**
 * Every route requires the DSH connection layer to admit the request. A
 * deployment-shape check (desktop process, loopback listener) is not an
 * authorization credential. If the host has no admission service, deny.
 */
export function connectionRejection(ctx, request) {
  let connection = null;
  try { connection = ctx.get('connection') ?? ctx.connection ?? null; } catch { connection = null; }
  if (!connection) return 503;
  if (typeof connection.admit === 'function') {
    try {
      const admission = connection.admit({
        headers: request.headers ?? {},
        method: request.method,
        url: request.url,
        socket: request.socket,
      });
      if (admission?.peer?.principal?.kind === 'owner') return null;
      return admission?.rejection ?? 401;
    } catch { return 401; }
  }
  if (typeof connection.requestRejection === 'function') {
    try {
      const rejection = connection.requestRejection(request);
      return rejection === undefined || rejection === null ? null : rejection;
    } catch { return 401; }
  }
  return 503;
}

function readJsonBody(request, maxBytes = 64 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    request.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error('body too large'));
        request.destroy?.();
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => {
      if (size === 0) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (err) {
        reject(err);
      }
    });
    request.on('error', reject);
  });
}

function routeExec(request) {
  return { agent: { id: queryOf(request).searchParams.get('session_id') || 'route' } };
}

function safeGet(ctx, key) {
  try {
    return typeof ctx.get === 'function' ? ctx.get(key) : ctx[key];
  } catch {
    return null;
  }
}

function queryOf(request) {
  try {
    return new URL(request.url || '/', 'http://localhost');
  } catch {
    return new URL('http://localhost/');
  }
}

function writeJson(response, status, body, extraHeaders = {}) {
  response.writeHead(status, { ...JSON_HEADERS, ...extraHeaders });
  response.end(JSON.stringify(body));
}

function makeLogger(ctx) {
  const fallback = {
    debug: () => {},
    info: () => {},
    warn: (data) => { try { console.warn('[codex-advisor]', data); } catch { /* ignore */ } },
    error: (data) => { try { console.error('[codex-advisor]', data); } catch { /* ignore */ } },
  };
  try {
    const factory = ctx?.logger;
    const logger = typeof factory === 'function' ? factory('codex-advisor') : factory;
    if (!logger) return fallback;
    return {
      debug: (...args) => logger.debug?.(...args),
      info: (...args) => logger.info?.(...args),
      warn: (...args) => logger.warn?.(...args),
      error: (...args) => logger.error?.(...args),
    };
  } catch {
    return fallback;
  }
}

export default { name, inject, apply };
