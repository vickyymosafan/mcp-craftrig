import path from 'node:path';
import * as z from 'zod/v4';
import { buildPlanConventionalCommit } from '../../application/commit-message-builder.js';
import { parseMarkdownBlueprint } from '../../application/blueprint-parser.js';
import { archivePlanSnapshot, enforceEvidenceQuota } from '../../infrastructure/persistence/evidence-store.js';
import type { ProjectBlueprint } from '../../domain/blueprint.js';
import {
  toAnswerInterviewInput,
  toAutopilotNextOptions,
  toCreatePlanInput,
  toIngestBlueprintOptions,
  toStartInterviewInput
} from './input-normalizers.js';
import {
  autonomyModes,
  blueprintPresets,
  emitProgress,
  errorResult,
  FINAL_OUTPUT_REQUIREMENT,
  interviewModes,
  result,
  workDomains,
  type McpRegistrationContext
} from './mcp-context.js';

export function registerPlanningTools(ctx: McpRegistrationContext): void {
  const { deps, autopilot, evidenceQuotaBytes, registerCraftrigTool, readWorkingTreeOnce } = ctx;

  registerCraftrigTool('start_blueprint_interview', {
    description: 'Start an adaptive Blueprint Architect interview when the user does not have a full blueprint yet. Scans the workspace first to pre-fill detectable tech stack/routes, then returns 2-4 crisp questions per round (default mode: deep) with recommended defaults and elicitation schema ready for the host LLM to ask the user.',
    annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: false },
    inputSchema: z.object({
      initialIdea: z.string().min(5).max(8000),
      title: z.string().min(1).max(160).optional(),
      mode: z.enum(interviewModes).default('deep'),
      preset: z.enum(blueprintPresets).optional()
    })
  }, async input => {
    try {
      if (!deps.blueprintArchitect) {
        return errorResult(new Error('BlueprintArchitectService is not configured on this MCP server instance.'));
      }
      return result(await deps.blueprintArchitect.startInterview(toStartInterviewInput(input)));
    } catch (error) {
      return errorResult(error);
    }
  });

  registerCraftrigTool('answer_blueprint_questions', {
    description: 'Submit user answers (or skipWithDefaults) for an active Blueprint Architect interview. Adapts follow-up questions dynamically, runs the Blueprint Linter for contradictions/unmeasurable criteria, and compiles blueprint.md + blueprint.json with REQ-ID traceability once complete.',
    annotations: { readOnlyHint: false, idempotentHint: true, destructiveHint: false },
    inputSchema: z.object({
      sessionId: z.string().uuid(),
      answers: z.record(z.string(), z.union([z.string(), z.array(z.string())])).default({}),
      skipWithDefaults: z.array(z.string()).optional(),
      finalizeNow: z.boolean().optional()
    })
  }, async input => {
    try {
      if (!deps.blueprintArchitect) {
        return errorResult(new Error('BlueprintArchitectService is not configured on this MCP server instance.'));
      }
      return result(await deps.blueprintArchitect.answerQuestions(toAnswerInterviewInput(input)));
    } catch (error) {
      return errorResult(error);
    }
  });

  registerCraftrigTool('ingest_blueprint', {
    description: 'Ingest a full project blueprint (by blueprintId from Blueprint Architect, freeform Markdown, or structured JSON) and compile a token-efficient Multi-Phase Execution DAG covering ALL phases, routing only required skills (skipping unneeded skills) and returning the first autopilot_next wave.',
    annotations: { readOnlyHint: false, idempotentHint: true, destructiveHint: false },
    inputSchema: z.object({
      blueprintId: z.string().uuid().optional(),
      markdown: z.string().min(20).max(60000).optional(),
      title: z.string().min(1).max(160).optional(),
      autonomyMode: z.enum(autonomyModes).optional(),
      maxRepairIterations: z.number().int().min(1).max(12).optional(),
      maxSubagentsPerWave: z.number().int().min(1).max(16).optional(),
      tokenBudget: z.number().int().min(1000).max(500000).nullable().optional()
    })
  }, async (input, toolCtx) => {
    try {
      let blueprint: ProjectBlueprint;
      if (input.blueprintId) {
        blueprint = await deps.taskService.getBlueprint(input.blueprintId);
      } else if (input.markdown) {
        blueprint = parseMarkdownBlueprint({
          markdown: input.markdown,
          ...(input.title !== undefined ? { title: input.title } : {}),
          ...(input.autonomyMode !== undefined ? { autonomyMode: input.autonomyMode } : {})
        });
      } else {
        return errorResult(new Error('ValidationError: Provide either blueprintId or markdown to ingest_blueprint.'));
      }

      await emitProgress(toolCtx, 1, 3, `Compiling multi-phase DAG for "${blueprint.title}" (${blueprint.phases.length} phases)...`);
      const created = await deps.taskService.createPlanFromBlueprint(blueprint, toIngestBlueprintOptions(input));
      const checklistPath = await deps.checklistWriter.write(created.plan.id);
      await emitProgress(toolCtx, 2, 3, 'Preparing first autopilot wave...');
      const firstWave = await autopilot.next(created.plan.id);
      await emitProgress(toolCtx, 3, 3, `Ready: ${created.tasks.length} tasks across ${created.plan.phases?.length ?? 1} phases.`);
      return result({ ...created, checklistPath, firstWave });
    } catch (error) {
      return errorResult(error);
    }
  });

  registerCraftrigTool('autopilot_next', {
    description: 'Advance the Craftrig Blueprint Autopilot loop by one step. Auto-recovers expired leases, prioritizes zero-token deterministic checks before spawning QA subagents, returns compact disjoint parallel subagent wave manifests (with Tier-1 skill paths & packet URIs), spawns targeted 1-skill repair tasks on failure, and emits progress notifications.',
    annotations: { readOnlyHint: false, idempotentHint: true, destructiveHint: false },
    inputSchema: z.object({
      planId: z.string().uuid(),
      approvePhaseId: z.string().min(1).max(120).optional(),
      maxWaveSize: z.number().int().min(1).max(16).optional()
    })
  }, async (input, toolCtx) => {
    try {
      const nextWave = await autopilot.next(input.planId, toAutopilotNextOptions(input));
      await emitProgress(
        toolCtx,
        nextWave.progress.tasksDone,
        Math.max(1, nextWave.progress.tasksTotal),
        `[${nextWave.state}] ${nextWave.phase?.name ?? 'Autopilot'} — ${nextWave.progress.tasksDone}/${nextWave.progress.tasksTotal} tasks (${nextWave.progress.percentage}%)`
      );
      return result(nextWave);
    } catch (error) {
      return errorResult(error);
    }
  });

  registerCraftrigTool('autopilot_resume', {
    description: 'Recover orphaned file locks and expired agent leases after a crash or session restart, then resume the exact active phase and wave via autopilot_next.',
    annotations: { readOnlyHint: false, idempotentHint: true, destructiveHint: false },
    inputSchema: z.object({ planId: z.string().uuid() })
  }, async ({ planId }, toolCtx) => {
    try {
      const resumed = await autopilot.resume(planId);
      await emitProgress(
        toolCtx,
        resumed.progress.tasksDone,
        Math.max(1, resumed.progress.tasksTotal),
        `Resumed (${resumed.recoveredLocksCount} lock(s) recovered): ${resumed.phase?.name ?? 'Autopilot'}`
      );
      return result(resumed);
    } catch (error) {
      return errorResult(error);
    }
  });

  registerCraftrigTool('archive_plan', {
    description: 'Compress a completed plan snapshot into a Brotli archive (.craftrig/archive/<planId>.json.br), remove it from active state, run SQLite incremental vacuum, and enforce the evidence disk quota to keep RAM and disk usage minimal.',
    annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: true },
    inputSchema: z.object({ planId: z.string().uuid(), force: z.boolean().default(false) })
  }, async ({ planId, force }) => {
    try {
      const snapshot = await deps.taskService.getPlan(planId);
      const evidence = await deps.taskService.getEvidenceForPlan(planId);
      const traceability = await deps.taskService.getRequirementTraceability(planId);
      const incomplete = snapshot.tasks.some(t => t.status === 'pending' || t.status === 'in_progress');
      if (incomplete && !force) {
        return errorResult(new Error('ConflictError: Plan still has pending or in_progress tasks. Pass force=true to archive anyway.'));
      }
      const archiveDir = await deps.guard.ensureEvidenceDirectory(path.join('.craftrig', 'archive'));
      const workingTree = await readWorkingTreeOnce();
      const conventionalCommit = await buildPlanConventionalCommit(snapshot, traceability, deps.gitChangesReader, {
        preloadedWorkingTree: workingTree
      });
      const fileSyncAudit = await deps.taskService.buildFinalFileSyncAudit(planId, conventionalCommit.changedFiles, workingTree);
      const archiveResult = await archivePlanSnapshot(archiveDir, planId, {
        ...snapshot,
        evidence,
        traceability,
        archivedAt: new Date().toISOString()
      });
      const purged = await deps.taskService.purgeArchivedPlan(planId);
      await deps.taskService.vacuumStorage(200);
      const evidenceDir = await deps.guard.ensureEvidenceDirectory();
      const protectedRel = await deps.taskService.getProtectedEvidencePaths();
      const protectedAbs = new Set([...protectedRel].map(rel => path.resolve(deps.workspaceRoot, rel)));
      const quotaResult = await enforceEvidenceQuota(evidenceDir, evidenceQuotaBytes, protectedAbs);
      return result({
        archivePath: path.relative(deps.workspaceRoot, archiveResult.archivePath).replace(/\\/g, '/'),
        rawBytes: archiveResult.rawBytes,
        compressedBytes: archiveResult.compressedBytes,
        compressionRatio: archiveResult.compressionRatio,
        purged,
        quotaResult,
        conventionalCommit,
        fileSyncAudit,
        finalOutputRequirement: FINAL_OUTPUT_REQUIREMENT
      });
    } catch (error) {
      return errorResult(error);
    }
  });

  registerCraftrigTool('storage_maintenance', {
    description: 'Inspect lean storage statistics (DB size, WAL size, entity counts), run SQLite incremental vacuum + WAL truncate, and enforce the workspace evidence disk quota (LRU eviction that protects active/PASS checkpoint evidence).',
    annotations: { readOnlyHint: false, idempotentHint: true, destructiveHint: false },
    inputSchema: z.object({
      enforceQuota: z.boolean().default(true),
      vacuumPages: z.number().int().min(10).max(5000).default(200)
    })
  }, async ({ enforceQuota, vacuumPages }) => {
    try {
      await deps.taskService.vacuumStorage(vacuumPages);
      const stats = await deps.taskService.getStorageStats();
      let quota = null;
      if (enforceQuota) {
        const evidenceDir = await deps.guard.ensureEvidenceDirectory();
        const protectedRel = await deps.taskService.getProtectedEvidencePaths();
        const protectedAbs = new Set([...protectedRel].map(rel => path.resolve(deps.workspaceRoot, rel)));
        quota = await enforceEvidenceQuota(evidenceDir, evidenceQuotaBytes, protectedAbs);
      }
      return result({ stats, quota, configuredQuotaMb: Math.round(evidenceQuotaBytes / (1024 * 1024)) });
    } catch (error) {
      return errorResult(error);
    }
  });

  registerCraftrigTool('create_execution_plan', {
    description: 'Create a persistent task DAG for an engineering request. Returns parallel-ready workstreams, agent roles, Skill IDs, module references, and quality checkpoints. The host orchestrator must delegate ready tasks to native subagents.',
    annotations: { readOnlyHint: false, idempotentHint: true, destructiveHint: false },
    inputSchema: z.object({
      title: z.string().min(1).max(160),
      request: z.string().min(10).max(12000),
      domains: z.array(z.enum(workDomains)).optional(),
      maxRepairIterations: z.number().int().min(1).max(12).optional()
    })
  }, async input => {
    try {
      const created = await deps.taskService.createPlan(toCreatePlanInput(input));
      const checklistPath = await deps.checklistWriter.write(created.plan.id);
      return result({ ...created, checklistPath });
    } catch (error) { return errorResult(error); }
  });

  registerCraftrigTool('get_execution_plan', {
    description: 'Read a plan, its tasks, and quality checkpoints.',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    inputSchema: z.object({ planId: z.string().uuid() })
  }, async ({ planId }) => {
    try { return result(await deps.taskService.getPlan(planId)); } catch (error) { return errorResult(error); }
  });

  registerCraftrigTool('get_plan_insights', {
    description: 'Get holistic plan intelligence: remaining critical path chain, active bottlenecks blocking downstream work, lock contention risk, and prioritized recommended orchestration actions.',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    inputSchema: z.object({ planId: z.string().uuid() })
  }, async ({ planId }) => {
    try { return result(await deps.taskService.getPlanInsights(planId)); } catch (error) { return errorResult(error); }
  });

  registerCraftrigTool('get_ready_tasks', {
    description: 'Return all pending tasks whose dependencies are completed. Claim these in parallel using separate host subagents when file ownership and dependencies allow.',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    inputSchema: z.object({ planId: z.string().uuid() })
  }, async ({ planId }) => {
    try { return result(await deps.taskService.getReadyTasks(planId)); } catch (error) { return errorResult(error); }
  });
}
