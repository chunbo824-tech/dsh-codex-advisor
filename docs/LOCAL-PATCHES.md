# 本地补丁说明（fork 0.15.0；基于上游 main 4a46f0a / 上游版本 0.11.17）

本目录是 `chunbo824-tech/dsh-codex-advisor`，即 `Awenforever/dsh-codex-advisor` 的 fork，用于“上游发布新版本后，由 DSH 指挥本机 Codex 做移植”的流程。fork 自有版本从 **0.12.0** 起（package.json、Host `PLUGIN_VERSION`、客户端 `CLIENT_VERSION`、app-server `clientInfo.version` 保持一致）；上游基线版本是 `0.11.17`。补丁内容以本文与 git 历史为准。协议与工具用法同上游 README，以下只记录新增与变化。

## 背景

上游实现是一个会话级 Codex 顾问：一个 DSH 会话绑定一个 Codex 线程，线程工作目录取 DSH 会话工作目录或全局 `config.cwd`。接入发布→移植流程时有三处不匹配：

1. 候选工程在固定目录（如 `D:\评估\dsh-rp-card-mcp\.sync\candidates\<版本>\project`），而 DSH 会话工作区通常不是那里；上游没有每次调用指定 `cwd` 的参数。
2. 模型路由按 `astra/sol/terra/luna` 四个家族选模型，缺失时回退到写死的模型名。本机 Codex 账号的 `model/list` 只提供 luna 两档，默认 `general`/`implement` 等路由会落到账号并未提供的模型。
3. 每次新建/恢复线程都注入写死的英文“顾问”指令，并默认往 DSH 系统提示词里注入“Codex 是顾问”的用法说明，不能关闭或替换。

## 改动一：每次调用的 `cwd`（受允许目录约束）

- `codex_ask`、`codex_reset` 新增可选参数 `cwd`（绝对路径字符串）。
- 新增配置 `allowedCwdRoots: []`：
  - 为空：不接受 per-call `cwd`，返回 `CODEX_CWD_NOT_ALLOWED`（旧行为不变，仍用 DSH 会话工作目录 → `config.cwd` → 进程工作目录）。
  - 非空：`cwd` 先做 `realpath`（解析符号链接 / Windows junction），必须是已存在的目录，且真实路径等于某个允许根目录或位于其下（按路径段判断，`roots-other` 不属于 `roots`）。
- 线程绑定目录：新线程记录实际使用的目录；`codex_status` 的 `thread.cwd` 与 `threads[].cwd` 可见。
  - 继续已有线程时传入相同的 `cwd` 合法。
  - 传入不同目录返回 `CODEX_CWD_MISMATCH`，提示改用 `new_thread: true`；不会悄悄把线程换目录。
  - `codex_reset` 可带 `cwd` 直接在新目录开线程。
- 相关错误码：`CODEX_CWD_NOT_ALLOWED`（未配置允许根目录 / 越界）、`CODEX_CWD_INVALID`（非绝对路径 / 不存在 / 不是目录）、`CODEX_CWD_MISMATCH`（线程已绑定其他目录）。

## 改动二：按账号模型目录回退

适用于新建线程时选择模型（`codex_ask` 新建、`codex_reset`）：

1. 调用方显式给出 `model` 家族别名（如 `luna`/`sol`）或 `purpose` 指向的家族：优先取 `model/list` 中该家族最新的可见模型。
2. 目录非空但缺少该家族时，按顺序回退：
   - 配置 `fallbackModel`（精确 id 或家族别名），仅当目录里实际提供时生效；
   - 目录里 `isDefault: true` 的可见模型；
   - 第一个可见模型。
3. 目录为空或 `model/list` 不可得时，保留上游原有的静态回退（`gpt-6-astra` / `gpt-6.1-sol` / `gpt-6.1-terra` / `gpt-6-luna`）。
4. 显式精确 `model`：目录非空时必须是目录里的 id（含隐藏项）或家族别名，否则返回 `CODEX_BAD_ARGS`；目录不可得时才允许旧的静态名称。
5. 回退发生时结果里带 `model_fallback: { requested_family, resolved_model }`，并写入 `events.ndjson`（`model-family-fallback`）；文本渲染会多一行 `model fallback: requested <家族> family, using <模型>`。
6. 强度规则和费用闸门按**实际模型**判定：回退到 luna 时强度被抬到 `max`，且不触发昂贵的 terra/sol/astra 人工审批。`approvalForExpensive` 默认仍为 `true`；无人值守流程请在配置里设为 `false`。
7. `codex_status` 的 `routing.latest` 反映回退后的实际选择；`routing.catalog` 是目录原始 id 列表。

本机实测（Codex CLI 0.179.0，2026-12-21）：`model/list` 仅返回 `gpt-6-luna`、`gpt-5.6-luna`，因此需配置 `fallbackModel: luna` 或显式传 `model: luna` / `purpose: routine|verify`。

## 改动三：可配置的指令与用法提示

- `developerInstructions`（传给 Codex `thread/start` / `thread/resume` 的 `developerInstructions`）：
  - `null`（默认）：上游内置英文顾问指令（要求用英文回答）。
  - `""`：不发送该字段。
  - 其他字符串：原样作为线程的开发指令，作用于新建、恢复与 `codex_reset`。
- `usagePrompt`（注入 DSH 系统提示词的说明段）：
  - `null`（默认）：内置 `usageSectionText`，会按当前配置说明 `cwd` 是否启用、费用审批是否开启、模型回退行为。
  - `""`：不注入该段。
  - 其他字符串：原样注入。
- 注意：对已存在的线程，Codex 只在 `developerInstructions` 非空时更新；把配置从有值改为 `""` 后，恢复旧线程不会清除它已有的指令，需要新建线程。

## 改动四：显式允许无沙箱模式（本机实测所需）

本机实测发现：由 DSH Host 启动的 Codex CLI（0.179.0）在该 Windows 账户下无法创建沙箱进程——`workspace-write` 报 `CreateProcessWithLogonW failed: 5`（elevated / unelevated）或 `CreateProcessSecurityEnvironment failed (HRESULT = 0x80070005)`（mxc）；并且即使线程策略为 `danger-full-access`，Codex 命令仍以低完整性级别运行，只能写入带低完整性标签的 DSH 工作区目录（如 `D:\自动化写卡\测试\...`），无法写入 `D:\评估\...`。

- 新增配置 `allowDangerFullAccess`（默认 `false`）。只有它为 `true` 时 `sandbox: danger-full-access` 才通过校验并传给 `thread/start`；默认仍只允许 `read-only`/`workspace-write`。
- 该模式不提供命令沙箱，Codex 以当前用户权限运行；请配合 `approvalPolicy: never`、受限的 `allowedCwdRoots`、可信任务与 diff 审查使用。
- 内置用法说明会在该模式下显示对应警告。实机验证成功的组合：`codexCommand` 指向 PATH 的 Codex CLI 0.179.0、`sandbox: danger-full-access`、`allowDangerFullAccess: true`、cwd 位于低完整性可写的 DSH 工作区。

## 附带修复

- `lib/store.mjs` 的 `save()` 在 Windows 上遇到瞬时 `EPERM`/`EACCES`/`EBUSY` 时重试重命名（最多 6 次，线性退避），避免状态文件更新偶发失败。
- 上游 `test/manager.test.mjs` 中假 Codex 的状态文件与插件状态文件同名（均为 `state.json`），并行跑测试时在 Windows 上互相干扰；测试改为使用 `fake-state.json`。

## 面向发布→移植流程的配置示例

见 `docs/porting-release.example.yml`。要点：

- `allowedCwdRoots` 只放候选根目录（如 `D:\评估\dsh-rp-card-mcp\.sync\candidates`），不要放整个磁盘或用户目录。
- `fallbackModel: luna`（本机账号当前只提供 luna 家族）。
- `approvalForExpensive: false`（无人值守；如账号有昂贵模型且要人工确认，保持默认并有人在卡片上点 √）。
- `developerInstructions` 改成中文移植工人指令，要求完整报告落到候选目录的 `SYNC-REPORT.md`、对话只回简短摘要（回答过长时，回合结束后的 `codex_poll` 只能取到截断摘要）。
- `usagePrompt` 改成“派单/轮询/验收”说明，替换上游的顾问定位。
- 长任务连续调用 `codex_poll`（`wait_seconds` 不超过 600）接住完成瞬间；错过窗口后 `codex_poll` 只返回 `idle` 加不超过约 2048 字符的摘要。

## 改动五：可选自动续跑（0.12.0 引入；0.13.0 改为文件门控 + 新线程）

- 卡片下端新增一个 `role="switch"` 开关；右侧文字随开关在 **手动模式**（默认）和 **自动模式** 间切换。当前 DSH 会话内点击才会把 `enabled` POST 到 `/plugins/dsh-codex-advisor/auto`，属于用户显式授权；不是配置文件里的默认行为。
- 自动模式开启时，开关下方以主题错误红色显示：**“自动发送期间请勿关闭 Codex 或 DSH，不要关闭或切换代理。”**
- `auto_mode` 状态只存在当前 Host 进程、按 DSH 会话隔离。关闭或重载 DSH/插件后回到手动模式，未到期的定时器和旧的授权不保留。自动等待期间 `scheduleIdle` 不回收 Codex app-server，保证连接还在。
- **0.13.0（完整循环）**：额度失败只登记 `waiting_handoff`，不立即计时。必须等 `autoHandoffDir`（默认 `.codex-handoff`，配额包会传入其 `handoffDir`）下 `PROGRESS.md` 与 `CONTINUE.md` 都是失败后新写入的非空普通文件，通过 `autoHandoffReady()`（非符号链接、realpath 在 workspace 内、mtime 不早于失败时刻）后才计时。Advisor 每 2 秒检查一次。
- 有 `resetAt` 时等待到 **resetAt + 1 分钟**；无 `resetAt` 才回退到失败后 5 小时 01 分钟（18,060,000ms）。重复 poll / 重复 Hook 不会叠加计时器；`auto_mode` 状态新增 `waiting_handoff`，并带 `workspace/handoff_ready_at`。
- 到点后不再直接向旧线程发送，而是通过 DSH `sessionController.prompt` 唤醒授权 DSH 会话，让它调用 `codex_ask(new_thread:true)`（不传 per-call cwd，使用当前 DSH workspace）。`CONTINUE.md` 内容附在给 codex_ask 的 message 中。这样下一次额度失败仍会经过正常的 `tools/post-execute` 监听，从而可反复循环。旧额度耗尽线程不会复用。
- 自动授权是与当前 DSH 会话绑定且按 workspace 匹配的内存权限。`setAutoMode(key, true)` 从 `agents.get(key).session.header.cwd` 记录 workspace；外部 Codex Hook 事件可经 `noteExternalQuotaFailure()` 匹配同 workspace 的已授权会话。`setAutoMode` 初始 armed 状态即保留 workspace；正常 `markSuccess` 不再清 workspace。
- 自动唤醒只有一次；文件缺失、工作区不合法（DSH home）、DSH 没有回应等进入 `failed`，不自我循环。用户关闭再开可重试；关闭/重载 DSH 回到手动。等待文件/定时期间 `hasWaiting()` 为真，Advisor 暂停 app-server 闲置回收。
- `snapshot.auto_mode` 字段含 `enabled/state/due_at/failed_at/reset_at/workspace/handoff_ready_at/last_attempt_at/last_sent_at/last_error`；可选状态 `off/armed/waiting_handoff/waiting/sending/sent/failed`。设置接口只接受 JSON 布尔 `enabled` 和字符串 `session_id`。
- 新增 `test/auto.test.mjs` 9 项，全套 **89 项通过**（含外部 hook 事件 workspace 匹配、文件门控、reset+1m、唤醒新线程、失败不循环）。未用真实 Codex 额度验证新线程循环；到期路径用 fake app-server/sessionController 和可注入时钟测试。

## 改动六：新窗口交接合同 v1.0.0（0.14.0）

- 新增 `lib/handoff-contract.mjs`（与 quota v1.4.0 的 vendored 副本相同），`validateHandoffBundle()` 对 `PROGRESS.md` + `CONTINUE.md` + `MANIFEST.json` 三件套做确定性强校验：incident/workspace/failed_at/reset_at 绑定、项目目标/约束/权威输入 sha256、阶段/task 状态桶、证据/未验证/阻塞/next_step、必填标题顺序、占位符拒绝、文件 mtime 必须严格晚于 failed_at、Markdown 字节数和 SHA-256 必须匹配。详见 quota `docs/HANDOFF-CONTRACT.md` 及本仓库镜像。
- `AutoResume.noteFailure()` 生成稳定 `incident_id`（`inc-` + 24 hex）；`stateFor/pendingHandoffs` 提供它和 `handoff_validation`。外部 hook 事件可用 `noteExternalQuotaFailure(..., incidentId)` 绑定同一 ID。
- `checkAutoHandoffs()` 先过旧的 fresh-file 快检，再调用 validator；只有 `ok:true` 才 `markHandoffReady`，失败保留 `waiting_handoff` 并在 auto state 中带主错误码。`autoContinue()` 到点再次验证（`CODEX_AUTO_HANDOFF_INVALID`），任何校验失败都不会生成自动 `codex_ask`。`auto_mode.handoff_validation` 可供 UI 显示主错误码。
- Auto 提示更新为要求“续跑前已验证三件套”，`buildAutoResumeMessage` 仍读同一 `CONTINUE.md`。默认仍为手动，授权/计时仍仅内存。
- 全量 **90 项通过**（自动续跑 10 项；新增反例：仅两份旧文件 → `E_FILE_MISSING` 不 arm，篡改正文 → `E_HASH` 不 arm，修复后通过）。仍未用真实 Codex 额度循环验证。

## 测试

- 新增 `test/local-patch.test.mjs`（13 项）：cwd 默认禁用、允许目录内绑定、越界/同前缀兄弟目录/相对路径/不存在/文件/目录链接逃逸拒绝、换目录需新线程、`codex_reset` 的 `cwd`、模型回退顺序与 `model_fallback` 报告、不可用 `fallbackModel` 跳过、回退到 luna 不触发审批、`developerInstructions` 三态在 start/resume/reset 的行为、`usagePrompt` 三态与配置校验、`danger-full-access` 需显式开关并传给线程。
- 全量：`node --test --test-force-exit test/*.test.mjs` → 90 项通过（含 10 项自动续跑测试）。
- 未实测：真实 Codex 额度耗尽后的 5 小时等待与自动发送（会消耗额度）；自动模式到期发送只用 fake app-server + 可控时钟验证。真实 UI 开关/警告在实际 DSH 客户端刷新后的显示仍需按截图/宿主加载检查。

## 变更文件

- `lib/models.mjs`：目录回退辅助函数。
- `lib/manager.mjs`：`cwd` 解析与校验、模型选择与报告、可配置指令/提示、错误提示、工具 schema。
- `lib/store.mjs`：线程列表带 `cwd`；状态保存重命名重试。
- `index.js`：按 `usagePrompt` 决定是否注入用法段。
- `README.md`、`docs/LOCAL-PATCHES.md`、`docs/porting-release.example.yml`。
- `test/local-patch.test.mjs`、`test/manager.test.mjs`（仅测试状态文件名隔离）。


## 改动七：独立审查后的安全加固（0.15.0）

- HTTP 路由全部要求 DSH `connection.admit` 返回 owner principal，缺服务返回 503；移除桌面部署形态绕过、未认证 route 清除和 snapshot 的隐式 app-server spawn。
- 自动续跑恢复时用 `workingDirectory.get(session)` 重新确认当前 workspace 与已校验交接一致，并向 DSH 给出显式的已验证 `cwd`；自动失败绑定真实 thread cwd，处理 preflight 无 thread 的 cwd。
- 合同 validator 改用受限文件描述符读取，权威输入禁止中间链接/超限读取，返回同一读取快照的正文供唤醒 prompt 使用；严格 ISO 时间和 task bucket 去重。
- 详见 quota `docs/HANDOFF-CONTRACT.md`。独立审查仍有未闭环项；0.15.0 尚未重新通过审查。
