/**
 * New-window handoff contract v1.0.0.
 *
 * This is an intentionally small, deterministic content gate. It can prove
 * that a bundle has the agreed shape, is new for this failure, its claims
 * point at existing files, and its bytes are the ones the manifest names.
 * It cannot prove that prose is truthful or that a project decision was
 * properly authorized; those remain human / independent-review matters.
 */
import { createHash } from 'node:crypto';
import { closeSync, constants as fsConstants, fstatSync, lstatSync, openSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';

export const HANDOFF_SCHEMA = 'dsh.codex.quota-handoff';
export const HANDOFF_VERSION = '1.0.0';
export const HANDOFF_MANIFEST = 'MANIFEST.json';
export const HANDOFF_LIMITS = Object.freeze({
  'PROGRESS.md': 24576,
  'CONTINUE.md': 12288,
  [HANDOFF_MANIFEST]: 12288,
});
export const PROGRESS_HEADINGS = Object.freeze([
  '项目目标与边界',
  '权威输入',
  '当前阶段与任务状态',
  '已验证与证据',
  '变更文件',
  '测试与未验证',
  '阻塞与下一步',
]);
export const CONTINUE_HEADINGS = Object.freeze([
  '开工定位',
  '当前任务',
  '约束和授权',
  '第一步',
  '不要做',
]);

const META = new Set(['__proto__', 'constructor', 'prototype']);
const hasOwn = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function addError(errors, code, at, message, fix) {
  errors.push({ code, path: at, message, fix });
}

function isIso(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) return false;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString() === value;
}

function sameIso(a, b) {
  if (a === null || b === null) return a === b;
  return isIso(a) && isIso(b) && Date.parse(a) === Date.parse(b);
}

function samePath(a, b) {
  if (process.platform === 'win32') return resolve(a).toLowerCase() === resolve(b).toLowerCase();
  return resolve(a) === resolve(b);
}

function inside(parent, child) {
  const rel = relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function hasPlaceholderToken(text) {
  return /@@[^@\r\n]{1,80}@@/.test(text)
    || /(?:^|\n)[ \t]*@@[^\r\n]+@@[ \t]*(?:\n|$)/.test(text);
}

function isPlaceholder(value) {
  if (typeof value !== 'string') return false;
  const bare = value.trim().replace(/^[\s"'`.,;:()[\]{}，。；：]+|[\s"'`.,;:()[\]{}，。；：]+$/g, '');
  return /^(?:TODO|TBD|FIXME|N\/A|UNKNOWN|待补|待填写|占位|略|同上|见旧对话)$/i.test(bare);
}

function scanStrings(value, visit, path = '$') {
  if (typeof value === 'string') { visit(value, path); return; }
  if (Array.isArray(value)) { value.forEach((v, i) => scanStrings(v, visit, `${path}/${i}`)); return; }
  if (isObject(value)) for (const [key, v] of Object.entries(value)) scanStrings(v, visit, `${path}/${key}`);
}

function isSafeRelative(value) {
  if (typeof value !== 'string' || !value || value.includes('\0')) return false;
  if (value.includes('\\') || value.startsWith('/') || /^[A-Za-z]:/.test(value)) return false;
  if (value.split('/').some((part) => part === '' || part === '.' || part === '..')) return false;
  return true;
}

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function readRegular(root, path, limit, label, errors) {
  let stat;
  try { stat = lstatSync(path); } catch { addError(errors, 'E_FILE_MISSING', label, 'file is missing', `write ${label}`); return null; }
  if (!stat.isFile() || stat.isSymbolicLink()) { addError(errors, 'E_FILE_TYPE', label, 'must be a regular non-symlink file', 'replace it with a real file inside the workspace'); return null; }
  if (stat.size <= 0) { addError(errors, 'E_EMPTY', label, 'file is empty', 'write the complete required content'); return null; }
  if (stat.size > limit) { addError(errors, 'E_TOO_LARGE', label, `file is ${stat.size} bytes; limit is ${limit}`, 'shorten the file'); return null; }
  const real = realpathSync.native(path);
  if (!inside(root, real)) { addError(errors, 'E_PATH_UNSAFE', label, 'file resolves outside the workspace', 'use a file inside the workspace'); return null; }
  let fd = null;
  try {
    fd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.size <= 0 || opened.size > limit || opened.size !== stat.size
      || opened.mtimeMs !== stat.mtimeMs) {
      addError(errors, 'E_IO_UNSTABLE', label, 'file changed between stat and open', 'write again and revalidate');
      return null;
    }
    const buffer = readFileSync(fd);
    const after = fstatSync(fd);
    if (buffer.length !== opened.size || after.size !== opened.size || after.mtimeMs !== opened.mtimeMs) {
      addError(errors, 'E_IO_UNSTABLE', label, 'file changed while being read', 'write again and revalidate');
      return null;
    }
    return { buffer, stat: opened };
  } catch (error) {
    addError(errors, 'E_READ', label, error?.message ?? 'read failed', 'retry the write');
    return null;
  } finally {
    if (fd !== null) try { closeSync(fd); } catch { /* ignore */ }
  }
}

const MAX_AUTHORITATIVE_INPUT_BYTES = 2 * 1024 * 1024;

/**
 * Read one workspace-relative reference without following a symlink in any
 * component. Returns the actual bytes so callers can hash exactly what they
 * just read rather than re-opening the path.
 */
function readWorkspaceReference(root, ref, { maxBytes = MAX_AUTHORITATIVE_INPUT_BYTES } = {}) {
  if (!isSafeRelative(ref)) return { error: 'E_FIELD' };
  let current = root;
  for (const part of ref.split('/')) {
    current = join(current, part);
    let stat;
    try { stat = lstatSync(current); } catch { return { error: 'E_INPUT_MISSING' }; }
    if (stat.isSymbolicLink()) return { error: 'E_REF_PATH_UNSAFE' };
  }
  let real;
  try { real = realpathSync.native(current); } catch { return { error: 'E_INPUT_MISSING' }; }
  if (!inside(root, real)) return { error: 'E_REF_PATH_UNSAFE' };
  let stat;
  try { stat = statSync(real); } catch { return { error: 'E_INPUT_MISSING' }; }
  if (!stat.isFile()) return { error: 'E_INPUT_MISSING' };
  if (stat.size > maxBytes) return { error: 'E_BASIS_UNAVAILABLE' };
  const got = readRegular(root, real, maxBytes, ref, []);
  if (!got) return { error: 'E_INPUT_MISSING' };
  return { buffer: got.buffer, sha256: sha256(got.buffer) };
}

function decodeText(buffer, label, errors) {
  if (buffer.length >= 3 && buffer[0] === 0xEF && buffer[1] === 0xBB && buffer[2] === 0xBF) {
    addError(errors, 'E_ENCODING', label, 'UTF-8 BOM is not allowed', 'save as UTF-8 without BOM');
  }
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(buffer); }
  catch { addError(errors, 'E_ENCODING', label, 'not valid UTF-8', 'save as UTF-8 without BOM'); return null; }
  if (text.includes('\r')) addError(errors, 'E_ENCODING', label, 'CR line endings are not allowed; use LF', 'convert line endings to LF');
  if (text.includes('\uFFFD')) addError(errors, 'E_ENCODING', label, 'replacement character U+FFFD is not allowed', 'fix the file encoding');
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/.test(text)) {
    addError(errors, 'E_ENCODING', label, 'control or bidirectional-override characters are not allowed', 'remove these characters');
  }
  if (!text.endsWith('\n') || text.endsWith('\n\n')) addError(errors, 'E_ENCODING', label, 'must end with exactly one LF', 'remove extra trailing blank lines');
  return text;
}

function requireString(errors, value, at, { min = 1, max = 2000 } = {}) {
  if (typeof value !== 'string' || value.trim().length < min || value.length > max) {
    addError(errors, 'E_FIELD', at, `must be a string of ${min}..${max} characters`, 'fill the required field');
    return null;
  }
  if (isPlaceholder(value)) addError(errors, 'E_PLACEHOLDER', at, 'placeholder value is not allowed', 'replace it with a real value');
  return value;
}

function requireStringArray(errors, value, at, { minItems = 0, minChars = 1 } = {}) {
  if (!Array.isArray(value)) { addError(errors, 'E_FIELD', at, 'must be an array', 'use an array'); return null; }
  if (value.length < minItems) addError(errors, 'E_FIELD', at, `needs at least ${minItems} item(s)`, 'add the required entries');
  value.forEach((item, index) => requireString(errors, item, `${at}/${index}`, { min: minChars }));
  return value;
}

export function readManifest(workspace, { handoffDir = '.codex-handoff' } = {}) {
  const root = realpathSync.native(resolve(workspace));
  const dir = join(root, ...handoffDir.split('/'));
  if (!inside(root, dir)) throw new Error('handoffDir escapes workspace');
  const path = join(dir, HANDOFF_MANIFEST);
  return JSON.parse(readFileSync(path, 'utf8'));
}

/**
 * Deterministic validator. `expected` is supplied by the plugin/auto state,
 * not by the handoff prose: {incidentId, failedAt, resetAt}. Manual callers
 * may omit it; validation then still checks all structural/evidence facts and
 * that files are newer than the manifest's failed_at, but cannot compare to a
 * trusted incident record. Callers MUST treat missing expected data as
 * "unchecked", not as a green automatic gate.
 */
export function validateHandoffBundle(workspace, {
  handoffDir = '.codex-handoff', expected = null, now = Date.now(), includeText = false,
} = {}) {
  const errors = [];
  const add = (code, at, message, fix) => addError(errors, code, at, message, fix);
  const finish = (extra = {}) => ({
    ok: errors.length === 0,
    primary_code: errors.length ? errors[0].code : null,
    checked_at: new Date(now).toISOString(),
    errors,
    expected_enforced: Boolean(expected),
    ...extra,
  });

  let root;
  try { root = realpathSync.native(resolve(workspace)); if (!statSync(root).isDirectory()) throw new Error('not a directory'); }
  catch { add('E_WORKSPACE', 'workspace', 'workspace does not resolve to an existing directory', 'use the real DSH workspace'); return finish(); }
  const dir = join(root, ...handoffDir.split('/'));
  if (!inside(root, dir)) { add('E_PATH_UNSAFE', handoffDir, 'handoffDir escapes workspace', 'fix handoffDir'); return finish(); }
  try {
    const d = lstatSync(dir);
    if (!d.isDirectory() || d.isSymbolicLink()) add('E_PATH_UNSAFE', handoffDir, 'handoff directory must be a real directory', 'replace the link/junction with a directory');
    if (!inside(root, realpathSync.native(dir))) add('E_PATH_UNSAFE', handoffDir, 'handoff directory resolves outside workspace', 'use a workspace-local directory');
  } catch { add('E_FILE_MISSING', handoffDir, 'handoff directory is missing', 'write the three contract files'); return finish(); }

  const files = {};
  for (const name of ['PROGRESS.md', 'CONTINUE.md', HANDOFF_MANIFEST]) {
    const got = readRegular(root, join(dir, name), HANDOFF_LIMITS[name], name, errors);
    if (!got) continue;
    files[name] = got;
    if (name !== HANDOFF_MANIFEST) {
      const text = decodeText(got.buffer, name, errors);
      if (text !== null) files[name].text = text;
    }
  }
  if (!files[HANDOFF_MANIFEST]) return finish();

  const manifestText = decodeText(files[HANDOFF_MANIFEST].buffer, HANDOFF_MANIFEST, errors);
  if (manifestText === null) return finish();
  let manifest;
  try { manifest = JSON.parse(manifestText); }
  catch { add('E_JSON', HANDOFF_MANIFEST, 'not valid JSON', 'write a strict JSON object'); return finish(); }
  if (!isObject(manifest)) { add('E_SCHEMA', HANDOFF_MANIFEST, 'manifest root must be an object', 'follow the contract template'); return finish(); }

  const asAt = (p) => `${HANDOFF_MANIFEST}#/${p}`;
  if (manifest.schema !== HANDOFF_SCHEMA) add('E_SCHEMA', asAt('schema'), `schema must be ${HANDOFF_SCHEMA}`, 'use the contract schema');
  if (manifest.version !== HANDOFF_VERSION) add('E_SCHEMA', asAt('version'), `version must be ${HANDOFF_VERSION}`, 'use the contract version');
  if (manifest.workspace !== root && !samePath(String(manifest.workspace ?? ''), root)) {
    add('E_PROJECT', asAt('workspace'), 'manifest workspace does not equal the real workspace', 'copy the workspace value from the template');
  }

  const incident = isObject(manifest.incident) ? manifest.incident : {};
  requireString(errors, incident.id, asAt('incident/id'), { min: 8, max: 128 });
  if (!isIso(incident.failed_at)) add('E_TIME', asAt('incident/failed_at'), 'failed_at must be ISO time', 'copy failed_at from the quota event/template');
  if (incident.reset_at !== null && !isIso(incident.reset_at)) add('E_TIME', asAt('incident/reset_at'), 'reset_at must be ISO time or null', 'copy reset_at from the quota event/template');
  if (!isIso(manifest.generated_at)) add('E_TIME', asAt('generated_at'), 'generated_at must be ISO time', 'set the real UTC generation time');
  const failedMs = isIso(incident.failed_at) ? Date.parse(incident.failed_at) : NaN;
  const generatedMs = isIso(manifest.generated_at) ? Date.parse(manifest.generated_at) : NaN;
  const resetMs = isIso(incident.reset_at) ? Date.parse(incident.reset_at) : null;
  if (Number.isFinite(failedMs)) {
    if (Number.isFinite(generatedMs) && (generatedMs < failedMs || generatedMs > now + 2000)) add('E_TIME', asAt('generated_at'), 'generated_at must be after failed_at and not in the future', 'use the actual current UTC time');
    if (resetMs !== null && resetMs < failedMs) add('E_TIME', asAt('incident/reset_at'), 'reset_at cannot precede failed_at', 'copy the reported reset time');
    for (const name of ['PROGRESS.md', 'CONTINUE.md', HANDOFF_MANIFEST]) {
      const f = files[name];
      if (f && Number.isFinite(f.stat.mtimeMs) && f.stat.mtimeMs <= failedMs) {
        add('E_MTIME', name, 'mtime is not newer than this incident failed_at', 'rewrite the files after this failure; old handoffs are not valid');
      }
    }
  }

  // Structured project state. The validator rejects shape-only stubs; the
  // prose and reference checks below stop an incident from being a test log.
  const project = isObject(manifest.project) ? manifest.project : {};
  requireString(errors, project.name, asAt('project/name'), { min: 2, max: 200 });
  requireString(errors, project.goal, asAt('project/goal'), { min: 20, max: 4000 });
  requireStringArray(errors, project.constraints, asAt('project/constraints'), { minItems: 1 });
  const inputs = Array.isArray(project.authoritative_inputs) ? project.authoritative_inputs : null;
  if (!inputs || inputs.length < 1) add('E_FIELD', asAt('project/authoritative_inputs'), 'at least one authoritative input is required', 'list the current authoritative files');
  if (inputs) inputs.forEach((input, index) => {
    const at = asAt(`project/authoritative_inputs/${index}`);
    if (!isObject(input)) { add('E_FIELD', at, 'must be an object', 'fill the input reference'); return; }
    const ref = requireString(errors, input.path, `${at}/path`, { max: 512 });
    requireString(errors, input.role, `${at}/role`);
    if (ref && isSafeRelative(ref)) {
      const got = readWorkspaceReference(root, ref);
      if (got.error) add(got.error, `${at}/path`, `authoritative input is not a safe bounded regular file: ${ref}`, 'use a current regular workspace-relative file with no symlink in its path');
      else if (input.sha256 !== got.sha256) add('E_INPUT_HASH', `${at}/sha256`, 'authoritative input hash is missing or not current', 'recompute SHA-256 of the current file');
    } else add('E_FIELD', `${at}/path`, 'must be a safe workspace-relative path', 'use forward slashes, no absolute/.. path');
  });

  const phase = isObject(manifest.phase) ? manifest.phase : {};
  requireString(errors, phase.id, asAt('phase/id'), { max: 80 });
  requireString(errors, phase.summary, asAt('phase/summary'), { min: 20, max: 2000 });
  const tasks = isObject(manifest.tasks) ? manifest.tasks : {};
  const taskSource = requireString(errors, tasks.source, asAt('tasks/source'), { max: 512 });
  if (taskSource && isSafeRelative(taskSource)) {
    const got = readWorkspaceReference(root, taskSource);
    if (got.error) add(got.error, asAt('tasks/source'), `task ledger is not a safe bounded regular file: ${taskSource}`, 'point at the current task ledger');
  } else if (taskSource) add('E_FIELD', asAt('tasks/source'), 'must be a safe workspace-relative path', 'use forward slashes with no absolute or .. path');
  if (!isIso(tasks.as_of)) add('E_TIME', asAt('tasks/as_of'), 'tasks.as_of must be ISO time', 'copy the ledger timestamp');
  if (!Number.isInteger(tasks.total) || tasks.total < 1) add('E_FIELD', asAt('tasks/total'), 'tasks.total must be a positive integer', 'record the real task count');
  const taskBuckets = ['accepted', 'in_progress', 'rework', 'blocked', 'not_started'];
  let taskCount = 0;
  const seenTaskIds = new Set();
  for (const bucket of taskBuckets) {
    const arr = requireStringArray(errors, tasks[bucket], asAt(`tasks/${bucket}`), { minItems: 0, minChars: 1 });
    if (arr) {
      taskCount += arr.length;
      for (const task of arr) {
        if (typeof task !== 'string') continue;
        if (seenTaskIds.has(task)) add('E_CROSS_FILE', asAt(`tasks/${bucket}`), `duplicate task in status buckets: ${task}`, 'list each task in exactly one status bucket');
        seenTaskIds.add(task);
      }
    }
  }
  if (Number.isInteger(tasks.total) && tasks.total !== taskCount) add('E_CROSS_FILE', asAt('tasks'), 'status buckets do not add up to tasks.total', 'count every task in exactly one status bucket');
  requireStringArray(errors, manifest.changes, asAt('changes'), { minItems: 0, minChars: 1 });
  requireStringArray(errors, manifest.tests, asAt('tests'), { minItems: 0, minChars: 1 });
  for (const key of ['verified', 'unverified']) {
    if (!Array.isArray(manifest[key])) { add('E_FIELD', asAt(key), 'must be an array', 'use [] or entries'); continue; }
    manifest[key].forEach((item, index) => {
      const at = asAt(`${key}/${index}`);
      if (!isObject(item)) { add('E_FIELD', at, 'must be an object', 'use {claim,evidence} or {item,reason}'); return; }
      if (key === 'verified') { requireString(errors, item.claim, `${at}/claim`, { min: 5 }); requireString(errors, item.evidence, `${at}/evidence`, { min: 5 }); }
      else { requireString(errors, item.item, `${at}/item`, { min: 2 }); requireString(errors, item.reason, `${at}/reason`, { min: 2 }); }
    });
  }
  requireStringArray(errors, manifest.blockers, asAt('blockers'), { minItems: 0, minChars: 2 });
  const next = isObject(manifest.next_step) ? manifest.next_step : {};
  requireString(errors, next.id, asAt('next_step/id'), { max: 80 });
  requireString(errors, next.text, asAt('next_step/text'), { min: 20, max: 4000 });

  scanStrings(manifest, (text, at) => {
    const where = at.replace(/^\$/, `${HANDOFF_MANIFEST}#`);
    if (hasPlaceholderToken(text)) add('E_PLACEHOLDER', where, 'template placeholder remains', 'replace the placeholder with a real value');
    if (isPlaceholder(text)) add('E_PLACEHOLDER', where, 'placeholder value is not allowed', 'replace it with a real value');
  });

  for (const name of ['PROGRESS.md', 'CONTINUE.md']) {
    const f = files[name];
    if (f?.text) {
      for (const needle of ['@@', 'TBD', 'TODO']) if (f.text.includes(needle)) {
        // Tokens inside ordinary prose are not errors unless they are the
        // complete value (see scanStrings); only template markers matter.
      }
      if (hasPlaceholderToken(f.text)) add('E_PLACEHOLDER', name, 'template placeholder remains', 'replace every template placeholder');
    }
  }

  for (const [role, name, headings] of [
    ['progress', 'PROGRESS.md', PROGRESS_HEADINGS],
    ['continue', 'CONTINUE.md', CONTINUE_HEADINGS],
  ]) {
    const f = files[name];
    const entry = isObject(manifest.files) ? manifest.files[role] : undefined;
    if (!isObject(entry)) { add('E_FIELD', asAt(`files/${role}`), 'file entry missing', 'fill files in the manifest'); continue; }
    if (entry.path !== name) add('E_CROSS_FILE', asAt(`files/${role}/path`), `path must be ${name}`, 'use the fixed file name');
    if (entry.bytes !== f?.buffer?.length) add('E_HASH', asAt(`files/${role}/bytes`), 'byte count does not match actual file', 'recompute the manifest after writing the body');
    if (entry.sha256 !== (f?.buffer ? sha256(f.buffer) : undefined)) add('E_HASH', asAt(`files/${role}/sha256`), 'sha256 does not match actual file', 'recompute SHA-256 after the final edit');
  }
  if (files['PROGRESS.md']?.text && files['CONTINUE.md']?.text) {
    for (const [name, headings] of [['PROGRESS.md', PROGRESS_HEADINGS], ['CONTINUE.md', CONTINUE_HEADINGS]]) {
      const lines = files[name].text.split('\n');
      let previous = -1;
      for (const heading of headings) {
        const idx = lines.findIndex((line, i) => i > previous && line === `## ${heading}`);
        if (idx < 0) { add('E_HEADINGS', name, `missing or out-of-order required heading: ## ${heading}`, 'use the exact template headings in order'); continue; }
        previous = idx;
        const nextIndex = lines.findIndex((line, i) => i > idx && /^## /.test(line));
        const body = (nextIndex < 0 ? lines.slice(idx + 1) : lines.slice(idx + 1, nextIndex)).join('\n').trim();
        if (!body) add('E_EMPTY', name, `section is empty: ## ${heading}`, 'fill this section from the current project state');
      }
    }
    const continueText = files['CONTINUE.md'].text;
    const progressText = files['PROGRESS.md'].text;
    if (!continueText.includes(root) && !continueText.replaceAll('\\\\', '\\').includes(root)) add('E_CROSS_FILE', 'CONTINUE.md', `must name the workspace ${root}`, 'copy the absolute workspace path into CONTINUE.md');
    if (!continueText.includes('PROGRESS.md')) add('E_CROSS_FILE', 'CONTINUE.md', 'must tell the new window to read PROGRESS.md', 'add the explicit PROGRESS.md pointer');
    if (next.text && !continueText.includes(next.text)) add('E_CROSS_FILE', 'CONTINUE.md', 'does not contain manifest.next_step.text', 'use the exact next_step text as the first step');
    if (next.text && !progressText.includes(next.text)) add('E_CROSS_FILE', 'PROGRESS.md', 'does not contain manifest.next_step.text', 'put the exact next step in 阻塞与下一步');
    if (files['PROGRESS.md'].text.length < 800) add('E_TOO_SHORT', 'PROGRESS.md', 'PROGRESS is too short to be a usable new-window handoff (minimum 800 chars)', 'write concrete project state, evidence and next step');
    if (continueText.length < 300) add('E_TOO_SHORT', 'CONTINUE.md', 'CONTINUE is too short (minimum 300 chars)', 'write a self-contained first action');
  }

  if (expected) {
    if (expected.incidentId != null && incident.id !== expected.incidentId) add('E_INCIDENT_MISMATCH', asAt('incident/id'), 'does not match the current quota incident', 'use the incident_id supplied by the quota reminder/template');
    if (expected.failedAt != null && !sameIso(incident.failed_at, expected.failedAt)) add('E_INCIDENT_MISMATCH', asAt('incident/failed_at'), 'does not match this incident failed_at', 'copy failed_at from the quota reminder/template');
    if (hasOwn(expected, 'resetAt') && !sameIso(incident.reset_at, expected.resetAt ?? null)) add('E_INCIDENT_MISMATCH', asAt('incident/reset_at'), 'does not match this incident reset_at', 'copy reset_at from the quota reminder/template');
  }

  const summary = {
    incidentId: typeof incident.id === 'string' ? incident.id : null,
    generatedAt: typeof manifest.generated_at === 'string' ? manifest.generated_at : null,
    workspace: root,
    nextStep: isObject(next) && typeof next.text === 'string' ? next.text : null,
    projectName: isObject(project) && typeof project.name === 'string' ? project.name : null,
  };
  return finish({
    summary,
    expected_enforced: Boolean(expected),
    ...(includeText && files['PROGRESS.md']?.text && files['CONTINUE.md']?.text
      ? { texts: { progress: files['PROGRESS.md'].text, continue: files['CONTINUE.md'].text } }
      : {}),
  });
}

export function buildHandoffTemplate({
  workspace = '@@填写:workspace@@', incidentId = '@@填写:incident_id@@',
  failedAt = '@@填写:failed_at@@', resetAt = '@@填写:reset_at_or_null@@',
  generatedAt = '@@填写:generated_at@@',
} = {}) {
  const esc = (s) => String(s).replaceAll('"', '\\"');
  const manifest = {
    schema: HANDOFF_SCHEMA, version: HANDOFF_VERSION,
    incident: { id: incidentId, failed_at: failedAt, reset_at: resetAt },
    workspace, generated_at: generatedAt,
    project: {
      name: '@@填写:项目名称@@', goal: '@@填写:项目目标（>=20字）@@',
      constraints: ['@@填写:硬约束/禁止事项@@'],
      authoritative_inputs: [{ path: '@@填写:权威文件的workspace相对路径@@', role: '@@填写:该文件作用@@', sha256: '@@填写:该文件SHA-256@@' }],
    },
    phase: { id: '@@填写:phase-id@@', summary: '@@填写:当前阶段、已完成到哪、为什么未收口@@' },
    tasks: {
      source: '@@填写:任务台账相对路径@@', as_of: '@@填写:ISO时间@@', total: '@@填写:数字@@',
      accepted: ['@@填写:已验收任务ID@@'], in_progress: ['@@填写:进行中任务ID@@'],
      rework: ['@@填写:需返工任务ID@@'], blocked: ['@@填写:阻塞任务ID@@'], not_started: ['@@填写:未开始任务ID@@'],
    },
    changes: ['@@填写:相对基线的变更或“无”@@'],
    tests: ['@@填写:最新测试命令/结果或“尚未运行”@@'],
    verified: [{ claim: '@@填写:已证实结论@@', evidence: '@@填写:证据文件/命令/输出或收据@@' }],
    unverified: [{ item: '@@填写:未验证项@@', reason: '@@填写:为什么未验证@@' }],
    blockers: ['@@填写:阻塞/待用户决定；无则[]@@'],
    next_step: { id: '@@填写:step-id@@', text: '@@填写:可执行且能验证的下一步（>=20字）@@' },
    files: {
      progress: { path: 'PROGRESS.md', bytes: '@@填写:PROGRESS字节数@@', sha256: '@@填写:PROGRESS的SHA-256@@' },
      continue: { path: 'CONTINUE.md', bytes: '@@填写:CONTINUE字节数@@', sha256: '@@填写:CONTINUE的SHA-256@@' },
    },
  };
  const progress = [
    '# PROGRESS — 新窗口项目交接',
    '',
    '## 项目目标与边界',
    '- 项目目标：@@填写:项目目标@@',
    '- 非目标与边界：@@填写:不做什么、不授权什么@@',
    '- 硬约束：@@填写:约束@@',
    '',
    '## 权威输入',
    '- @@填写:当前权威文件与版本/更新时间@@：@@填写:必须遵守的内容@@',
    '',
    '## 当前阶段与任务状态',
    '- 当前阶段：@@填写:阶段与结论@@',
    '- 任务台账：@@填写:总数与各状态清单@@',
    '',
    '## 已验证与证据',
    '- @@填写:已验证事实@@ — @@填写:证据/测试/出处@@',
    '',
    '## 变更文件',
    '- @@填写:已变更路径与当前状态@@',
    '',
    '## 测试与未验证',
    '- 最新测试：@@填写:命令、结果、日期@@',
    '- 未验证：@@填写:未证实项及原因@@',
    '',
    '## 阻塞与下一步',
    '- 阻塞/待决：@@填写:阻塞或“无”@@',
    '- 精确下一步：@@填写:与MANIFEST next_step.text 完全相同的一整句@@',
    '',
  ].join('\n');
  const continueText = [
    '# CONTINUE — 新 Codex 窗口续跑',
    '',
    `Work only in: ${workspace}`,
    '先读 `PROGRESS.md` 与 `MANIFEST.json`；不要从旧长对话恢复。',
    '',
    '## 开工定位',
    '- @@填写:当前阶段与任务@@',
    '',
    '## 当前任务',
    '- @@填写:当前要推进的任务@@',
    '',
    '## 约束和授权',
    '- @@填写:可修改/可运行的边界，其他为未授权@@',
    '',
    '## 第一步',
    '@@填写:与 MANIFEST next_step.text 完全相同的一整句@@',
    '',
    '## 不要做',
    '- 不重试已额度耗尽的旧线程；不越过未授权范围；不把未验证写成已验证。',
    '',
  ].join('\n');
  return { schema: HANDOFF_SCHEMA, version: HANDOFF_VERSION, manifest, progress, continue: continueText };
}
