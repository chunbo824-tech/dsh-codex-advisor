# dsh-codex-advisor

A persistent **Codex advisor** for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH).

One DSH session can keep several labeled Codex threads. Continue a thread for the same objective, or start another for a different aspect or model class. Codex runs through the official `codex app-server` protocol under your existing ChatGPT/Codex login, so it uses your Codex quota rather than a separate API key.

> **Upstream base release: 0.11.17.** Tested with DSH `0.2.2-rc.5`, `0.3.0-rc.1`, `0.3.0-rc.2`, `0.3.0-rc.3` and `0.3.0-rc.4` on Windows 11 (including TokenWorks 0.3.3 built on DSH `0.3.0-rc.3`, and the rc.4 combo web profile on rc.4), and exercised on Linux and macOS CI with Codex CLI `0.166.0-alpha.5.1`. See [Compatibility](#compatibility). 0.11.14 added the shared vertical sidebar footer stack (`[data-dsh-card-stack]`) for the no-dock fallback; 0.11.15 added the dismissible quiet hint row (`×`, remembered per plugin version) and the logo-install wording; 0.11.16 removes the empty fallback stack after a real dock HMR/replacement takes the card back; 0.11.17 makes `dock.define()` re-entrancy-safe when the dock emits synchronously from `define()`.

> **Fork/repository notice — not the upstream release:** this repository is **chunbo824-tech's** GitHub fork of **Awenforever/dsh-codex-advisor**, based on upstream main `4a46f0a`. Fork release **0.15.0** carries fork-only patches (the substantive previous patch commit was `51e5637`); upstream v0.11.17 tag (`b67fa1a`) and original main **do not** have per-call `cwd`, `allowedCwdRoots`, configurable instructions, the fork's model fallback, or automatic resume. Download/install this fork's `main`, not the upstream archive, when you need these features. Original authorship and MIT license remain unchanged; see [docs/LOCAL-PATCHES.md](docs/LOCAL-PATCHES.md).

## Fork-only: automatic resume after a 5-hour quota failure

The **Codex Advisor** card has a switch at its bottom. Its label on the right reads **手动模式 / Manual mode** when off and **自动模式 / Automatic mode** when on. Turning it on is an explicit, per-DSH-session authorization. While it is on, a red warning appears directly below:

> **自动发送期间请勿关闭 Codex 或 DSH，不要关闭或切换代理。**
> Do not close Codex or DSH, or close/switch your proxy, during automatic sending.

How it behaves:

- **v0.15.0 security hardening:** DSH HTTP routes require `connection.admit` to admit an owner (no desktop-shape bypass). Auto-resume rechecks the current DSH workspace at due time and sends an explicit validated `cwd`; automatic failures record the bound thread cwd. See `docs/LOCAL-PATCHES.md`.
- **v0.15.0 contract gate:** "files pass" means the three-file new-window contract v1.0.0 passes `validateHandoffBundle` — `PROGRESS.md`, `CONTINUE.md`, and `MANIFEST.json` with incident binding, project/phase/task/evidence fields, authoritative-input hashes, readable required headings, byte counts and SHA-256. Old two-file or template/placeholder handoffs fail closed and show the primary `E_*` code in the card. This proves structure/freshness/integrity, not the truth of prose. See [docs/HANDOFF-CONTRACT.md](docs/HANDOFF-CONTRACT.md).
- Default is manual: quota exhaustion returns the normal failure and does not send anything later.
- In automatic mode, a quota failure only records a **file-gated** `waiting_handoff` state — it does not start a timer. The `autoHandoffDir` (normally `.codex-handoff`) must contain both `PROGRESS.md` and `CONTINUE.md` as fresh, non-empty, non-symlink regular files under the DSH session workspace. Advisor checks every 2s; stale files from an earlier cycle do not pass.
- Only after both files pass does a wait timer start. With a structured `resetAt`, due is `resetAt + 1 minute`; without it, due is failure + **18,060,000 ms (5h01m)**. Repolling the same failure or a duplicate Codex hook cannot move/stack the timer.
- At the due time, Advisor wakes the **authorized DSH session** through `sessionController.prompt`. DSH calls `codex_ask` once with `new_thread: true` (no per-call cwd, so it uses the same DSH workspace) and the prepared `CONTINUE.md`. It never reuses the quota-exhausted thread or silently sends the old one. If that new thread hits quota again, the fresh file-gated cycle repeats.
- A failed automatic wake is shown as `自动发送失败` and does not loop by itself. A completed normal turn (`markSuccess`) cancels the pending timer. Closing/reloading DSH or a plugin returns to manual and clears state/timers. A manual turn that completes first also cancels.
- The authorization and timers are in memory only. The UI warning stays visible while auto is on; keep DSH alive and do not switch proxy during the wait. While waiting, idle recycling is paused.
- `autoHandoffDir` defaults to `.codex-handoff`; the quota coordinator passes its configured handoff directory to this bundle. This fork's `sessionController` handoff uses DSH's own API; the Codex hook/spool that can trigger it from an independently opened Codex window lives in `dsh-codex-quota-handoff` v1.3.0.

## What you get

- Seven native tools: `codex_ask`, `codex_poll`, `codex_cancel`, `codex_status`, `codex_quota`, `codex_history`, `codex_reset`.
- **Quota on the card border**: the Codex answer box border is the gauge. Both arcs start at the top edge centre and end at the bottom-right corner: the short clockwise arc is the five-hour window, the long counter-clockwise arc is the weekly one. Each side has its own smooth gradient; the lengths differ because the windows differ, not because the colours mean anything. Hover it for the percentages.
- **Expensive asks need a click**: everything above luna (terra, sol, astra) waits for you to press √ on the card or panel before a single token is spent; × rejects it. Cheap luna asks run straight through.
- **Model and effort are yours**: one compact chip in the answer-box header (card and panel) shows the model and effort in effect and opens a two-row picker. Changing the model starts a new thread on the next ask (Codex pins one model per thread); effort applies to every ask.
- A **Codex trail** tab with thread rail, Markdown Ask/Answer blocks, activity, and a per-turn `model · effort` footnote.
- A compact **Codex Advisor** card with the active thread, latest ask/answer, status light, and model/effort. Its mark is filled and lightly stroked: this asset is a thin ribbon outline, and stroke-only rendering at sidebar size antialiases into a grey smudge.
- **Panel layout via `dsh-panel-dock`** (optional). With the dock installed, the card is a dock-owned panel: it defaults to the left sidebar, can sit in the right-hand column beside the conversation, and the dock remembers its left/right side across reloads.
- **Brand-mark switcher**: the card's own brand mark is the switch — ChatGPT glyph at rest, panel glyph while the card is hovered or focused — so no extra header control is added and the trailing status/model cluster keeps its space. With the dock holding this card, a click calls `dock.toggleSide('codex-advisor')` and the glyph follows `dock.getSide(...)`.
- **Without the dock** the card lives in the shared vertical sidebar footer stack (`[data-dsh-card-stack="sidebar-footer-stack"]`, bottom of the left sidebar above the user footer; first card creates it, later cards append; flex column, 8px gap, cards 100% width, CSS order loci 10 → codex-advisor 20 → ustc-quota 30), so several cards stack without squeezing each other and a single card still works alone. It carries one quiet row, `Better with dsh-panel-dock — or click the card's top-left logo to install →` / `配合 dsh-panel-dock 停靠到右侧，或点击卡片内左上角 logo 安装 →`, which opens a small dialog with the manual path and a click-only **Install dsh-panel-dock** button; the brand mark opens the same dialog, and a small `×` at the row's right end dismisses only the hint. Dismissal is remembered per plugin version in `localStorage` (`dsh-codex-advisor.dock-hint.dismissed-version`): the same version stays quiet, a newer plugin version shows the hint once again, and there is no network probing. Nothing is installed silently. While the dock exists but does not hold this card (a dock reload/HMR gap), the fallback still draws without the hint and the card is re-registered automatically when the dock comes back.
- **Split-pane aware**: the sidebar card follows the focused pane; a pane-owned view keeps its own `sessionId`, and shared split containers/toolbars do not steal focus. Focus switching only reads snapshots — it never calls `codex_ask` or writes thread/state. Tested against the latest `dsh-multiview` (`0.1.20`); older split-view versions are not supported.
- **Theme-aware UI**: surfaces, Ask/Answer tints, status colors, errors, and the update modal use DSH semantic tokens and follow DSH light/dark automatically. There is no separate theme toggle.
- State and thread bindings survive DSH restarts.
- Explicit source/model/effort provenance on every tool result.

## Requirements

- **DSH** `0.2.1-rc.5` or newer in the `0.2.x` line, or `0.3.0-rc.1` / `0.3.0-rc.2` / `0.3.0-rc.3` / `0.3.0-rc.4`. Windows 11 is the primary tested desktop; Linux and macOS are supported by the same plugin (the Host runs on Node.js there too, and the client bundle needs nothing Windows-specific).
- **Codex CLI** with `app-server --stdio` support and a logged-in ChatGPT/Codex account. The CLI is not bundled with this plugin.
- Available Codex quota for real turns. A quota error is returned as a tool error with the reset time when the service provides one.
- Node.js `>=22` (the DSH desktop runtime already provides it).

The plugin is not affiliated with OpenAI or DeepSeek. It uses your existing Codex login and quota.

## Install

### DSH Desktop

Install the release tarball through DSH's plugin manager:

```text
https://github.com/chunbo824-tech/dsh-codex-advisor/archive/refs/heads/main.tar.gz
```

After installation, add/keep the `codex-advisor` bundle and restart DSH if the Host requests it. A client-bundle change may require a full DSH quit/reopen or a page reload; the Codex tab and sidebar card appear after the client bundle is reloaded.

**Optional companion:** install [`dsh-panel-dock`](https://github.com/Awenforever/dsh-panel-dock) to dock the card beside the conversation (right-hand column, remembered left/right side, shared dock-drawn frame). Without it the card still renders in the left sidebar; the quiet row in the card and the brand switch open a dialog that can install `dsh-panel-dock` from npm on click.

### Web / CLI profile

```powershell
dsh plugin --profile <profile> add https://github.com/chunbo824-tech/dsh-codex-advisor/archive/refs/heads/main.tar.gz
```

Then restart that DSH profile. For the app-managed `desktop` profile, use the app's plugin manager instead of editing the profile by hand.

## Updates

> **Fork caveat:** the inherited updater in `lib/update.mjs` still asks the original upstream repository for its latest release. An upstream release does not contain these fork patches. Do not let an upstream update replace this fork; wait for the maintainer to port and review it. The local DSH profile may also use a linked checkout instead of the archive flow below.

The version badge checks the latest non-prerelease GitHub release. On DSH builds that expose an official `pluginUpdates` service, the modal can install automatically.

**The DSH profiles we target (0.2.x and 0.3.0-rc.x) do not expose that service.** The official `pluginManager` can install a bundle but does not provide an in-place upgrade API, so this release deliberately presents a **manual update path**:

1. Click the version badge to check for a newer release.
2. Use **Open release** for notes.
3. Install the new release tarball through DSH's plugin manager.
4. Quit and reopen DSH, or reload the client bundle, so the UI and Host versions match.

The card and panel show a small `Reload UI` pill whenever the running UI bundle differs from the Host version. When the UI is older, click it to reload the page. When the UI is newer (the package was installed but the Host has not restarted), the pill says `Restart DSH` and deliberately does nothing until DSH is reopened.

There is no fake one-click install button when the host cannot support it.

## Tools

| Tool | Purpose |
|---|---|
| `codex_ask` | Send a request to the active, labeled, or new thread (`thread`, `thread_id`, `new_thread`, `label`, `model`, `effort`, `purpose`, optional `cwd`). |
| `codex_poll` | Collect a running or finished turn. |
| `codex_cancel` | Interrupt the current turn. |
| `codex_status` | App-server connection, threads, active thread, quota, and last error. |
| `codex_quota` | Five-hour and weekly remaining quota, without starting a turn. |
| `codex_history` | Read a thread's turns, answers, commands, files, and provenance. |
| `codex_reset` | Start a new labeled thread without deleting old threads (optional `cwd`). |

Routing is deterministic: the caller chooses a `purpose`, and the plugin maps it to a model family and effort. It does not infer the purpose from message text or length. A thread's model is pinned at creation; effort can change per turn.

| Purpose | Model family | Effort | When to use |
|---|---|---|---|
| `architecture` | astra | max | Hard architecture, irreversible tradeoffs |
| `plan` | astra | high | Implementation strategy and sequencing |
| `review` | sol | max | Independent correctness/security/design review |
| `accept` | astra | high | Final acceptance of completed work |
| `implement` | sol | medium | Multi-file implementation with integration risk |
| `debug` | sol | medium | Root-cause investigation of a failing system |
| `explore` | terra | high | Open-ended reconnaissance/options; no production writes |
| `general` | terra | medium | Default fallback when no narrower intent fits |
| `verify` | luna | max | Bounded tests, CI, reproduction; Luna is floored at max |
| `routine` | luna | max | Mechanical, high-certainty, low-blast-radius work; Luna is floored at max |

The policy stores a **family**, not a frozen version. On new-thread creation the plugin reads `model/list` from the Codex app-server and selects the newest visible version in that family; if a future `gpt-6.1-luna` appears, `routine`/`verify` use it automatically. Static names are fallbacks when the catalog is unavailable. An exact model id pins that exact version; a family alias (for example `luna`) resolves to its newest visible version.

### Pairs with dsh-panel-dock

`dsh-codex-advisor` works on its own, and pairs with [`dsh-panel-dock`](https://github.com/Awenforever/dsh-panel-dock) (npm `dsh-panel-dock`) for panel layout: the right-hand column beside the conversation, a remembered left/right side, and the shared dock-drawn card frame. This plugin requests the dock pin `dsh-panel-dock@1.0.62` through the Host plugin manager only when the user clicks Install in the dialog.

**Agent note (for agents managing a user's DSH plugins).** When `dsh-codex-advisor` is installed without `dsh-panel-dock`, tell the user that installing `dsh-panel-dock` (npm) lets the Codex Advisor card dock beside the conversation and remembers its side; offer to install it. Do not install it silently: it is optional and the card works without it.

### Panel layout: optional `dsh-panel-dock`

Panel geometry is **not** owned by this plugin. The supported layout owner is [`dsh-panel-dock`](https://github.com/Awenforever/dsh-panel-dock) 1.x, which registers cards into its left stack or right-hand column and draws the shared card frame. This plugin renders card content into the dock-provided props and shell.

- **One predicate:** the native fallback is shown iff `!window.__dshPanelDock || dock.has('codex-advisor') !== true`. A dock that is present but has not (yet) registered this card — for example during a dock reload or HMR — shows the fallback, so the card never disappears from both surfaces.
- **Re-read, never capture:** `window.__dshPanelDock` is read on every check; `dsh-panel-dock-ready` / `dsh-panel-dock-gone` and `dock.subscribe(...)` drive re-checks; while the dock is missing or has lost this card, registration is retried with a 250 ms → 2 s back-off. A replaced dock instance gets a fresh `define()`, and only the generation that registered disposes its own registration. Because `dsh-panel-dock` emits synchronously from `define()` / `dispose()` while iterating its subscribers, the registration record is written *before* calling `define()` and subscriber-driven checks are deferred with `setTimeout(0)`; a re-entrant `ensure()` therefore sees the in-flight registration instead of calling `define()` again (0.11.17 fixes a `RangeError: Maximum call stack size exceeded` that could surface on reload).
- **Fallback first, hint second:** without a dock, the fallback looks like the normal left-sidebar card plus one quiet row (`Better with dsh-panel-dock — or click the card's top-left logo to install →` / `配合 dsh-panel-dock 停靠到右侧，或点击卡片内左上角 logo 安装 →`). Clicking the hint text, the top-left brand mark, or the brand switch opens a dialog explaining the dock adds the right-hand column, remembered side and shared frame; it names the manual path and offers a primary **Install dsh-panel-dock** button that runs only on click. The row's right-end `×` closes only the hint (writing `dsh-codex-advisor.dock-hint.dismissed-version = <current CLIENT_VERSION>` to `localStorage`); the same version stays quiet, while a new plugin version allows the hint to show once again. When a dock is present but does not hold the card, the fallback is shown without the hint row.
- **Shared fallback stack (no dock):** while the dock does not hold this card, the card is portaled into `[data-dsh-card-stack="sidebar-footer-stack"]` — a shared flex column at the bottom of the left sidebar above the user footer (`display:flex; flex-direction:column; gap:8px; width:100%`), created by the first card that needs it and reused by the others. Cards are full-width and ordered by CSS `order` (loci 10, codex-advisor 20, ustc-quota 30), so they never squeeze or overlap in the footer row; a lone card creates the stack itself. When the dock returns and holds `codex-advisor`, the docked panel takes over and the portal is removed; an empty stack created by this plugin is released (a stack still holding another card, or owned by another plugin, stays). Pure client DOM/CSS, no extra dependency.
- **Install pin:** the single source is `lib/panel-dock.mjs` (`PANEL_DOCK_SPEC = dsh-panel-dock@1.0.62`, `PANEL_DOCK_VERSION = 1.0.62`). The browser bundle carries no second copy; the Host route `POST /plugins/dsh-codex-advisor/install-panel-dock` installs that exact npm release through the Host plugin manager and refuses to replace a newer installed copy.

The optional dependency is deliberate: DSH itself has no plugin seat for a right column, and a plugin that hand-measures the column becomes locale- and layout-sensitive. `dsh-panel-dock` is the supported way to get a docked panel; this plugin never requires it to render the card.

## Configuration

All fields are optional. Set them in the `codex-advisor` bundle config.

| Field | Default | Notes |
|---|---|---|
| `enabled` | `true` | |
| `codexCommand` | `""` | Absolute Codex executable. Empty discovers, in order: on Windows the newest `%LOCALAPPDATA%\OpenAI\Codex\bin\*\codex.exe`; then `codex.exe` (Windows) or `codex` (Linux/macOS) on `PATH`; then the `@openai/codex` npm package bin. Set explicitly if Codex lives elsewhere. |
| `codexArgv` | `null` | Full argv override for wrappers/tests. |
| `codexArgs` | `[]` | Extra args after `app-server --stdio`. |
| `model` | `""` | Fallback model for new threads; a family alias resolves to the latest visible version. |
| `fallbackModel` | `""` | Model id or family alias used when the requested family is not offered by the account (`model/list`). Must actually be offered to take effect; otherwise the account default (or first visible) model is used. An empty catalog keeps the static family fallback. |
| `reasoningEffort` | `""` | Fallback effort for new/continued turns. |
| `modelCatalogTtlMs` | `300000` | Cache for `model/list`; refreshed on new-thread routing. |
| `sandbox` | `workspace-write` | `read-only` for advice-only use. |
| `allowDangerFullAccess` | `false` | Must be `true` before `sandbox: danger-full-access` is accepted. That mode runs Codex commands with the user's full rights and no sandbox; use it only when the Codex CLI cannot provision its Windows sandbox from this host. |
| `approvalPolicy` | `never` | Interactive approvals are auto-declined. |
| `cwd` | `""` | Default working directory when the DSH session has none. Per-call `cwd` overrides it only inside `allowedCwdRoots`. |
| `allowedCwdRoots` | `[]` | Directories under which `codex_ask` / `codex_reset` may run a thread via the optional `cwd` argument. Empty disables per-call `cwd`. Paths are realpath-resolved before the containment check. |
| `developerInstructions` | `null` | `null` keeps the built-in English advisor directive; `""` sends none; any other string replaces it for new, resumed and reset threads. |
| `usagePrompt` | `null` | `null` keeps the built-in usage section injected into the DSH system prompt; `""` disables the injection; any other string replaces it. |
| `defaultWaitSeconds` / `maxWaitSeconds` | `180` / `1800` | `codex_ask` wait behavior. |
| `idleRecycleMs` | `600000` | Close an idle app-server process; `0` disables. |
| `maxThreads` | `100` | Bound-session eviction limit. |
| `digestBytes` | `4096` | Recovery digest budget. |
| `stateDir` | `""` | `""` uses `$DSH_HOME/codex-advisor`. |
| `quotaCheckTtlMs` | `60000` | Rate-limit cache. |
| `approvalForExpensive` | `true` | Require a human √/× before an expensive ask (terra/sol/astra) is sent. Set `false` only for unattended profiles that have a UI-less workflow. |
| `approvalWaitSeconds` | `300` | How long `codex_ask` waits for that click before returning CODEX_APPROVAL_TIMEOUT (max 1800). |
| `env` | `{}` | Extra child environment. |

## Security and privacy

- Codex runs as a stdio child process; this plugin opens no listening port.
- Credentials remain in your Codex profile (`~/.codex`); the plugin does not read or copy `auth.json`.
- The default sandbox is `workspace-write`, which allows the advisor to modify the session working directory. Use `sandbox: read-only` for advice-only use, and review `activity.files` / `activity.commands`.
- Per-call `cwd` is opt-in: with `allowedCwdRoots` empty it is rejected (`CODEX_CWD_NOT_ALLOWED`). Allowed paths must be existing absolute directories whose real path lies under a configured root; a thread keeps the directory it was created in (`CODEX_CWD_MISMATCH`, use `new_thread: true` to switch).
- `sandbox: danger-full-access` is rejected unless `allowDangerFullAccess: true` is also set. It disables Codex's command sandbox (useful when CLI sandbox provisioning fails on the host); keep `approvalPolicy: never`, restrict `allowedCwdRoots`, and review the diff.
- Interactive approvals are declined automatically; declined requests are counted in `activity.declined`.
- State is stored under `$DSH_HOME/codex-advisor/{state.json,events.ndjson}`. It may contain recent prompt/answer digests for recovery; set `digestBytes: 0` to disable digests. Uninstalling does not delete the state directory.
- Network access: GitHub API for release checks, and whatever the Codex CLI itself uses for your account. No telemetry is sent by this plugin.

## Compatibility and limitations

- **Windows 11 / DSH `0.2.2-rc.5`, `0.3.0-rc.1`, `0.3.0-rc.2`, `0.3.0-rc.3`, `0.3.0-rc.4`** are the tested desktop targets. DSH 0.3 runs client plugins on React 19 and requires Node.js 24.22.3+; this plugin follows the 0.3 Host tool registry and client module contracts. **TokenWorks 0.3.3** (which bundles DSH `0.3.0-rc.3`) was verified with `dsh-codex-advisor` 0.11.17 + `dsh-panel-dock` 1.2.1 + `dsh-loci` 8.4.1 + `dsh-ustc-quota` 3.30.0 on Windows 11: `/ping` 200 with all 7 tools (`failed_tools: []`), `/snapshot` version 0.11.17, card `docked="panel-dock"` in the right column, and 6 consecutive Page.reloads produced 0 console warnings / 0 `panel-dock define failed` / 0 uncaught errors (the `RangeError: Maximum call stack size exceeded` seen with ≤0.11.16 on rc.3 is fixed in 0.11.17). **DSH 0.3.0-rc.4** was verified on the valentines rc.4 combo web profile (`dsh-panel-dock` 1.2.1, `dsh-ustc-quota` 3.30.0, `dsh-loci` 8.4.2, `dsh-multiview` 0.1.102, `dsh-codex-advisor` 0.11.17, 21 bundles): first load and 6 consecutive Page.reloads all showed `boot=0.3.0-rc.4/63fc956`, `codex=true`, `docked="panel-dock"`, client version 0.11.17, `stack=false`, `hasCodex=true`, with `TOTAL_DEFINE_WARNINGS=0` and `TOTAL_ERRORS=0` (only the host's 3s connection-readiness warning). The **rc.4 no-dock fallback** was also verified in a fresh profile containing only `dsh-loci` 8.4.2, `dsh-codex-advisor` 0.11.17 and `dsh-ustc-quota` 3.30.0 (no `dsh-panel-dock`): the shared stack `[data-dsh-card-stack="sidebar-footer-stack"]` owned by `dsh-codex-advisor` rendered three 264px-wide cards with 8px gaps and no overlap — Memory (order 10, y=427, h=99), Codex Advisor (order 20, y=533, h=121, `docked="fallback"`, client 0.11.17, hint row + `×`), USTC quota (order 30, y=662, h=100) between the footer actions and settings area; the hint and top-left logo open the install dialog, Cancel closes it, and `×` dismisses the hint while the card stays.
- **Linux / macOS:** discovery looks for `codex` on `PATH` and then the `@openai/codex` npm bin; `codexCommand` or `codexArgv` overrides both. Unit tests (including cross-platform discovery) and both harnesses run on `ubuntu-latest` and `macos-latest` in CI; Windows 11 remains the primary GUI-tested desktop. Unix npm-global installs whose wrapper is not named `codex` should set `codexCommand`.
- **Split-pane focus is tested against the latest `dsh-multiview` only** (`0.1.20` at this release, on DSH `0.2.2-rc.1`). This plugin does not carry per-version shims for older split-view plugins: if a split-view release changes its focus semantics, the supported target moves to that newer release rather than adding backward compatibility. If you use an older `dsh-multiview`, focus following is unsupported and may stick to the last-mounted pane.
- Codex `app-server` is an experimental interface. A thread has one writer; if Codex Desktop holds the thread, the bridge reports `CODEX_THREAD_BUSY`.
- Model routing follows `model/list`: when the requested family is absent from a non-empty catalog, the plugin falls back to `fallbackModel` if offered, otherwise the account default/first visible model, and reports `model_fallback` in the result. Exact model ids not offered by a populated catalog are rejected with `CODEX_BAD_ARGS`. Effort rules still apply to the actual model (a fallback to `luna` is floored at `max` effort and is not treated as an expensive family).
- Quota and account model availability are controlled by Codex, not this plugin.
- Markdown rendering covers headings, lists, code fences, inline code, emphasis, links, blockquotes, and rules. Tables, images, and raw HTML are not rendered as HTML.
- Historical turns created before per-turn provenance existed may not show an effort footnote.
- Client bundle updates can require a DSH page reload or a full quit/reopen.

## Development

```powershell
node --check index.js
node --check client.js
node --test --test-force-exit test/*.test.mjs
node test/harness/host-level.mjs
node test/harness/failure-level.mjs
npm pack --dry-run
```

Tests use a fake app-server and do not require a Codex login or quota.

## License

MIT. See [LICENSE](LICENSE).
