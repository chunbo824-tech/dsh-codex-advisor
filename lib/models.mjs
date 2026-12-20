/**
 * Model-family routing helpers.
 *
 * Policy describes a family (astra/sol/terra/luna), not a pinned version.
 * At thread creation the manager resolves the family against Codex's
 * model/list response, preferring the newest visible version. The static
 * names below are fallbacks for an unavailable or empty model catalog.
 */
export const MODEL_FAMILIES = Object.freeze(['astra', 'sol', 'terra', 'luna']);

export const FALLBACK_MODEL = Object.freeze({
  astra: 'gpt-6-astra',
  sol: 'gpt-6.1-sol',
  terra: 'gpt-6.1-terra',
  luna: 'gpt-6-luna',
});

export const STATIC_MODEL_CHOICES = Object.freeze(Object.values(FALLBACK_MODEL));
export const MODEL_CHOICES = Object.freeze([...STATIC_MODEL_CHOICES, ...MODEL_FAMILIES]);

const MODEL_RE = /^gpt-(\d+(?:\.\d+)*)-(astra|sol|terra|luna)$/i;

export function parseModelId(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  const match = MODEL_RE.exec(text);
  if (!match) return null;
  return { id: text, version: match[1], family: match[2].toLowerCase() };
}

export function normalizeFamily(value) {
  const text = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (MODEL_FAMILIES.includes(text)) return text;
  return parseModelId(value)?.family ?? null;
}

export function compareModelVersions(left, right) {
  const a = String(left ?? '').split('.').map((part) => Number(part) || 0);
  const b = String(right ?? '').split('.').map((part) => Number(part) || 0);
  const length = Math.max(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    const delta = (a[index] ?? 0) - (b[index] ?? 0);
    if (delta !== 0) return delta;
  }
  return 0;
}

function catalogIds(catalog) {
  if (!Array.isArray(catalog)) return [];
  return catalog
    .map((entry) => (typeof entry === 'string' ? entry : entry?.id))
    .filter((id) => typeof id === 'string' && id.trim())
    .map((id) => id.trim());
}

export function latestModelForFamily(catalog, family) {
  const wanted = normalizeFamily(family);
  if (!wanted) return null;
  let best = null;
  for (const entry of Array.isArray(catalog) ? catalog : []) {
    const id = typeof entry === 'string' ? entry : entry?.id;
    if (entry && typeof entry === 'object' && entry.hidden === true) continue;
    const parsed = parseModelId(id);
    if (!parsed || parsed.family !== wanted) continue;
    if (!best || compareModelVersions(parsed.version, best.version) > 0) best = parsed;
  }
  return best?.id ?? null;
}

export function resolveFamilyModel(family, catalog, fallbackModel = '') {
  const wanted = normalizeFamily(family);
  if (!wanted) return null;
  return latestModelForFamily(catalog, wanted)
    ?? fallbackForCatalog(catalog, fallbackModel)
    ?? FALLBACK_MODEL[wanted]
    ?? null;
}

/**
 * Pick the first visible model from a catalog. Prefers the entry Codex marks
 * `isDefault`; otherwise the first visible entry. Returns null when the
 * catalog is missing, empty, or has no visible entry.
 */
export function defaultCatalogModel(catalog) {
  const entries = Array.isArray(catalog) ? catalog : [];
  const visible = entries.filter((entry) => !(entry && typeof entry === 'object' && entry.hidden === true));
  const preferred = visible.find((entry) => entry && typeof entry === 'object' && entry.isDefault === true) ?? visible[0];
  if (preferred === undefined || preferred === null) return null;
  const id = typeof preferred === 'string' ? preferred : preferred.id;
  return typeof id === 'string' && id.trim() ? id.trim() : null;
}

/** Resolve a configured model (exact id or family alias) against a known catalog. */
export function resolveConfiguredModel(value, catalog = []) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) return null;
  if (MODEL_FAMILIES.includes(text.toLowerCase())) return latestModelForFamily(catalog, text);
  return catalogIds(catalog).includes(text) ? text : null;
}

/**
 * Model to use when the requested family is absent from a non-empty catalog:
 * the configured fallback when it is actually offered, else the account's
 * default (or first visible) model. Returns null when no catalog is known so
 * the caller can keep the historical static fallback.
 */
export function fallbackForCatalog(catalog, fallbackModel = '') {
  if (!Array.isArray(catalog) || catalog.length === 0) return null;
  return resolveConfiguredModel(fallbackModel, catalog) ?? defaultCatalogModel(catalog);
}

export function isKnownModel(value, catalog = []) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) return false;
  if (MODEL_FAMILIES.includes(text.toLowerCase())) return true;
  if (catalogIds(catalog).includes(text)) return true;
  // A populated catalog is authoritative: ids the account is not offered
  // (including the old static family names) are rejected instead of being
  // sent to Codex only to fail at turn time.
  if (Array.isArray(catalog) && catalog.length > 0) return false;
  return STATIC_MODEL_CHOICES.includes(text);
}

export function resolveRequestedModel(value, catalog = [], fallbackModel = '') {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) return null;
  if (MODEL_FAMILIES.includes(text.toLowerCase())) return resolveFamilyModel(text, catalog, fallbackModel);
  return text;
}

export function catalogFromResponse(response) {
  const data = Array.isArray(response) ? response : response?.data;
  if (!Array.isArray(data)) return [];
  return data
    .filter((entry) => entry && typeof entry === 'object' && typeof entry.id === 'string')
    .map((entry) => ({ ...entry, id: entry.id.trim() }))
    .filter((entry) => entry.id);
}

export function latestByFamily(catalog, fallbackModel = '') {
  const result = {};
  for (const family of MODEL_FAMILIES) {
    result[family] = latestModelForFamily(catalog, family)
      ?? fallbackForCatalog(catalog, fallbackModel)
      ?? FALLBACK_MODEL[family];
  }
  return result;
}
