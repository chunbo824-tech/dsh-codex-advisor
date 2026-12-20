# 本地补丁说明（基于 dsh-codex-advisor v0.11.17 / commit 4a46f0a）

本目录是 `Awenforever/dsh-codex-advisor` 的本地分支，用于“上游发布新版本后，由 DSH 指挥本机 Codex 做移植”的流程。上游版本号保持 `0.11.17` 不变，补丁内容以本文与 git 工作区 diff 为准。协议与工具用法同上游 README，以下只记录新增与变化。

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

## 测试

- 新增 `test/local-patch.test.mjs`（13 项）：cwd 默认禁用、允许目录内绑定、越界/同前缀兄弟目录/相对路径/不存在/文件/目录链接逃逸拒绝、换目录需新线程、`codex_reset` 的 `cwd`、模型回退顺序与 `model_fallback` 报告、不可用 `fallbackModel` 跳过、回退到 luna 不触发审批、`developerInstructions` 三态在 start/resume/reset 的行为、`usagePrompt` 三态与配置校验、`danger-full-access` 需显式开关并传给线程。
- 全量：`node --test --test-force-exit test/*.test.mjs` → 80 项通过（原 67 项 + 新增 13 项）。
- 未实测：真实 Codex 回合（会消耗额度）、真实 DSH 桌面版安装后的 UI 与宿主加载。

## 变更文件

- `lib/models.mjs`：目录回退辅助函数。
- `lib/manager.mjs`：`cwd` 解析与校验、模型选择与报告、可配置指令/提示、错误提示、工具 schema。
- `lib/store.mjs`：线程列表带 `cwd`；状态保存重命名重试。
- `index.js`：按 `usagePrompt` 决定是否注入用法段。
- `README.md`、`docs/LOCAL-PATCHES.md`、`docs/porting-release.example.yml`。
- `test/local-patch.test.mjs`、`test/manager.test.mjs`（仅测试状态文件名隔离）。
