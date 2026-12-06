import path from 'node:path';
import { readFile } from 'node:fs/promises';
import * as z from 'zod/v4';
import { buildFinalFileSyncAudit } from '../../application/final-file-sync-audit.js';
import { buildConventionalCommit } from '../../domain/conventional-commit.js';
import {
  toClaimReadyBatchInput,
  toClaimTaskInput,
  toListFileLocksFilter,
  toReleaseFileLocksInput
} from './input-normalizers.js';
import {
  checkpointIds,
  commitTypes,
  emitLog,
  errorResult,
  FINAL_OUTPUT_REQUIREMENT,
  handoffSchema,
  ownedPathSchema,
  result,
  type McpRegistrationContext
} from './mcp-context.js';

export function registerExecutionTools(ctx: McpRegistrationContext): void {
  const { deps, registeredToolNames, assertWorkspacePaths, readWorkingTreeOnce, registerCraftrigTool } = ctx;

  registerCraftrigTool('claim_task', {
    description: 'Claim a ready task for one agent and optionally acquire exclusive write locks on workspace-relative ownedPaths. Rejects duplicate task ownership and overlapping active file locks.',
    annotations: { readOnlyHint: false, idempotentHint: true, destructiveHint: false },
    inputSchema: z.object({
      taskId: z.string().uuid(),
      agentId: z.string().min(1).max(100),
      ownedPaths: z.array(ownedPathSchema).max(200).optional(),
      leaseTimeoutMinutes: z.number().int().min(1).max(180).optional()
    })
  }, async input => {
    try {
      const normalized = toClaimTaskInput(input);
      if (normalized.ownedPaths) await assertWorkspacePaths(normalized.ownedPaths);
      const task = await deps.taskService.claimTask(normalized.taskId, normalized.agentId, normalized.ownedPaths, normalized.leaseTimeoutMs);
      await deps.checklistWriter.write(task.planId);
      return result(task);
    } catch (error) { return errorResult(error); }
  });

  registerCraftrigTool('claim_ready_batch', {
    description: 'Atomically claim multiple ready tasks simultaneously for a swarm of parallel agents. Validates dependencies and partitions file locks without starvation or race conditions.',
    annotations: { readOnlyHint: false, idempotentHint: true, destructiveHint: false },
    inputSchema: z.object({
      planId: z.string().uuid(),
      claims: z.array(z.object({
        taskId: z.string().uuid(),
        agentId: z.string().min(1).max(100),
        ownedPaths: z.array(ownedPathSchema).max(200).optional(),
        leaseTimeoutMinutes: z.number().int().min(1).max(180).optional()
      })).min(1).max(20)
    })
  }, async input => {
    try {
      const normalized = toClaimReadyBatchInput(input);
      for (const claim of normalized.claims) {
        if (claim.ownedPaths) await assertWorkspacePaths(claim.ownedPaths);
      }
      const batchResult = await deps.taskService.claimReadyBatch(normalized.planId, normalized.claims);
      const checklistPath = await deps.checklistWriter.write(normalized.planId);
      return result({ ...batchResult, checklistPath });
    } catch (error) { return errorResult(error); }
  });

  registerCraftrigTool('heartbeat_task', {
    description: 'Send a heartbeat for an active in-progress task lease. Extends the expiration timestamp to prevent auto-recovery during long-running tasks.',
    annotations: { readOnlyHint: false, idempotentHint: true, destructiveHint: false },
    inputSchema: z.object({
      taskId: z.string().uuid(),
      agentId: z.string().min(1).max(100),
      extendMinutes: z.number().int().min(1).max(180).default(15)
    })
  }, async ({ taskId, agentId, extendMinutes }) => {
    try {
      return result(await deps.taskService.heartbeatTask(taskId, agentId, extendMinutes * 60 * 1000));
    } catch (error) { return errorResult(error); }
  });

  registerCraftrigTool('acquire_file_locks', {
    description: 'Acquire exclusive path-level write locks for a claimed in-progress task. Rejects conflicting or overlapping paths held by another active task.',
    annotations: { readOnlyHint: false, idempotentHint: true, destructiveHint: false },
    inputSchema: z.object({
      taskId: z.string().uuid(),
      agentId: z.string().min(1).max(100),
      paths: z.array(ownedPathSchema).min(1).max(200)
    })
  }, async ({ taskId, agentId, paths }) => {
    try {
      await assertWorkspacePaths(paths);
      const acquired = await deps.taskService.acquireFileLocks(taskId, agentId, paths);
      const checklistPath = await deps.checklistWriter.write(acquired.task.planId);
      return result({ ...acquired, checklistPath });
    } catch (error) { return errorResult(error); }
  });

  registerCraftrigTool('release_file_locks', {
    description: 'Release path-level file locks owned by the claiming agent on an in-progress task (or all locks held by that task when paths is omitted).',
    annotations: { readOnlyHint: false, idempotentHint: true, destructiveHint: false },
    inputSchema: z.object({
      taskId: z.string().uuid(),
      agentId: z.string().min(1).max(100),
      paths: z.array(ownedPathSchema).min(1).max(200).optional()
    })
  }, async input => {
    try {
      const normalized = toReleaseFileLocksInput(input);
      if (normalized.paths) await assertWorkspacePaths(normalized.paths);
      const released = await deps.taskService.releaseFileLocks(normalized.taskId, normalized.agentId, normalized.paths);
      const checklistPath = await deps.checklistWriter.write(released.task.planId);
      return result({ ...released, checklistPath });
    } catch (error) { return errorResult(error); }
  });

  registerCraftrigTool('list_file_locks', {
    description: 'List active path-level file locks, optionally filtered by planId, taskId, or overlapping workspace path.',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    inputSchema: z.object({
      planId: z.string().uuid().optional(),
      taskId: z.string().uuid().optional(),
      path: ownedPathSchema.optional()
    })
  }, async input => {
    try {
      const filter = toListFileLocksFilter(input);
      if (filter.path !== undefined) deps.guard.resolveInsideWorkspace(filter.path);
      return result(await deps.taskService.listFileLocks(filter));
    } catch (error) { return errorResult(error); }
  });

  registerCraftrigTool('recover_stale_locks', {
    description: 'Recover stale or orphaned file locks held by completed/failed tasks or abandoned agent leases.',
    annotations: { readOnlyHint: false, idempotentHint: true, destructiveHint: false },
    inputSchema: z.object({
      planId: z.string().uuid().optional(),
      maxAgeMinutes: z.number().int().min(1).max(1440).optional()
    })
  }, async ({ planId, maxAgeMinutes }) => {
    try {
      const maxAgeMs = (maxAgeMinutes ?? 30) * 60 * 1000;
      const recovered = await deps.taskService.recoverStaleLocks(planId, maxAgeMs);
      const checklistPath = planId ? await deps.checklistWriter.write(planId) : null;
      return result({ ...recovered, checklistPath });
    } catch (error) { return errorResult(error); }
  });

  registerCraftrigTool('check_file_sync', {
    description: 'Optimistic concurrency pre-edit/pre-save guard. Checks target workspace paths against active file locks (case-insensitive) and on-disk SHA-256/mtime drift relative to the lock baseline so agents reload stale buffers instead of triggering IDE Compare/Overwrite conflicts.',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    inputSchema: z.object({
      paths: z.array(ownedPathSchema).min(1).max(200),
      taskId: z.string().uuid().optional(),
      agentId: z.string().min(1).max(100).optional()
    })
  }, async (input, toolCtx) => {
    try {
      await assertWorkspacePaths(input.paths);
      const syncReport = await deps.taskService.checkFileSync({
        paths: input.paths,
        ...(input.taskId !== undefined ? { taskId: input.taskId } : {}),
        ...(input.agentId !== undefined ? { agentId: input.agentId } : {})
      });
      if (!syncReport.allSafeToWrite) {
        await emitLog(toolCtx, 'warning', { event: 'file_sync_conflict', conflictsCount: syncReport.conflictsCount });
      }
      return result(syncReport);
    } catch (error) { return errorResult(error); }
  });

  registerCraftrigTool('doctor', {
    description: 'Run a one-shot Craftrig superpowers workspace diagnostic: checks active/expired file locks, on-disk drift (Compare/Overwrite risk), IDE watcher exclusions for .craftrig/**, storage health, git working tree state, and MCP tool-name compliance.',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    inputSchema: z.object({ planId: z.string().uuid().optional() })
  }, async ({ planId }, toolCtx) => {
    try {
      const [{ locks, expiredLocks, driftedLocks }, gitState, storageStats] = await Promise.all([
        deps.taskService.inspectLocksHealth(planId),
        readWorkingTreeOnce(),
        deps.taskService.getStorageStats()
      ]);

      let hasCraftrigWatcherExclude = false;
      let hasDangerousOverwriteSetting = false;
      let hasAutoSave = false;
      try {
        const vscodeSettingsRaw = await readFile(path.join(deps.workspaceRoot, '.vscode', 'settings.json'), 'utf8');
        hasCraftrigWatcherExclude = /["']\*\*\/\.craftrig\/\*\*["']\s*:\s*true/.test(vscodeSettingsRaw);
        hasDangerousOverwriteSetting = /["']files\.saveConflictResolution["']\s*:\s*["']overwriteFileOnDisk["']/.test(vscodeSettingsRaw);
        hasAutoSave = /["']files\.autoSave["']\s*:\s*["'](afterDelay|onFocusChange|onWindowChange)["']/.test(vscodeSettingsRaw);
      } catch {
        hasCraftrigWatcherExclude = false;
      }

      const fileSyncAudit = await deps.taskService.buildFinalFileSyncAudit(planId, [], gitState);
      const allToolNames = [...registeredToolNames];
      const invalidToolNames = allToolNames.filter(name => !/^[a-zA-Z0-9_-]{1,50}$/.test(name));

      const compareOverwriteRisk: 'none' | 'low' | 'high' =
        driftedLocks.length > 0 || expiredLocks.length > 0 || hasDangerousOverwriteSetting || fileSyncAudit.issuesCount > 0
          ? 'high'
          : (!hasCraftrigWatcherExclude || fileSyncAudit.staleEditorTabFiles.length > 0)
            ? 'low'
            : 'none';

      const recommendations: string[] = [];
      if (hasDangerousOverwriteSetting) {
        recommendations.push('CRITICAL: Remove `"files.saveConflictResolution": "overwriteFileOnDisk"` from `.vscode/settings.json`! It causes stale editor tabs to silently overwrite fresh agent edits on disk.');
      }
      if (driftedLocks.length > 0) {
        recommendations.push(`Reload ${driftedLocks.length} externally modified file(s) before saving: ${driftedLocks.map(d => d.path).join(', ')}`);
      }
      if (expiredLocks.length > 0) {
        recommendations.push(`Run craftrig_recover_stale_locks to clear ${expiredLocks.length} expired lease lock(s).`);
      }
      if (fileSyncAudit.staleEditorTabFiles.length > 0) {
        recommendations.push(fileSyncAudit.editorSyncGuidance);
      }
      if (!hasCraftrigWatcherExclude) {
        recommendations.push('Add `"files.watcherExclude": { "**/.craftrig/**": true }` to `.vscode/settings.json` to silence IDE watcher churn on Craftrig state/checklist/evidence files.');
      }
      if (!hasAutoSave) {
        recommendations.push('Recommended: Enable `"files.autoSave": "afterDelay"` in IDE settings so editor buffers stay clean instead of turning stale when agents update files on disk.');
      }

      await emitLog(toolCtx, compareOverwriteRisk === 'high' ? 'warning' : 'info', {
        event: 'craftrig_doctor',
        compareOverwriteRisk,
        activeLocks: locks.length,
        driftedLocks: driftedLocks.length
      });

      return result({
        workspaceRoot: deps.workspaceRoot,
        compareOverwriteRisk,
        locks: {
          activeCount: locks.length,
          expiredCount: expiredLocks.length,
          driftedFiles: driftedLocks.map(d => ({ path: d.path, status: d.status, detail: d.detail }))
        },
        fileSyncAudit,
        ideWatcherHygiene: {
          hasCraftrigWatcherExclude,
          hasAutoSave,
          hasDangerousOverwriteSetting,
          recommendedSettingsSnippet: {
            'files.autoSave': 'afterDelay',
            'files.watcherExclude': { '**/.craftrig/**': true },
            'search.exclude': { '**/.craftrig/**': true }
          }
        },
        storage: storageStats,
        git: {
          isGitRepo: gitState.isGitRepo,
          uncommittedCount: gitState.changedFiles.length,
          sampleFiles: gitState.changedFiles.slice(0, 15)
        },
        tools: {
          totalRegistered: allToolNames.length,
          invalidToolNames
        },
        recommendations
      });
    } catch (error) { return errorResult(error); }
  });

  registerCraftrigTool('complete_task', {
    description: 'Complete, block, or fail a claimed task. Completed tasks that require evidence must include at least one existing evidence ID. Optionally attach a structured handoff (summary, changedFiles, contracts, decisions, testsRun) so downstream subagents receive concise context without transcript bloat.',
    annotations: { readOnlyHint: false, idempotentHint: true, destructiveHint: false },
    inputSchema: z.object({
      taskId: z.string().uuid(),
      status: z.enum(['completed', 'blocked', 'failed']),
      evidenceIds: z.array(z.string().uuid()).default([]),
      reason: z.string().max(2000).nullable().optional(),
      handoff: handoffSchema.nullable().optional()
    })
  }, async ({ taskId, status, evidenceIds, reason, handoff }) => {
    try {
      const task = await deps.taskService.completeTask(taskId, status, evidenceIds, reason ?? null, handoff ?? null);
      const checklistPath = await deps.checklistWriter.write(task.planId);
      if (status === 'completed') {
        const snapshot = await deps.taskService.getPlan(task.planId);
        const allCompleted = snapshot.tasks.length > 0 && snapshot.tasks.every(t => t.status === 'completed');
        if (allCompleted) {
          const workingTree = await readWorkingTreeOnce();
          const conventionalCommit = await deps.taskService.buildConventionalCommit(task.planId, {
            preloadedWorkingTree: workingTree
          });
          const fileSyncAudit = await deps.taskService.buildFinalFileSyncAudit(
            task.planId,
            conventionalCommit.changedFiles,
            workingTree
          );
          return result({ task, checklistPath, conventionalCommit, fileSyncAudit, finalOutputRequirement: FINAL_OUTPUT_REQUIREMENT });
        }
      }
      return result({ task, checklistPath });
    } catch (error) { return errorResult(error); }
  });

  registerCraftrigTool('record_evidence', {
    description: 'Record auditable evidence for a plan or task. Evidence paths must be workspace-relative; do not record an assertion as evidence without an artifact or reproducible source.',
    annotations: { readOnlyHint: false, idempotentHint: true, destructiveHint: false },
    inputSchema: z.object({
      planId: z.string().uuid().nullable().optional(),
      taskId: z.string().uuid().nullable().optional(),
      kind: z.enum(['browser-report', 'screenshot', 'test-report', 'build-log', 'security-report', 'manual-review', 'other']),
      title: z.string().min(1).max(200),
      description: z.string().max(4000),
      path: z.string().nullable().optional(),
      uri: z.string().url().refine(value => value.startsWith('https://'), 'Evidence URI must use HTTPS.').nullable().optional(),
      metadata: z.record(z.string(), z.unknown()).default({}),
      createdBy: z.string().min(1).max(100)
    })
  }, async input => {
    try {
      const safePath = input.path ? path.relative(deps.workspaceRoot, await deps.guard.resolveExistingFileInsideWorkspace(input.path)) : null;
      return result(await deps.taskService.recordEvidence({
        ...input,
        path: safePath,
        planId: input.planId ?? null,
        taskId: input.taskId ?? null,
        uri: input.uri ?? null
      }));
    } catch (error) { return errorResult(error); }
  });

  registerCraftrigTool('update_quality_checkpoint', {
    description: 'Update one quality checkpoint. PASS requires evidence IDs. NOT_APPLICABLE requires an explicit rationale. Use FAIL or BLOCKED when a criterion is not met.',
    annotations: { readOnlyHint: false, idempotentHint: true, destructiveHint: false },
    inputSchema: z.object({
      planId: z.string().uuid(),
      dimension: z.enum(checkpointIds),
      status: z.enum(['pass', 'fail', 'blocked', 'not_applicable']),
      evidenceIds: z.array(z.string().uuid()).default([]),
      reason: z.string().max(2000).nullable().optional()
    })
  }, async ({ planId, dimension, status, evidenceIds, reason }) => {
    try {
      const checkpoint = await deps.taskService.updateCheckpoint(planId, dimension, status, evidenceIds, reason ?? null);
      const checklistPath = await deps.checklistWriter.write(planId);
      return result({ checkpoint, checklistPath });
    } catch (error) { return errorResult(error); }
  });

  registerCraftrigTool('evaluate_quality_gate', {
    description: 'Evaluate required acceptance checkpoints for a plan. A PASS is impossible while any required checkpoint is pending, failed, blocked, or missing valid evidence. On PASS, automatically returns a Conventional Commits 1.0.0 message (no push).',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    inputSchema: z.object({ planId: z.string().uuid() })
  }, async ({ planId }) => {
    try { return result(await deps.taskService.evaluateGate(planId)); } catch (error) { return errorResult(error); }
  });

  registerCraftrigTool('prepare_commit_message', {
    description: 'Generate a Conventional Commits 1.0.0 git commit message summarizing verified plan tasks and/or current workspace git changes without pushing (noPush: true). Use before finishing any task or final output.',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    inputSchema: z.object({
      planId: z.string().uuid().optional(),
      type: z.enum(commitTypes).optional(),
      scope: z.string().min(1).max(32).optional(),
      summary: z.string().min(3).max(200).optional(),
      breakingChange: z.string().min(3).max(500).optional()
    })
  }, async input => {
    try {
      const workingTree = await readWorkingTreeOnce();
      if (input.planId) {
        const commit = await deps.taskService.buildConventionalCommit(input.planId, {
          preloadedWorkingTree: workingTree,
          ...(input.type !== undefined ? { type: input.type } : {}),
          ...(input.scope !== undefined ? { scope: input.scope } : {}),
          ...(input.summary !== undefined ? { summary: input.summary } : {}),
          ...(input.breakingChange !== undefined ? { breakingChange: input.breakingChange } : {})
        });
        const fileSyncAudit = await deps.taskService.buildFinalFileSyncAudit(input.planId, commit.changedFiles, workingTree);
        return result({ ...commit, fileSyncAudit, finalOutputRequirement: FINAL_OUTPUT_REQUIREMENT });
      }

      const summary = input.summary?.trim();
      if (!summary && workingTree.changedFiles.length === 0) {
        return errorResult(new Error('ValidationError: Provide planId, summary, or have uncommitted git changes in workspaceRoot to build a Conventional Commit message.'));
      }
      const commit = buildConventionalCommit({
        title: summary || `update ${workingTree.changedFiles.slice(0, 2).join(', ')}`,
        ...(summary ? { summaryPoints: [summary] } : {}),
        changedFiles: workingTree.changedFiles,
        ...(input.type !== undefined ? { type: input.type } : {}),
        ...(input.scope !== undefined ? { scope: input.scope } : {}),
        ...(input.breakingChange !== undefined ? { breakingChange: input.breakingChange } : {})
      });
      const activeLocks = await deps.taskService.listFileLocks();
      const fileSyncAudit = await buildFinalFileSyncAudit({
        candidatePaths: commit.changedFiles,
        activeLocks,
        preloadedWorkingTree: workingTree,
        ...(deps.fileFingerprinter ? { fileFingerprinter: deps.fileFingerprinter } : {})
      });
      return result({ ...commit, isGitRepo: workingTree.isGitRepo, fileSyncAudit, finalOutputRequirement: FINAL_OUTPUT_REQUIREMENT });
    } catch (error) {
      return errorResult(error);
    }
  });

  registerCraftrigTool('increment_repair_iteration', {
    description: 'Consume one repair-loop iteration from the plan budget. If the budget is exhausted, the task must be escalated instead of looping indefinitely.',
    annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: false },
    inputSchema: z.object({ planId: z.string().uuid() })
  }, async ({ planId }) => {
    try { return result(await deps.taskService.incrementRepairIteration(planId)); } catch (error) { return errorResult(error); }
  });

  registerCraftrigTool('invalidate_checkpoints', {
    description: 'Invalidate quality checkpoints after a source/configuration change so stale PASS results cannot be reused.',
    annotations: { readOnlyHint: false, idempotentHint: true, destructiveHint: false },
    inputSchema: z.object({
      planId: z.string().uuid(),
      dimensions: z.array(z.enum(checkpointIds)).min(1),
      reason: z.string().min(3).max(1000)
    })
  }, async ({ planId, dimensions, reason }) => {
    try {
      const checkpoints = await deps.taskService.invalidateCheckpoints(planId, dimensions, reason);
      const checklistPath = await deps.checklistWriter.write(planId);
      return result({ checkpoints, checklistPath });
    } catch (error) { return errorResult(error); }
  });

  registerCraftrigTool('reopen_task', {
    description: 'Reopen a task and optionally all downstream dependent tasks after a requirement change or regression. Existing evidence remains in history but is detached from the reopened tasks.',
    annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: true },
    inputSchema: z.object({
      taskId: z.string().uuid(),
      reason: z.string().min(3).max(1000),
      cascade: z.boolean().default(true)
    })
  }, async ({ taskId, reason, cascade }) => {
    try {
      const tasks = await deps.taskService.reopenTask(taskId, reason, cascade);
      const checklistPath = tasks[0] ? await deps.checklistWriter.write(tasks[0].planId) : null;
      return result({ tasks, checklistPath });
    } catch (error) { return errorResult(error); }
  });

  registerCraftrigTool('list_modules', {
    description: 'Search or list the 70 engineering and governance modules available in the capability catalog.',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    inputSchema: z.object({ filter: z.string().max(120).optional() })
  }, async ({ filter }) => {
    try { return result(await deps.moduleRegistry.list(filter)); } catch (error) { return errorResult(error); }
  });

  registerCraftrigTool('list_skills', {
    description: 'List locally available Agent Skills with their descriptions and paths.',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    inputSchema: z.object({})
  }, async () => {
    try { return result(await deps.skillRegistry.list()); } catch (error) { return errorResult(error); }
  });
}
