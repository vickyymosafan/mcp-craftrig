# Craftrig

> Autonomous Multi-Agent Engineering, Zero-Token Deterministic QA, File-Sync Protection, and Quality Governance Rig for AI Coding Agents.

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Author: vickymosafan](https://img.shields.io/badge/Author-vickymosafan-blueviolet.svg)](https://github.com/vickymosafan)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.12.0-brightgreen.svg)](package.json)
[![TypeScript](https://img.shields.io/badge/TypeScript-Strict-blue.svg)](tsconfig.json)
[![MCP Protocol](https://img.shields.io/badge/MCP-SDK%20v2%20%7C%2039%20Tools-purple.svg)](https://modelcontextprotocol.io)
[![Agent Skills](https://img.shields.io/badge/Skills-23%20Portable-indigo.svg)](.agent/skills/)
[![Test Suite](https://img.shields.io/badge/Tests-124%2F124%20PASS-success.svg)](tests/)

**Craftrig** is an open-source Model Context Protocol (MCP) server engineered to orchestrate multi-agent coding workflows with **Clean Architecture**, **Blueprint Architect interviews**, **token-efficient multi-phase DAG autopilot**, **case-insensitive file ownership locks with SHA-256 drift detection**, **automated localhost Playwright QA**, **mandatory final file-sync audits**, and **Conventional Commits 1.0.0 generation (without pushing)**.

> **How Craftrig works under the hood:** Craftrig does **not** run hidden LLM sessions or vector/RRF RAG pipelines. It is a **deterministic control, state, and verification layer**—using rule/regex skill routing, Kahn's algorithm + reverse topological DP for critical-path scheduling, lean SQLite WAL persistence, and Playwright/axe-core browser verification—while your MCP host (Antigravity, Claude Code, Cursor, VS Code Copilot, Windsurf) owns the LLM loop and native subagent spawning.

---

## 🏛️ End-to-End Architecture & Execution Flow

```mermaid
flowchart TD
    User([User Idea or Markdown Blueprint]) --> Choice{Has Full Blueprint?}

    Choice -->|No| Interview[Blueprint Architect Interview<br/>craftrig_start_blueprint_interview<br/>craftrig_answer_blueprint_questions]
    Interview --> Linter[Blueprint Linter & REQ-ID Compiler<br/>blueprint.md + blueprint.json]
    Linter --> Ingest
    Choice -->|Yes| Ingest[Compile Multi-Phase DAG<br/>craftrig_ingest_blueprint]

    Ingest --> Router[Deterministic Skill Router & Effort Scaler<br/>1 primarySkill per task + skipped-skill telemetry]
    Router --> Loop[Autopilot Control Loop<br/>craftrig_autopilot_next / autopilot_resume]

    Loop -->|state: dispatch| Claim[Atomic Batch Claim & File Locks<br/>craftrig_claim_ready_batch<br/>Case-Insensitive Paths + SHA-256 Baselines]
    Claim --> PreEdit[Pre-Edit Conflict Guard<br/>craftrig_check_file_sync]
    PreEdit --> Subagents[Parallel Host Subagents<br/>Compact 2500-token Task Packets]
    Subagents --> Complete[craftrig_complete_task<br/>Structured Handoff + Evidence IDs]
    Complete --> Loop

    Loop -->|state: verify| DetQA[Zero-Token Deterministic QA<br/>localhost_ensure_dev_server<br/>localhost_inspect_responsive 13 viewports<br/>localhost_audit_visual_a11y light/dark + axe + WebGL<br/>localhost_run_interaction_scenario]
    DetQA -->|PASS| Gate
    DetQA -->|FAIL| Repair[state: repair<br/>Spawn 1 Targeted Repair Subagent<br/>within Repair Budget]
    Repair --> Loop

    Loop -->|state: needs_human| Human[Human Approval / Escalation<br/>Phase-Gate or Exhausted Repair Budget]
    Human --> Loop

    Loop -->|state: done| Gate{Anti-Gaming Quality Gate<br/>craftrig_evaluate_quality_gate}
    Gate -->|BLOCKED| Loop
    Gate -->|PASS| FinalOut[Auto Final Output Bundle<br/>1. fileSyncAudit: Verified Disk SHA-256 + Stale-Tab Warning<br/>2. Conventional Commits 1.0.0 Message - NO PUSH<br/>3. Optional craftrig_archive_plan Brotli Archive]
```

---

## 🔄 Detailed Operating Workflows

### Workflow 1: Full-Project Blueprint Autopilot *(Recommended)*

Designed for complete multi-phase builds from an initial idea or full specification without stopping prematurely after Phase 1:

1. **Adaptive Requirements Intake (when no blueprint exists):**
   - Call `craftrig_start_blueprint_interview` (default `mode: "deep"`). Craftrig first scans the workspace via `WorkspaceRepoScanner` to pre-fill detected framework, router, Tailwind, Three.js, motion, database, auth, dark mode, and existing routes.
   - Relay 2–4 adaptive questions per round to the user and submit answers with `craftrig_answer_blueprint_questions`.
   - The built-in **Blueprint Linter** checks for contradictions (e.g. static site + auth) and unmeasurable criteria, then writes `.craftrig/blueprints/<id>.md` and `.json` with `REQ-001..N` traceability IDs.
2. **Multi-Phase DAG Compilation (`craftrig_ingest_blueprint`):**
   - Compiles **all phases** into a persistent DAG using Kahn's algorithm and reverse topological dynamic programming.
   - Routes only required skills via deterministic domain/regex rules, explicitly recording skipped skills (`telemetry.skillsSkipped`) and assigning each task an `executionMode` (`tool`, `inline`, or `subagent`), `modelTier` (`deep`, `standard`, `fast`), and 1 Tier-1 `primarySkill`.
3. **Iterative Autopilot Execution (`craftrig_autopilot_next`):**
   - **`state: "verify"` (Zero-Token Checks First):** Prioritizes deterministic CLI/MCP verification (`localhost_ensure_dev_server`, `localhost_inspect_responsive`, `localhost_audit_visual_a11y`, typecheck/build) **before** spawning any QA subagents.
   - **`state: "dispatch"`:** Selects a disjoint wave respecting `CRAFTRIG_MAX_PARALLEL_TASKS`, active `in_progress` file locks, repo-grounded `recommendedPaths`, and unscoped-task isolation. Emits compact `traceabilitySummary` (-67% wave tokens), native MCP SDK v2 `resource_link` blocks, and pre-compiled `subagentBrief` instructions. Claim via `craftrig_claim_ready_batch`, read barrier-aware `craftrig://plans/{planId}/tasks/{taskId}/packet` (with Phase 0 `sharedContracts` + disk-verified `verifiedExports`), and submit structured `handoff` (`summary`, `changedFiles` verified on disk, `contracts`, `decisions`, `testsRun`) to `craftrig_complete_task`.
   - **`state: "repair"`:** On `status: "failed"`, creates a single targeted 1-skill repair task targeting actual implementation files (not `evidence/*`) with structured `failureContext`, defect evidence details, and `priorRepairAttempts` anti-thrashing history.
   - **`state: "needs_human"`:** Pauses cleanly for phase-gate approval (`approvePhaseId`), when the repair budget is exhausted, or when a subagent reports `status: "blocked"` (`INSUFFICIENT_CONTEXT`) — escalating directly to the user with **0 repair budget consumed**.
   - **Crash / Session Recovery (`craftrig_autopilot_resume`):** Automatically reclaims expired agent leases and orphaned file locks, then resumes the active wave.
4. **`state: "done"` — Verified Final Output:**
   - Automatically evaluates the anti-gaming quality gate (`REQ-ID` traceability + evidence-backed checkpoints).
   - Automatically runs **`fileSyncAudit`** (verifies every modified file live on disk with SHA-256/size and warns against clicking **Overwrite** on stale/unsaved IDE tabs) and generates a **Conventional Commits 1.0.0** commit message (`noPush: true`).
   - Optionally call `craftrig_archive_plan` to Brotli-compress the plan to `.craftrig/archive/<planId>.json.br`, purge active SQLite rows, and run incremental vacuum.

### Workflow 2: Single-Request / Manual DAG Orchestration

1. Create a task graph via `craftrig_create_execution_plan` (and inspect critical path & bottlenecks anytime via `craftrig_get_plan_insights`).
2. Poll dependency-ready tasks via `craftrig_get_ready_tasks`, then claim with explicit workspace-relative `ownedPaths` (`craftrig_claim_task` or `craftrig_claim_ready_batch`).
3. Before editing shared or existing files, run `craftrig_check_file_sync` to confirm no lock collision or external on-disk SHA-256 drift.
4. Extend long-running claims with `craftrig_heartbeat_task`, record verifiable artifacts with `craftrig_record_evidence`, complete tasks via `craftrig_complete_task`, and mark checkpoints via `craftrig_update_quality_checkpoint`.
5. Any subsequent source edit should call `craftrig_invalidate_checkpoints` or `craftrig_reopen_task` so stale `PASS` results can never be reused.
6. Finalize via `craftrig_evaluate_quality_gate`: on `PASS`, Craftrig automatically returns `fileSyncAudit` + `conventionalCommit` (`noPush: true`).

### Workflow 3: Standalone Localhost Browser QA & Conflict-Free Save Loop

Even without creating an execution plan, you can use Craftrig directly for rapid local verification:

1. Start or reuse an allowlisted `dev`/`start`/`preview` script with `localhost_ensure_dev_server` and wait with `localhost_wait_for_ready`.
2. Discover same-origin routes with `localhost_discover_routes`.
3. Run Playwright checks via `SharedBrowserPool` (max 4 concurrent contexts, failures-only JPEG screenshots deduplicated by SHA-256, CDP traces on failure):
   - `localhost_inspect_responsive` (13 default viewport profiles, 320px–1920px, overflow, real Core Web Vitals LCP/CLS/TTFB/Long Tasks via `PerformanceObserver`, React/Next.js hydration mismatch, and console/network error checks)
   - `localhost_audit_visual_a11y` (dual-theme `light`/`dark`, `@axe-core/playwright` WCAG 2.2 AA, keyboard `Tab` & visible focus ring WCAG 2.1.2/2.4.7/2.4.11 audit, real CWV LCP/CLS, alpha-composited contrast, section polarity, typography, occlusion, target size, `prefers-reduced-motion`, zero-token UI content copy guard blocking "3D" words/sentences & placeholders, WebGL canvas/context-leak guard, `ariaSnapshot`, and automatic semantic regression diff against the previous run)
   - `localhost_run_interaction_scenario` (bounded non-destructive UI flow assertions)
4. Stop tracked dev servers via `localhost_stop_dev_server`. Every passing QA tool and `localhost_stop_dev_server` automatically emits **`fileSyncAudit`** + **`conventionalCommit`** (no push) alongside an explicit `[FINAL OUTPUT REQUIREMENT — AUTO FILE-SYNC AUDIT & NO PUSH]` notice block.

---

## ⚡ Core Superpowers & Architecture Guarantees

1. **Zero-Conflict File I/O & Stale-Tab Protection:**
   - **Serialized Atomic File Writer (`atomic-file-writer.ts`):** Per-path `AsyncMutex`, SHA-256 content-equality skip (zero unnecessary mtime/inode churn), Node.js 22 `flush: true` unique temp writes, and Windows `EPERM`/`EBUSY`/`EACCES` retry on `rename()`.
   - **Case-Insensitive Ownership Locking (`file-ownership.ts`):** Prevents Windows NTFS / macOS APFS case-variant lock collisions (e.g. `Navbar.tsx` vs `navbar.tsx`) and blocks overlapping parallel waves against active `in_progress` locks.
   - **Optimistic Concurrency Fingerprinting (`file-fingerprinter.ts` + `craftrig_check_file_sync`):** Captures on-disk SHA-256 + `mtimeMs` baselines when locking files and flags `drifted_on_disk` before edits.
   - **Auto Final File-Sync & Secret Audit (`final-file-sync-audit.ts` + `secret-scanner.ts`):** Automatically verifies updated files on disk (detects missing files, 0-byte truncations, unmerged git conflicts `UU`/`AA`/`DD`, drifted locks, and leaked API keys/tokens/private keys or tracked `.env` files with redacted findings) and emits clear recovery steps (*close stale tab with Don't Save or run `File: Revert File` — never Overwrite*).
2. **Mandatory Conventional Commits 1.0.0 Output (Never Pushes):**
   - Automatically formats `<type>(<scope>)[!]: <imperative description>` (`<= 72` chars) + structured body + `Refs:` / `BREAKING CHANGE:` footers across every final tool output, checklist, and `craftrig_prepare_commit_message` with `noPush: true`.
3. **Anti-Gaming Hard Quality Gate & Tamper-Evident Evidence:**
   - `PASS` checkpoints require valid plan-scoped `evidenceId`s with tamper-evident **SHA-256 artifact hashes** re-verified at gate evaluation, **independent verification enforcement** (blocks implementation authors from self-approving manual QA checkpoints while allowing zero-token deterministic tools), and real hard thresholds (`LCP <= 2500ms`, `CLS <= 0.1`, zero keyboard traps/missing focus rings, zero hydration mismatches, zero forbidden "3D"/placeholder UI copy, zero secret leaks, and no modified/missing artifacts).
   - **Bilingual Content Writing Skills (`content-writing-id` & `content-writing-en`):** Language-aware lazy routing loads Indonesian EYD V UX writing rules or English WCAG 2.2 plain-language rules on demand (progressive disclosure via `references/`) with strict zero-"3D"-copy enforcement.
   - Lean SQLite WAL backend (`node:sqlite`, 512 KB cache cap, bounded WAL, idle auto-close to 0 RAM) + 50 MB default LRU evidence quota (`blobs/<sha256>.jpg`) that protects active and `PASS` checkpoint artifacts.
4. **MCP SDK v2 Native Capabilities:**
   - All **39 tool names** strictly satisfy `^[a-zA-Z0-9_-]{1,50}$` with human-readable `title`, explicit `openWorldHint: false`, and built-in `ServerOptions.instructions` so every tool auto-enables cleanly in Antigravity (`mcp_craftrig_<tool>` `<= 64` chars) and all other MCP hosts.
   - Supports `logging` notifications (`ctx.mcpReq.log`), `notifications/progress`, request cancellation (`ctx.mcpReq.signal.aborted`), and interactive `completable()` autocomplete on prompt arguments and `craftrig://skills/{skillId}` resources.

### Clean Architecture Layers

| Layer | Directory | Responsibility |
| :--- | :--- | :--- |
| **Domain** | `src/domain/` | Entities, value objects, DAG validator, case-insensitive file ownership, Conventional Commit 1.0.0 builder, errors, ports (zero framework/FS imports). |
| **Application** | `src/application/` | Use cases: `TaskService`, `TaskPlanner`, `AutopilotService`, `BlueprintArchitectService`, `SkillRouter`, `commit-message-builder`, `final-file-sync-audit`. |
| **Infrastructure** | `src/infrastructure/` | Lean SQLite & JSON state repos, serialized atomic file writer, SHA-256 file fingerprinter, Playwright/axe/WebGL inspector, localhost dev-server supervisor, `execFile` git status reader, workspace security guard. |
| **Interfaces** | `src/interfaces/mcp/` | Zod v4 input validation/normalizers, 39 MCP tools, 7 read-only resources, 2 resource templates, 2 workflow prompts. |
| **Skills & Catalogs** | `.agent/skills/`, `catalogs/` | 21 portable Agent Skills, 70-module capability catalog, 19 agent roles, 36 design references, design options menu. |

---

## 🚀 Quickstart Tutorial

### 1. Prerequisites
- **Node.js**: `v22.12.0` or higher (uses native `node:sqlite`)
- **Package Manager**: `npm`, `pnpm`, `yarn`, or `bun`
- **Browser**: System Google Chrome or Playwright Chromium (`npx playwright install chromium`)

### 2. Installation & Full Verification
```bash
# Clone the repository
git clone https://github.com/vickyymosafan/mcp-craftrig.git craftrig
cd craftrig

# Install dependencies and Playwright browser (if Chrome is not installed)
npm install
npx playwright install chromium

# Run typecheck, build, all 88 tests, and catalog validation
npm run check
```

### 3. Optional: Sync Portable Skills to Other Hosts
Canonical skills live in `.agent/skills/`. To copy them for another host convention:
```bash
npm run skills:sync -- claude   # copies to .claude/skills
npm run skills:sync -- cursor   # copies to .cursor/skills
npm run skills:sync -- agents   # copies to .agents/skills
```

---

## 🔌 Connecting Craftrig to MCP Hosts

### A. Google Antigravity (`mcp_config.json`)
Add Craftrig to `~/.gemini/antigravity/mcp_config.json` (or `~/.gemini/config/mcp_config.json`):
```json
{
  "mcpServers": {
    "craftrig": {
      "command": "node",
      "args": [
        "d:/portfolio-project-2026/craftrig/dist/src/index.js"
      ],
      "env": {
        "CRAFTRIG_WORKSPACE_ROOT": "d:/your-target-project"
      }
    }
  }
}
```

### B. VS Code / GitHub Copilot (`.vscode/mcp.json`) & Cursor (`.cursor/mcp.json`)
```json
{
  "mcpServers": {
    "craftrig": {
      "command": "node",
      "args": [
        "d:/portfolio-project-2026/craftrig/dist/src/index.js"
      ],
      "env": {
        "CRAFTRIG_WORKSPACE_ROOT": "d:/your-target-project"
      }
    }
  }
}
```

### C. Claude Desktop & Claude Code CLI
```bash
claude mcp add craftrig -- node d:/portfolio-project-2026/craftrig/dist/src/index.js
```

### D. Recommended IDE Settings (Prevent Compare/Overwrite Save Conflicts)
Add to your target project's `.vscode/settings.json` (verified automatically by `craftrig_doctor`):
```json
{
  "files.autoSave": "afterDelay",
  "files.watcherExclude": {
    "**/.craftrig/**": true
  },
  "search.exclude": {
    "**/.craftrig/**": true
  }
}
```
> ⚠️ **Never** set `"files.saveConflictResolution": "overwriteFileOnDisk"` — it causes stale editor tabs to silently overwrite fresh agent edits on disk. If an unsaved tab conflicts with disk changes, close it with **Don't Save** or run `Ctrl+Shift+P` → **File: Revert File**.

---

## ⚙️ Environment Variables

| Variable | Default | Purpose |
| :--- | :--- | :--- |
| `CRAFTRIG_WORKSPACE_ROOT` | `process.cwd()` | Security boundary root for workspace files, locks, git audit, and dev servers. |
| `CRAFTRIG_STATE_DIR` | `.craftrig` | Workspace-relative directory for SQLite/JSON state, checklists, blueprints, evidence, and archives. |
| `CRAFTRIG_STATE_BACKEND` | `auto` | `auto` (SQLite when parallel > 1), `sqlite`, or `json`. |
| `CRAFTRIG_MAX_PARALLEL_TASKS` | `4` | Maximum concurrent subagents per wave (`1`–`16`). |
| `CRAFTRIG_MAX_REPAIR_ITERATIONS` | `5` | Repair loop budget before escalating to human review (`1`–`12`). |
| `CRAFTRIG_BROWSER_TIMEOUT_MS` | `20000` | Default Playwright navigation/inspection timeout in ms (`1000`–`120000`). |
| `CRAFTRIG_EVIDENCE_QUOTA_MB` | `50` | LRU evidence disk quota in MB (`5`–`2000`), protecting active & `PASS` checkpoint files. |
| `CRAFTRIG_SQLITE_IDLE_CLOSE_MS` | `30000` | Idle delay before WAL truncate + optimize + handle close (`1000`–`600000`). |

---

## 🛠️ Complete MCP Tools Reference (39 Tools)

### Blueprint Architect & Autopilot (5)
| Tool Name | Mode | Description |
| :--- | :--- | :--- |
| `craftrig_start_blueprint_interview` | Write | Scans repo context and starts an adaptive requirements interview (`quick` / `standard` / `deep`). |
| `craftrig_answer_blueprint_questions` | Write | Submits answers/defaults, runs Blueprint Linter, and compiles `blueprint.md` + `blueprint.json` with `REQ-ID`s. |
| `craftrig_ingest_blueprint` | Write | Compiles all blueprint phases into a multi-phase DAG with deterministic skill routing and returns Wave 1. |
| `craftrig_autopilot_next` | Write | Advances the autopilot loop (`verify` → `dispatch` → `repair` → `needs_human` → `done` with `fileSyncAudit` + Conventional Commit). |
| `craftrig_autopilot_resume` | Write | Recovers expired leases/locks after crash/restart and resumes the active phase and wave. |

### Planning & DAG Intelligence (4)
| Tool Name | Mode | Description |
| :--- | :--- | :--- |
| `craftrig_create_execution_plan` | Write | Generates a persistent task DAG with workstreams, roles, skills, modules, and quality checkpoints. |
| `craftrig_get_execution_plan` | Read | Reads a plan snapshot, all tasks, and quality checkpoint statuses. |
| `craftrig_get_plan_insights` | Read | Computes remaining critical path, bottlenecks, lock contention risk, and prioritized next actions. |
| `craftrig_get_ready_tasks` | Read | Auto-recovers expired leases and returns dependency-ready pending tasks sorted by downstream impact. |

### Concurrency, File Ownership & Conflict Prevention (9)
| Tool Name | Mode | Description |
| :--- | :--- | :--- |
| `craftrig_claim_task` | Write | Claims a ready task, acquires case-insensitive path locks, and captures SHA-256/mtime baseline fingerprints. |
| `craftrig_claim_ready_batch` | Write | Atomically claims multiple disjoint ready tasks simultaneously for parallel host subagents. |
| `craftrig_heartbeat_task` | Write | Extends an active `in_progress` task lease and refreshes lock expiration timestamps. |
| `craftrig_acquire_file_locks` | Write | Acquires additional exclusive workspace-relative write locks mid-task with fingerprint baselines. |
| `craftrig_release_file_locks` | Write | Releases specific or all locks owned by the claiming agent on an `in_progress` task. |
| `craftrig_list_file_locks` | Read | Lists active file locks filtered by `planId`, `taskId`, or overlapping path. |
| `craftrig_recover_stale_locks` | Write | Reclaims orphaned or expired file locks from completed, failed, or timed-out tasks. |
| `craftrig_check_file_sync` | Read | Pre-edit/pre-save optimistic concurrency guard checking active locks and on-disk SHA-256 drift. |
| `craftrig_doctor` | Read | One-shot workspace diagnostic: lock drift, Compare/Overwrite risk, `.vscode/settings.json` hygiene, storage, git state, and tool validation. |

### Verification, Quality Gates, Repair & Release (8)
| Tool Name | Mode | Description |
| :--- | :--- | :--- |
| `craftrig_complete_task` | Write | Marks a claimed task `completed`/`blocked`/`failed` with evidence & structured `handoff` (emits final audit + commit when last task completes). |
| `craftrig_record_evidence` | Write | Records workspace-relative artifact or HTTPS URI evidence linked to a plan/task. |
| `craftrig_update_quality_checkpoint` | Write | Updates one checkpoint (`pass` requires valid evidence; `not_applicable`/`fail`/`blocked` require reason). |
| `craftrig_evaluate_quality_gate` | Read | Anti-gaming gate across all required checkpoints and tasks; emits `fileSyncAudit` + Conventional Commit (no push) on `PASS`. |
| `craftrig_prepare_commit_message` | Read | Builds a Conventional Commits 1.0.0 message + `fileSyncAudit` from `planId` or git working tree (`noPush: true`). |
| `craftrig_increment_repair_iteration` | Write | Consumes one repair-loop iteration and enforces human escalation when budget is exhausted. |
| `craftrig_invalidate_checkpoints` | Write | Invalidates affected checkpoints after source/config edits so stale `PASS` statuses cannot be reused. |
| `craftrig_reopen_task` | Write | Reopens a task (optionally cascading downstream) and invalidates plan checkpoints. |

### Lean Storage & Catalogs (4)
| Tool Name | Mode | Description |
| :--- | :--- | :--- |
| `craftrig_archive_plan` | Write | Brotli-compresses a completed plan to `.craftrig/archive/<planId>.json.br`, purges active state, and emits final audit + commit message. |
| `craftrig_storage_maintenance` | Write | Reports DB/WAL stats, runs SQLite incremental vacuum + WAL truncate, and enforces the LRU evidence quota. |
| `craftrig_list_modules` | Read | Lists or filters the 70 engineering & governance capability modules in `catalogs/modules.json`. |
| `craftrig_list_skills` | Read | Lists all 21 local Agent Skills with descriptions and file paths. |

### Localhost Runtime & Playwright Browser QA (9)
| Tool Name | Mode | Description |
| :--- | :--- | :--- |
| `localhost_start_dev_server` | Write | Starts an allowlisted `package.json` script (`dev`, `start`, `preview`) without arbitrary shell interpolation. |
| `localhost_ensure_dev_server` | Write | Idempotently starts or reuses an active tracked dev server without port collisions. |
| `localhost_get_server_status` | Read | Reads process status and bounded logs for a tracked dev server. |
| `localhost_stop_dev_server` | Write | Stops a tracked dev server and automatically emits `fileSyncAudit` + Conventional Commit (no push). |
| `localhost_wait_for_ready` | Read | Polls a loopback URL (`localhost`, `127.0.0.1`, `::1`) until ready. |
| `localhost_discover_routes` | Read | Discovers same-origin anchor routes on a running localhost app. |
| `localhost_inspect_responsive` | Read | Scans routes across 13 viewport profiles (320px–1920px) for overflow, console/network errors, and failures-only SHA-256 screenshots; emits final audit + commit on `PASS`. |
| `localhost_audit_visual_a11y` | Read | Runs dual-theme (`light`/`dark`) `@axe-core/playwright`, alpha-composited contrast, polarity, typography, occlusion, target size, `reduced-motion`, WebGL audit, and `ariaSnapshot`; emits final audit + commit on `PASS`. |
| `localhost_run_interaction_scenario` | Write | Executes bounded, non-destructive Playwright interaction steps (`click`, `fill`, `select`, `press`, assertions); emits final audit + commit on `PASS`. |

---

## 📚 MCP Resources, Prompts & Agent Skills

### Read-Only Resources (7) & Templates (2)
- `craftrig://architecture` — Clean Architecture layers, delegation model, and QA loop
- `craftrig://development-principles` — Principal Development engineering policy
- `craftrig://modules` — 70-module capability catalog
- `craftrig://references` — 36 curated design references across 7 categories with provenance status
- `craftrig://design-options` — User-selectable design intake menu
- `craftrig://runtime-config` — Active non-secret runtime limits
- `craftrig://agent-roles` — 19 specialist agent role definitions
- `craftrig://plans/{planId}/tasks/{taskId}/packet` — Token-budgeted (`<= 2500` tokens) compact execution packet for subagents
- `craftrig://skills/{skillId}` — On-demand Markdown guide for any Agent Skill

### Built-in MCP Prompts (2)
- `craftrig-autopilot` — Full-project Blueprint Autopilot operating loop (interview → ingest → multi-phase loop → `fileSyncAudit` + Conventional Commit without push)
- `principal-orchestrator-workflow` — Single-request DAG planning, file locking, evidence collection, and final output rules

### Portable Agent Skills (21 in `.agent/skills/`)
- **Orchestration & Governance (5):** `principal-orchestrator`, `agentic-task-delegation`, `agentic-quality-governance`, `repository-discovery`, `evidence-and-release-governance`
- **Implementation & Runtime (6):** `clean-architecture-development`, `backend-implementation`, `frontend-implementation`, `threejs-shaders`, `security-review`, `local-development-runtime`
- **Design & Visual Craft (5):** `design-direction`, `design-systems-governance`, `color-theming`, `typography-engineering`, `motion-animation`
- **Browser & Quality Assurance (5):** `responsive-first-browser-qa`, `ui-layout-repair`, `interaction-functional-qa`, `accessibility-qa`, `performance-qa`

---

## 👤 Author & Maintainer

* **Author**: **vickymosafan**
* **GitHub**: [@vickymosafan](https://github.com/vickymosafan)

---

## 📄 License

This project is open-source software licensed under the **MIT License**. See the [LICENSE](LICENSE) file for details.
