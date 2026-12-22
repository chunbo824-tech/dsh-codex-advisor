import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';

const require = createRequire(import.meta.url);

test('client follows DSH theme tokens instead of a fixed light palette', () => {
  const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8');
  for (const token of [
    '--dsw-alias-link',
    '--dsw-alias-state-business-tertiary',
    '--dsw-alias-state-success-primary',
    '--dsw-alias-state-error-primary',
    '--dsw-alias-state-warn-primary',
    '--dsw-alias-bg-layer-1',
    '--dsw-alias-label-primary',
  ]) {
    assert.match(source, new RegExp(token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), `missing ${token}`);
  }
  assert.doesNotMatch(source, /--dsw-alias-brand-primary/);
  assert.match(source, /color-mix\(in srgb/);
  assert.doesNotMatch(source, /prefers-color-scheme/);
  assert.match(source, /Support boundary: verified against the latest dsh-multiview only/);
  for (const retired of ['rgba(37, 99, 235', 'rgba(100, 116, 139', 'rgba(254, 226, 226', '#bbf7d0', '#fecaca', '#166534', '#b91c1c']) {
    assert.equal(source.includes(retired), false, `light-only color remains: ${retired}`);
  }
  assert.match(source, /cardTitle: 'Codex Advisor'/);
  assert.match(source, /function AdvisorMark/);
  assert.match(source, /CHATGPT_MARK_PATH/);
  assert.match(source, /flex: '0 0 var\(--pd-header-mark, 14px\)'/);
  assert.match(source, /width: 13,/);
  assert.match(source, /height: 13,/);
  assert.match(source, /viewBox: MARK_VIEWBOX/);
  assert.match(source, /translate\(2 2\) scale\(0\.833333\)/);
  assert.match(source, /strokeWidth: MARK_STROKE/);
  assert.match(source, /const MARK_SIZE = 12;/);
  assert.match(source, /const MARK_STROKE = 0\.9;/);
  assert.match(source, /fill: 'currentColor'/);
  assert.match(source, /const MARK_VIEWBOX = '0 0 24 24';/);
  assert.doesNotMatch(source, /CHATGPT_MARK_PARTS/);
  assert.doesNotMatch(source, /vectorEffect/);
  assert.match(source, /stroke: 'currentColor'/);
  assert.match(source, /fill: 'none'/);
  assert.match(source, /h\(AdvisorMark\)/);
  assert.match(source, /data-codex-advisor-card/);
  assert.match(source, /lineHeight: 1\.2,/);
  assert.match(source, /translateY\(-0\.15px\)/);
  // Geometry is delegated to dsh-panel-dock when it is present. The optional
  // dependency means no hand-measured right overlay, no stacking negotiation,
  // and no host ancestor tagging remain in the client.
  assert.match(source, /function AdvisorPanel/);
  assert.match(source, /function LeftFallback/);
  assert.match(source, /dock\.define\(\{/);
  assert.match(source, /id: PANEL_DOCK_ID/);
  assert.match(source, /side: 'left'/);
  assert.match(source, /height: 'auto'/);
  // panel-dock must never render narrower than the measured readable floor.
  assert.match(source, /minWidth: 260/);
  assert.match(source, /dock\.toggleSide\(PANEL_DOCK_ID\)/);
  assert.match(source, /dock\.getSide\(PANEL_DOCK_ID\)/);
  // Companion discovery contract (dsh-panel-dock 1.0.62): one predicate
  // (dock.has), ready/gone + subscribe, persistent 250ms..2s retry, a quiet
  // fallback hint row and the install modal; no second copy of the pin.
  assert.match(source, /function panelDockHolds/);
  assert.match(source, /dock\.has\(PANEL_DOCK_ID\)/);
  assert.match(source, /dsh-panel-dock-ready/);
  assert.match(source, /dsh-panel-dock-gone/);
  assert.match(source, /schedule\(250\)/);
  assert.match(source, /schedule\(2000\)/);
  assert.match(source, /data-codex-advisor-dock-hint/);
  assert.match(source, /data-codex-advisor-dock-hint-close/);
  assert.match(source, /data-codex-advisor-dock-hint-row/);
  assert.match(source, /DOCK_HINT_DISMISSED_KEY = 'dsh-codex-advisor\.dock-hint\.dismissed-version'/);
  assert.match(source, /readHintDismissedVersion\(\) === CLIENT_VERSION/);
  assert.ok(source.includes("Better with dsh-panel-dock — or click the card\\'s top-left logo to install →"));
  assert.ok(source.includes('配合 dsh-panel-dock 停靠到右侧，或点击卡片内左上角 logo 安装 →'));
  assert.match(source, /installDockRow/);
  // Fallback without the dock: shared vertical stack, full-width card, CSS order.
  assert.match(source, /createPortal/);
  assert.match(source, /data-dsh-card-stack/);
  assert.match(source, /sidebar-footer-stack/);
  assert.match(source, /CARD_STACK_ORDER = 20/);
  assert.match(source, /data-slot="sidebar\.footer\.action"/);
  assert.match(source, /stack\.style\.display = 'flex'/);
  assert.match(source, /stack\.style\.flexDirection = 'column'/);
  assert.match(source, /stack\.style\.gap = CARD_STACK_GAP \+ 'px'/);
  assert.match(source, /stack\.style\.width = '100%'/);
  assert.match(source, /order: CARD_STACK_ORDER/);
  assert.match(source, /function releaseCardStack/);
  assert.match(source, /removeChild\(stack\)/);
  assert.match(source, /setTimeout\(release, 0\)/);
  assert.match(source, /dockRegistration\.generation !== generation/);
  assert.doesNotMatch(source, /const PANEL_DOCK_SPEC\s*=/);
  assert.match(source, /install-panel-dock/);
  assert.match(source, /installDockStrong/);
  assert.match(source, /data-codex-advisor-install-modal/);
  assert.doesNotMatch(source, /dsh-codex-advisor:position/);
  assert.doesNotMatch(source, /function RightDockSeat/);
  assert.doesNotMatch(source, /function measureRightDock/);
  assert.doesNotMatch(source, /data-ustc-quota-dock/);
  assert.doesNotMatch(source, /data-conversation-tabs/);
  assert.doesNotMatch(source, /widthHandle/);
  assert.doesNotMatch(source, /turnNavigation/);
  assert.doesNotMatch(source, /shell\.overlay/);
  assert.doesNotMatch(source, /document\.head/);
  assert.doesNotMatch(source, /FOOTER_LAYOUT_CSS/);
  assert.doesNotMatch(source, /data-codex-advisor-footer/);
  assert.doesNotMatch(source, /data-codex-advisor-mount/);
  // No panel positions itself. The only fixed elements left are dialog
  // overlays (update modal, install modal), which are not panels.
  assert.equal((source.match(/position: 'fixed'/g) ?? []).length, 2);
  assert.doesNotMatch(source, /useFallbackBox|fallbackBox/);
  // Quota is drawn as the answer box border, not a separate bar.
  assert.match(source, /function QuotaBorder/);
  assert.match(source, /function quotaArcPaths/);
  assert.match(source, /function AnswerBox/);
  assert.match(source, /data-codex-advisor-answer/);
  assert.match(source, /QUOTA_STOPS/);
  // The gauge has a 300-weight ramp for the dark theme and follows live switches.
  assert.match(source, /data-ds-dark-theme/);
  // Dock side follows subscribe() when the dock exposes it; the 1 Hz poll is only a
  // fallback and must not run while the window is hidden.
  assert.match(source, /dock\.subscribe\(apply\)/);
  assert.match(source, /document\.hidden/);
  assert.match(source, /function useDarkTheme/);
  assert.match(source, /pathLength: 1/);
  // Approval, stop, and model/effort controls.
  assert.match(source, /data-codex-advisor-approve/);
  assert.match(source, /data-codex-advisor-reject/);
  assert.match(source, /data-codex-advisor-stop/);
  assert.match(source, /data-codex-advisor-prefs/);
  assert.match(source, /plugins\/dsh-codex-advisor\/approval/);
  assert.match(source, /plugins\/dsh-codex-advisor\/cancel/);
  assert.match(source, /plugins\/dsh-codex-advisor\/prefs/);
  assert.match(source, /plugins\/dsh-codex-advisor\/auto/);
  assert.match(source, /data-codex-advisor-auto-toggle/);
  assert.match(source, /data-codex-advisor-auto-label/);
  assert.match(source, /data-codex-advisor-auto-warning/);
  assert.match(source, /data-codex-advisor-auto-status/);
  assert.match(source, /role: 'switch'/);
  assert.match(source, /'aria-checked': autoEnabled/);
  assert.match(source, /autoModeOff: '手动模式'/);
  assert.match(source, /autoModeOn: '自动模式'/);
  assert.match(source, /自动发送期间请勿关闭 Codex 或 DSH，不要关闭或切换代理。/);
  assert.match(source, /autoModeOff: 'Manual mode'/);
  assert.match(source, /autoModeOn: 'Automatic mode'/);
  assert.match(source, /autoEnabled \? t\('autoModeOn'\) : t\('autoModeOff'\)/);
  assert.match(source, /autoEnabled \? h\('div'/);
  assert.match(source, /color: THEME\.error/);
  // The selectors are a compact chip + inline menu, not native selects.
  assert.match(source, /renderPrefsControls/);
  assert.match(source, /data-codex-advisor-prefs-menu/);
  assert.doesNotMatch(source, /prefsSelectStyle/);
  assert.match(source, /data-codex-advisor-position-toggle/);
  // The brand mark itself is the switch: no extra header control, and the
  // trailing status/model cluster keeps its space.
  assert.match(source, /const showSwitch = cardHovered \|\| markHovered/);
  assert.match(source, /showSwitch \? h\(DockMark/);
  assert.doesNotMatch(source, /dockButton/);
  assert.doesNotMatch(source, /flex: '0 0 18px'/);
  assert.doesNotMatch(source, /wideLayout/);
  // The renderer knows its own build version and compares it with the running
  // Host version; a mismatch is a visible pill with a controlled reload.
  assert.match(source, /const CLIENT_VERSION = '([^']+)';/);
  assert.match(source, /function compareVersion/);
  assert.match(source, /function VersionMismatch/);
  assert.match(source, /data-codex-advisor-version-mismatch/);
  assert.match(source, /data-codex-advisor-client-version/);
  assert.match(source, /window\.location\.reload\(\)/);
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const clientVersion = source.match(/const CLIENT_VERSION = '([^']+)';/)[1];
  assert.equal(clientVersion, pkg.version, 'CLIENT_VERSION must match package.json');
});

test('the screenshot harness keeps SVG camelCase attributes intact', () => {
  const harness = readFileSync(new URL('../scripts/shot-card.mjs', import.meta.url), 'utf8');
  // Kebab-casing viewBox renders as view-box, which silently drops the
  // viewport and clips the mark: the images then lie about the real card.
  assert.match(harness, /SVG_CAMEL/);
  assert.match(harness, /'viewBox'/);
  assert.match(harness, /SVG_CAMEL\.has\(key\)/);
});

test('client registers, renders, and resolves split-pane session focus', async () => {
  const components = new Map();
  const elements = [];
  const React = {
    createElement(type, props, ...children) {
      const element = { type, props: props ?? {}, children };
      elements.push(element);
      return element;
    },
    useState(initial) { return [initial, () => {}]; },
    useEffect() {},
    useLayoutEffect() {},
    useCallback(fn) { return fn; },
    useMemo(fn) { return fn(); },
    useRef(initial) { return { current: initial }; },
  };
  const t = (key) => key;
  const ctx = {
    effect(fn) { fn(); },
    get() { return undefined; },
    locale: { register() {}, bind() { return t; } },
    slots: {
      inject(name, fn) { fn(); },
      register(options, component) {
        components.set(options.id, component);
        return () => {};
      },
    },
  };
  global.window = {
    __CODEX_ADVISOR_TEST__: true,
    __ModuleLoader__: {
      load({ factory }) {
        factory(() => React).apply(ctx);
      },
    },
  };

  require('../client.js');

  const card = components.get('codex-advisor-card');
  assert.equal(typeof card, 'function');
  assert.ok(card({ t }));

  const panel = components.get('codex-advisor');
  assert.equal(typeof panel, 'function');
  assert.ok(panel({ t }));

  const hooks = global.window.__codexAdvisorTest;
  assert.ok(hooks);
  const arcs = hooks.quotaArcPaths(240, 64, 7, 1.5);
  // Both arcs start at the top-edge centre and finish at the 45-degree midpoint
  // of the bottom-right rounded corner (the five-hour arc wraps that corner on
  // its way there).
  assert.ok(arcs.fiveHour.startsWith('M120 0.75'));
  assert.ok(arcs.weekly.startsWith('M120 0.75'));
  assert.equal((arcs.fiveHour.match(/A/g) || []).length, 2);
  assert.equal((arcs.weekly.match(/A/g) || []).length, 3);
  const endOf = (d) => d.trim().split(/\s+/).slice(-2).join(' ');
  assert.equal(endOf(arcs.fiveHour), endOf(arcs.weekly), 'both arcs must end at the same corner midpoint');
  assert.equal(hooks.quotaFill({ known: true, remainingPercent: 62 }), 0.62);
  assert.equal(hooks.quotaFill({ known: false, remainingPercent: 62 }), null);
  assert.equal(hooks.quotaFill({ known: true, remainingPercent: 140 }), 1);
  assert.equal(hooks.compareVersion('0.11.9', '0.11.10'), -1);
  assert.equal(hooks.compareVersion('0.11.11', '0.11.10'), 1);
  assert.equal(hooks.compareVersion('0.11.11', '0.11.11'), 0);
  assert.equal(hooks.VersionMismatch({ t, hostVersion: hooks.CLIENT_VERSION }), null);
  const older = hooks.VersionMismatch({ t, hostVersion: '99.0.0' });
  assert.equal(older.type, 'button');
  assert.equal(older.props['data-codex-advisor-version-mismatch'], 'client-older');
  assert.match(older.children[0], /reloadUiShort/);
  const newer = hooks.VersionMismatch({ t, hostVersion: '0.11.1' });
  assert.equal(newer.props['data-codex-advisor-version-mismatch'], 'client-newer');
  let reloads = 0;
  global.window.location = { reload: () => { reloads += 1; } };
  older.props.onClick();
  newer.props.onClick();
  assert.equal(reloads, 1, 'only a client-older mismatch may reload the page');
  delete global.window.location;

  // Fallback predicate: the dock holding this card suppresses the native card;
  // a dock that is present but does not hold it keeps the fallback without the
  // hint; only an absent dock shows the quiet discovery row.
  assert.equal(typeof hooks.panelDockHolds, 'function');
  const holdingDock = { has: (id) => id === 'codex-advisor' };
  assert.equal(hooks.panelDockHolds(holdingDock), true);
  assert.equal(hooks.panelDockHolds({ has: () => false }), false);
  assert.equal(hooks.panelDockHolds(null), false);
  global.window.__dshPanelDock = holdingDock;
  assert.equal(hooks.LeftFallback({ t }), null);
  global.window.__dshPanelDock = { has: () => false };
  const presentFallback = hooks.LeftFallback({ t });
  assert.equal(presentFallback.props.dockState, 'present');
  delete global.window.__dshPanelDock;
  const absentFallback = hooks.LeftFallback({ t });
  assert.equal(absentFallback.props.dockState, 'absent');
  // The fallback card is full-width and ordered 20 in the shared vertical stack.
  const absentRoot = absentFallback.type(absentFallback.props);
  assert.equal(absentRoot.props.style.width, '100%');
  assert.equal(absentRoot.props.style.margin, 0);
  assert.equal(absentRoot.props.style.order, 20);

  // Shared [data-dsh-card-stack]: created above the user/settings footer inside
  // the sidebar footer area when missing, reused when another card made it.
  const makeNode = (tag, attrs = {}) => ({
    tagName: tag.toUpperCase(),
    attrs: { ...attrs },
    style: {},
    children: [],
    parentElement: null,
    setAttribute(name, value) { this.attrs[name] = String(value); },
    getAttribute(name) { return this.attrs[name] ?? null; },
    get nextSibling() {
      if (!this.parentElement) return null;
      const i = this.parentElement.children.indexOf(this);
      return i >= 0 ? (this.parentElement.children[i + 1] ?? null) : null;
    },
    insertBefore(child, ref) {
      if (child.parentElement) {
        const i = child.parentElement.children.indexOf(child);
        if (i >= 0) child.parentElement.children.splice(i, 1);
      }
      child.parentElement = this;
      const i = ref ? this.children.indexOf(ref) : -1;
      if (i < 0) this.children.push(child); else this.children.splice(i, 0, child);
      return child;
    },
    appendChild(child) { return this.insertBefore(child, null); },
  });
  const oldDocument = global.document;
  let footerSlot = null;
  let footArea = null;
  global.document = {
    querySelector(selector) {
      if (!footArea) return null;
      if (selector === '[data-dsh-card-stack]') return footArea.children.find((c) => c.attrs['data-dsh-card-stack'] !== undefined) || null;
      if (selector === '[data-slot="sidebar.footer.action"]') return footerSlot;
      return null;
    },
    createElement(tag) { return makeNode(tag); },
  };
  assert.equal(hooks.ensureCardStack(), null, 'no sidebar footer yet -> no crash, no stack');
  footArea = makeNode('div');
  const footerActions = makeNode('div');
  const settingsArea = makeNode('div');
  footArea.appendChild(footerActions);
  footArea.appendChild(settingsArea);
  footerSlot = makeNode('div', { 'data-slot': 'sidebar.footer.action' });
  footerActions.appendChild(footerSlot);
  const stack = hooks.ensureCardStack();
  assert.ok(stack);
  assert.equal(stack.attrs['data-dsh-card-stack'], 'sidebar-footer-stack');
  assert.equal(stack.attrs['data-dsh-card-stack-owner'], 'dsh-codex-advisor');
  assert.equal(stack.style.display, 'flex');
  assert.equal(stack.style.flexDirection, 'column');
  assert.equal(stack.style.gap, '8px');
  assert.equal(stack.style.width, '100%');
  assert.deepEqual(footArea.children.map((c) => (c === footerActions ? 'actions' : c === stack ? 'stack' : c === settingsArea ? 'settings' : '?')), ['actions', 'stack', 'settings']);
  assert.equal(hooks.ensureCardStack(), stack, 'a second call reuses the same stack node');
  assert.equal(footArea.children.length, 3);
  // releaseCardStack removes only an empty stack owned by this plugin; a
  // shared stack (another owner) or one still holding cards stays in the DOM.
  const removedStacks = [];
  const ownedEmpty = { attrs: { 'data-dsh-card-stack-owner': 'dsh-codex-advisor' }, childElementCount: 0, parentNode: { removeChild(n) { removedStacks.push(n); } }, getAttribute(n) { return this.attrs[n] ?? null; } };
  hooks.releaseCardStack(ownedEmpty);
  assert.deepEqual(removedStacks, [ownedEmpty]);
  let removedOthers = 0;
  const fakeParent = { removeChild() { removedOthers += 1; } };
  hooks.releaseCardStack({ attrs: { 'data-dsh-card-stack-owner': 'dsh-loci' }, childElementCount: 0, parentNode: fakeParent, getAttribute(n) { return this.attrs[n] ?? null; } });
  hooks.releaseCardStack({ attrs: { 'data-dsh-card-stack-owner': 'dsh-codex-advisor' }, childElementCount: 1, parentNode: fakeParent, getAttribute(n) { return this.attrs[n] ?? null; } });
  hooks.releaseCardStack(null);
  assert.equal(removedOthers, 0);
  global.document = oldDocument;
  if (oldDocument === undefined) delete global.document;

  // Fallback hint: right-end × dismisses the row and remembers the plugin
  // version (not a timestamp); the same version stays hidden, an older stored
  // version (i.e. after a plugin upgrade) shows the hint once again.
  const findNode = (el, pred) => {
    if (!el || typeof el !== 'object') return null;
    if (pred(el)) return el;
    const kids = Array.isArray(el.children) ? el.children : [];
    for (const k of kids) {
      for (const kk of Array.isArray(k) ? k : [k]) {
        const found = findNode(kk, pred);
        if (found) return found;
      }
    }
    return null;
  };
  const hasHint = (node) => Boolean(findNode(node, (n) => n.props && n.props['data-codex-advisor-dock-hint'] !== undefined));
  const oldStorage = global.localStorage;
  const storage = {
    store: {},
    getItem(k) { return Object.prototype.hasOwnProperty.call(this.store, k) ? this.store[k] : null; },
    setItem(k, v) { this.store[k] = String(v); },
  };
  global.localStorage = storage;
  assert.equal(hooks.DOCK_HINT_DISMISSED_KEY, 'dsh-codex-advisor.dock-hint.dismissed-version');
  assert.equal(hooks.readHintDismissedVersion(), '');
  const renderCard = () => { const el = hooks.LeftFallback({ t }); return el.type(el.props); };
  let rootNow = renderCard();
  let hintNode = findNode(rootNow, (n) => n.props && n.props['data-codex-advisor-dock-hint'] !== undefined);
  let closeNode = findNode(rootNow, (n) => n.props && n.props['data-codex-advisor-dock-hint-close'] !== undefined);
  assert.ok(hintNode, 'hint shows for the current version when never dismissed');
  assert.ok(closeNode, 'hint row has a right-end close control');
  assert.equal(closeNode.children[0], '×');
  assert.equal(closeNode.props['aria-label'], 'installDockDismiss');
  let stopped = 0;
  closeNode.props.onClick({ stopPropagation() { stopped += 1; } });
  assert.equal(stopped, 1, 'close click stops propagation (does not open the install dialog)');
  assert.equal(storage.store[hooks.DOCK_HINT_DISMISSED_KEY], hooks.CLIENT_VERSION);
  assert.equal(hasHint(renderCard()), false, 'same plugin version: dismissed hint stays hidden');
  storage.store[hooks.DOCK_HINT_DISMISSED_KEY] = '0.0.1';
  assert.equal(hasHint(renderCard()), true, 'older dismissed version: hint shows again after upgrade');
  global.localStorage = { getItem() { throw new Error('blocked'); }, setItem() { throw new Error('blocked'); } };
  assert.equal(hooks.readHintDismissedVersion(), '');
  hooks.writeHintDismissedVersion('0.11.15');
  assert.equal(hasHint(renderCard()), true, 'unavailable storage degrades to showing the hint');
  if (oldStorage === undefined) delete global.localStorage; else global.localStorage = oldStorage;

  // Registering once keeps the fallback slot always mounted, defines once on
  // the held dock, follows ready/gone through a replacement dock instance and
  // disposes only its own generation.
  const dockCalls = [];
  const windowListeners = new Map();
  const oldAdd = global.window.addEventListener;
  const oldRemove = global.window.removeEventListener;
  global.window.addEventListener = (name, fn) => windowListeners.set(name, fn);
  global.window.removeEventListener = (name) => windowListeners.delete(name);
  const testCtx = { slots: { inject: (name, fn) => fn() || (() => {}), register: () => () => {} } };
  const firstDock = {
    has: (id) => id === 'codex-advisor',
    define(def) { dockCalls.push(def); return () => {}; },
    subscribe() { return () => {}; },
  };
  global.window.__dshPanelDock = firstDock;
  const disposeSurface = hooks.registerPanelSurface(testCtx, t);
  assert.equal(dockCalls.length, 1);
  assert.equal(dockCalls[0].id, 'codex-advisor');
  assert.ok(windowListeners.has('dsh-panel-dock-ready'));
  assert.ok(windowListeners.has('dsh-panel-dock-gone'));
  // The dock loses our registration in place (reload): define again on the same dock.
  firstDock.has = () => false;
  windowListeners.get('dsh-panel-dock-ready')();
  assert.equal(dockCalls.length, 2);
  // A completely new dock instance is defined on, never on the replaced one.
  const secondDock = {
    has: (id) => id === 'codex-advisor',
    define(def) { dockCalls.push(def); return () => {}; },
    subscribe() { return () => {}; },
  };
  global.window.__dshPanelDock = secondDock;
  windowListeners.get('dsh-panel-dock-ready')();
  assert.equal(dockCalls.length, 3);
  global.window.__dshPanelDock = undefined;
  windowListeners.get('dsh-panel-dock-gone')();
  disposeSurface();
  assert.equal(windowListeners.size, 0);
  if (oldAdd === undefined) delete global.window.addEventListener; else global.window.addEventListener = oldAdd;
  if (oldRemove === undefined) delete global.window.removeEventListener; else global.window.removeEventListener = oldRemove;

  // dsh-panel-dock emits synchronously from define()/dispose() while iterating
  // its subscriber set. Our own subscribe callback re-enters ensure() during
  // that emit; define() must be called exactly once (0.11.16 and earlier recursed
  // into define() again -> RangeError: Maximum call stack size exceeded).
  {
    const syncListeners = new Set();
    let registered = false;
    let defineCount = 0;
    const syncEmit = () => { for (const fn of [...syncListeners]) fn(); };
    const syncDock = {
      has: (id) => registered && id === 'codex-advisor',
      define() {
        defineCount += 1;
        if (defineCount > 20) throw new RangeError('Maximum call stack size exceeded');
        registered = true;
        syncEmit();
        return () => { registered = false; syncEmit(); };
      },
      subscribe(fn) { syncListeners.add(fn); return () => syncListeners.delete(fn); },
    };
    global.window.__dshPanelDock = syncDock;
    const syncSurface = hooks.registerPanelSurface(testCtx, t);
    assert.equal(defineCount, 1, 'synchronous emit during define must not re-enter define');
    assert.equal(registered, true);
    assert.equal(syncListeners.size, 1);
    // The dock drops our registration and emits: the deferred check re-defines once.
    registered = false;
    syncEmit();
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(defineCount, 2, 'deferred ensure re-defines once after the dock drops us');
    assert.equal(registered, true);
    syncSurface();
    assert.equal(registered, false);
    assert.equal(syncListeners.size, 0);
    delete global.window.__dshPanelDock;
  }

  const fakeElement = (name, parent, attrs = {}) => {
    const node = {
      nodeType: 1,
      name,
      parentElement: parent,
      attrs,
      contains(candidate) {
        for (let current = candidate; current; current = current.parentElement) {
          if (current === node) return true;
        }
        return false;
      },
      getAttribute(key) {
        return Object.prototype.hasOwnProperty.call(attrs, key) ? attrs[key] : null;
      },
    };
    return node;
  };
  const documentElement = fakeElement('documentElement', null);
  const body = fakeElement('body', documentElement);
  const shell = fakeElement('split-shell', body);
  const paneA = fakeElement('pane-a', shell, { 'aria-selected': 'true' });
  const composerA = fakeElement('composer-a', paneA);
  const markerA = fakeElement('marker-a', composerA);
  const targetA = fakeElement('target-a', paneA);
  const paneB = fakeElement('pane-b', shell);
  const composerB = fakeElement('composer-b', paneB);
  const markerB = fakeElement('marker-b', composerB);
  const targetB = fakeElement('target-b', paneB);
  const targetShared = fakeElement('shared-toolbar', shell);
  const probes = new Map([
    ['session-a', new Set([markerA])],
    ['session-b', new Set([markerB])],
  ]);
  assert.equal(hooks.resolveSessionForTarget(targetA, probes, { body, documentElement }), 'session-a');
  assert.equal(hooks.resolveSessionForTarget(targetShared, probes, { body, documentElement }), null);
  assert.equal(hooks.findExplicitFocusedSession(probes, { body, documentElement }), 'session-a');
  paneB.attrs['aria-selected'] = 'true';
  paneA.attrs['aria-selected'] = 'false';
  paneB.attrs['data-focused'] = 'true';
  assert.equal(hooks.findExplicitFocusedSession(probes, { body, documentElement }), 'session-b');
  paneA.attrs['data-focused'] = 'true';
  assert.equal(hooks.findExplicitFocusedSession(probes, { body, documentElement }), 'session-a');
  delete paneA.attrs['data-focused'];
  paneA.attrs['aria-selected'] = 'true';
  paneB.attrs['aria-selected'] = 'false';
  delete paneB.attrs['data-focused'];
  const probe = hooks.SessionProbe({ sessionId: 'session-a' });
  assert.equal(probe.type, 'span');
  assert.equal(probe.props['data-codex-advisor-session-probe'], 'session-a');
  assert.equal(probe.props.style.display, 'none');
  const listeners = new Map();
  const fakeDocument = {
    body,
    documentElement,
    activeElement: null,
    addEventListener(type, listener) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(listener);
    },
    removeEventListener(type, listener) {
      listeners.get(type)?.delete(listener);
    },
    dispatch(type, target) {
      for (const listener of listeners.get(type) ?? []) listener({ target });
    },
  };
  global.document = fakeDocument;
  hooks.setActiveSession(null);
  const offA = hooks.registerSessionProbe('session-a', markerA);
  const offB = hooks.registerSessionProbe('session-b', markerB);
  assert.equal(hooks.getActiveSession(), 'session-a');
  fakeDocument.dispatch('pointerdown', targetA);
  assert.equal(hooks.getActiveSession(), 'session-a');
  fakeDocument.dispatch('pointerdown', targetB);
  assert.equal(hooks.getActiveSession(), 'session-b');
  fakeDocument.dispatch('pointerdown', targetShared);
  assert.equal(hooks.getActiveSession(), 'session-b');
  fakeDocument.dispatch('pointerdown', targetA);
  assert.equal(hooks.getActiveSession(), 'session-a');
  offA();
  assert.equal(hooks.getActiveSession(), 'session-b');
  offB();
  assert.equal(hooks.getActiveSession(), null);
  delete global.document;

  const flattenTypes = (node, out = []) => {
    if (node === null || node === undefined || typeof node === 'string') return out;
    if (Array.isArray(node)) {
      for (const child of node) flattenTypes(child, out);
      return out;
    }
    if (node.type) out.push(node.type);
    for (const child of node.children ?? []) flattenTypes(child, out);
    return out;
  };

  const markdown = hooks.renderMarkdown([
    '## Heading',
    '',
    '- **bold** and `code`',
    '',
    '> quoted',
    '',
    '```js',
    'const x = 1;',
    '```',
    '',
    '[link](https://example.com)',
  ].join('\n'));
  const markdownTypes = flattenTypes(markdown);
  for (const type of ['h2', 'ul', 'strong', 'code', 'blockquote', 'pre', 'a']) {
    assert.ok(markdownTypes.includes(type), `expected markdown element ${type}`);
  }

  const rawHtml = flattenTypes(hooks.renderInlineMarkdown('<script>alert(1)</script>'));
  assert.ok(!rawHtml.includes('script'));

  const unsafeLink = flattenTypes(hooks.renderInlineMarkdown('[x](javascript:alert(1))'));
  assert.ok(!unsafeLink.includes('a'));

  const rail = hooks.ThreadRail({
    threads: [
      { threadId: 'a', label: 'Alpha', model: 'gpt-6.1-sol', turnCount: 2, active: true },
      { threadId: 'b', label: 'Beta', model: 'gpt-6-luna', turnCount: 1, active: false },
    ],
    selectedId: 'b',
    onSelect() {},
  });
  assert.equal(rail.type, 'div');
  assert.equal(rail.children[1].props.role, 'tablist');
  assert.equal(flattenTypes(rail.children[1]).filter((type) => type === 'button').length, 2);

  const turn = {
    turn_id: 't1',
    status: 'completed',
    created_at: Date.now(),
    ask: '## Ask',
    answer: '```js\nconst x = 1;\n```',
    model: 'gpt-6-luna',
    effort: 'low',
  };
  assert.ok(hooks.TurnCard({ turn, t }));

  assert.ok(elements.length > 0);
  delete global.window;
});
