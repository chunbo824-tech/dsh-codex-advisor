# Codex quota handoff contract v1.0.0

Status: **normative and implemented** by `dsh-codex-quota-handoff` v1.4.0 and the bundled Advisor v0.14.0. Schema id: `dsh.codex.quota-handoff`, version `1.0.0`.

This contract closes the gap where a fresh, non-empty pair of Markdown files could arm automatic resume even though it was only a plugin test log rather than a usable project handoff. A handoff is now **three files plus a deterministic validation result**, not merely two files with a recent mtime.

It was drafted for this task in a NEW Codex window (`gpt-6.2-sol`, 2026-12-22), then reviewed by DSH before implementation. The Codex draft's principles were retained: separate identity, manifest, fresh incident binding, fixed Markdown structure, hash checks and fail-closed gating. The normative scope below is deliberately smaller: the review rejected claims of a persistent trusted project ledger, transaction/CAS receipts and semantic truth proofs, because the current plugin has none of those. This validator proves **shape, freshness, internal consistency, references and byte integrity**, not that prose is true. Those residual risks are stated explicitly below.

## 1. Files and limits

All paths are relative to the DSH-resolved workspace root and the fixed handoff directory (`handoffDir`, default `.codex-handoff`).

| File | Limit | Purpose |
| --- | ---: | --- |
| `PROGRESS.md` | 24,576 bytes | Human-readable current project state and evidence |
| `CONTINUE.md` | 12,288 bytes | Self-contained instruction for a NEW Codex window |
| `MANIFEST.json` | 12,288 bytes | Machine-readable identity, state and file hashes |

All three must be ordinary files (not symlinks/junctions) inside the real workspace; none may be empty. Files must be strict UTF-8 (no BOM, no U+FFFD), LF only, exactly one final LF, and must not contain NUL/control or bidi override characters. Text length also has minimum floors: PROGRESS ≥ 800 characters and CONTINUE ≥ 300 characters.

A missing third file is `E_FILE_MISSING`. A two-file old handoff is not qualified.

## 2. Incident identity

The quota reminder/template supplies the incident identity for the current failure. `MANIFEST.json` must use the same values:

```json
{
  "schema": "dsh.codex.quota-handoff",
  "version": "1.0.0",
  "incident": {
    "id": "inc-<24 hex>",
    "failed_at": "2026-12-22T14:20:00.000Z",
    "reset_at": "2026-12-22T18:29:18.000Z"
  },
  "workspace": "D:\\path\\to\\project",
  "generated_at": "2026-12-22T14:21:03.000Z"
}
```

- `failed_at` must be at or before `generated_at`; `generated_at` must not be in the future; `reset_at` is either null or an ISO time no earlier than `failed_at`.
- All three file mtimes must be **strictly newer than this incident's `failed_at`**. Old files from an earlier incident do not qualify. On coarse filesystems, wait for a new clock tick and rewrite; equal timestamps are rejected.
- Advisor's automatic path requires an exact match with its in-memory incident id, `failed_at` and `reset_at`. Manual validation uses the session's `lastIncident`; mismatches are `E_INCIDENT_MISMATCH`.
- The external Codex hook path uses the spool event id as `incident.id` and `event.observed_at` as `failed_at`. The review keeps this deterministic identity rather than inventing a random UUID. It is an observation identity, not an authorization token.

## 3. MANIFEST.json required shape

Additional top-level fields beyond the required ones are allowed; a hand-built JSON file is acceptable only if it passes the validator. A template is available through `quota_handoff_template`.

Required fields beyond the identity block above:

```json
{
  "project": {
    "name": "project name",
    "goal": "the concrete outcome the project must deliver (>= 20 chars)",
    "constraints": ["non-empty constraint", "hard prohibition / boundary"],
    "authoritative_inputs": [
      { "path": "docs/authority.md", "role": "current authoritative specification", "sha256": "<64 lowercase hex>" }
    ]
  },
  "phase": { "id": "phase-1", "summary": "where the project is now and why (>= 20 chars)" },
  "tasks": {
    "source": "dev/tasks.json", "as_of": "2026-12-22T14:00:00.000Z", "total": 19,
    "accepted": ["T1 verified item"], "in_progress": ["T2 doing item"],
    "rework": ["R1 return item"], "blocked": ["B1 blocker"], "not_started": ["N1 not started"]
  },
  "changes": ["path — what changed, or explicit none"],
  "tests": ["command → result, or explicit not run"],
  "verified": [{ "claim": "what was observed", "evidence": "file / command / output location" }],
  "unverified": [{ "item": "what is not known", "reason": "why it is not verified" }],
  "blockers": ["open blocker or decision; [] if confirmed none"],
  "next_step": { "id": "N1", "text": "one exact executable next action (>= 20 chars)" },
  "files": {
    "progress": { "path": "PROGRESS.md", "bytes": 3200, "sha256": "<64 lowercase hex>" },
    "continue": { "path": "CONTINUE.md", "bytes": 1800, "sha256": "<64 lowercase hex>" }
  }
}
```

Rules checked mechanically:

- `project.constraints` has at least one non-empty item; `project.authoritative_inputs` has at least one entry whose relative path is an existing ordinary file in the workspace. Its `sha256` must equal the current file bytes exactly. Its `role` must be non-empty. This makes the cited authority version concrete and catches later edits.
- `tasks.source` is an existing workspace-relative file; `tasks.total` is a positive integer and must equal the sum of the five status arrays; each bucket contains non-empty strings. A status bucket may honestly be `[]`; the complete ledger must still add up.
- `verified[].claim/evidence`, `unverified[].item/reason`, and every `blockers` item are non-empty. Evidence must be concrete and observed; use `unverified` with a reason instead of inventing success. Empty `verified` is allowed for an honest untouched start.
- `next_step.text` must occur verbatim in **both** Markdown files. It is the actionable bridge between the manifest and the opening instruction.
- Template markers matching `@@...@@`, or whole-value placeholders (`TODO`, `TBD`, `FIXME`, `N/A`, `UNKNOWN`, `待补` etc.), are rejected. `UNKNOWN` is accepted only as a domain status in phase/task evidence prose, not as a required field's filler value.
- `files.progress/continue` must name `PROGRESS.md`/`CONTINUE.md` respectively, have the actual UTF-8 byte count, and a SHA-256 of the raw file bytes after the final edit. A prose edit without recomputing the manifest is `E_HASH`.

Example manifest line:

```json
"files": {
  "progress": { "path": "PROGRESS.md", "bytes": 3456, "sha256": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef" },
  "continue": { "path": "CONTINUE.md", "bytes": 1780, "sha256": "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789" }
}
```

## 4. Required Markdown headings (exact, in this order)

`PROGRESS.md`:

1. `## 项目目标与边界`
2. `## 权威输入`
3. `## 当前阶段与任务状态`
4. `## 已验证与证据`
5. `## 变更文件`
6. `## 测试与未验证`
7. `## 阻塞与下一步`

`CONTINUE.md`:

1. `## 开工定位`
2. `## 当前任务`
3. `## 约束和授权`
4. `## 第一步`
5. `## 不要做`

Every required section must be non-empty. `CONTINUE.md` must contain the resolved absolute workspace path and `PROGRESS.md`, and the exact `next_step.text`. The purpose is that a new Codex window can read `CONTINUE.md` and `PROGRESS.md` without first rereading an old long chat.

This is still a content/contract gate, not a semantic evaluator: a malicious or hallucinating writer could put false claims in a structurally valid bundle. The writer is instructed to use only observed evidence, mark unknowns honestly, and not invent tests. For high-stakes work, user/independent review of the content remains required. The validator cannot determine whether e.g. "project goal" matches an unstated user intent.

## 5. Error codes

The validator returns `{ok, primary_code, errors:[{code,path,message,fix}], checked_at, expected_enforced}`. `ok` is true only with zero errors. Key codes (all start `E_`):

- `E_WORKSPACE`, `E_PATH_UNSAFE`, `E_FILE_MISSING`, `E_FILE_TYPE`, `E_EMPTY`, `E_TOO_LARGE`, `E_READ`, `E_IO_UNSTABLE`
- `E_ENCODING`, `E_JSON`, `E_SCHEMA`, `E_FIELD`, `E_PLACEHOLDER`
- `E_TIME`, `E_MTIME`, `E_INCIDENT_MISMATCH`, `E_PROJECT`
- `E_HASH`, `E_INPUT_MISSING`, `E_INPUT_HASH`
- `E_HEADINGS`, `E_TOO_SHORT`, `E_CROSS_FILE`

`quota_handoff_validate` includes the full list and a fix hint for every item. `quota_handoff_status` reports `handoffContract.validation` for the current session's last incident, so an unvalidated file is visibly `null` (unchecked), not "qualified". A validation failure leaves auto mode in `waiting_handoff`; no timer is armed. The timer is revalidated at due time; invalid → no automatic `codex_ask`.

## 6. Generation workflow (manual and external Hook entry)

1. After a quota failure the reminder includes the `incident_id`. In an external Codex→DSH event the writer prompt contains the same id and manifest path.
2. DSH calls `quota_handoff_template` for the current incident. It returns the incident-specific manifest skeleton and the two Markdown templates. Do not invent fields that the template lists for current state; fill from real records.
3. DSH writes all three files. Authoritative input paths must be real workspace-relative files with current SHA-256. Compute file byte counts and SHA-256 after final edits. `generated_at` is the real UTC generation time.
4. DSH calls `quota_handoff_validate` and fixes every error. Report both absolute Markdown paths and manifest path plus the actual validation result. `ok:false` is **not qualified** and must not be described as sent/ready.
5. Manual mode: the user decides whether to open a new Codex window with the validated `CONTINUE.md`. The plugin never auto-sends in manual mode.
6. Automatic mode: the Advisor's `checkAutoHandoffs()` runs the same contract validator only after freshness prerequisites, and `autoContinue()` revalidates before prompting the authorized DSH session to call `codex_ask(new_thread:true)`. Failure produces a visible `handoff_validation` code and no timer. After a successful new turn, or after a new quota failure, the incident state is re-bound and all three files must be regenerated for the new incident.

The template is deterministic but **not** a fake completion: it contains `@@填写:...@@` placeholders and will fail validation until filled with real project-specific content. This is by design.

## 7. Review notes on the Codex proposal

- **Accepted**: three-file bundle; incident/workspace/failed/reset binding; exact manifest identity; file hashes and byte counts; fresh mtimes; explicit project goal/constraints/inputs/tasks/evidence/next-step; placeholders rejected; generation via template; validation before arm; revalidation before wake; prompts for manual and Hook paths; explicit warnings that machine checks cannot prove semantic truth.
- **Not implemented in v1.0.0** (reviewed out): persistent trusted control database, atomic submit with commit receipts, per-attempt UUID normalization, single-workspace leases, CAS/acceptance tokens, evidence receipt services, automatic project-ledger reconciliation, full authorization policy engine, and "review required" workflow from the large Codex draft. These require a control plane this DSH plugin does not have. They remain possible future hardening; they are not silently claimed here.
- The review also renamed the adapter's manifest hash from a DSH receipt to the actual current-file hash check, because there is no separate receipt service in v1.0.0. `quota_handoff_validate` is synchronous relative to a snapshot of file reads, but this is not a transactional filesystem guarantee.
