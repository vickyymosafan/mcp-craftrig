import type {
  ExecutionMode,
  ModelTier,
  PlanTelemetry,
  RequirementTraceabilityEntry,
  TaskHandoff
} from '../domain/blueprint.js';
import type { EvidenceRecord, TaskNode } from '../domain/models.js';
import type { ConventionalCommitArtifact } from '../domain/conventional-commit.js';
import type { GitChangesReaderPort } from '../domain/ports.js';
import { pathsOverlap } from '../domain/file-ownership.js';
import type { TaskService } from './task-service.js';
import { buildPlanConventionalCommit } from './commit-message-builder.js';
import type { FinalFileSyncAudit } from './final-file-sync-audit.js';
import { computeRequirementTraceabilityFromSlice } from './plan-analytics.js';
import { estimateTokens, selectContentWritingSkills, skillPathFor } from './skill-router.js';

export type AutopilotState = 'dispatch' | 'verify' | 'repair' | 'waiting' | 'needs_human' | 'done';

export interface TraceabilitySummary {
  total: number;
  verified: number;
  pendingCount: number;
  pendingRequirementIds: string[];
}

export interface TelemetrySummary {
  totalPacketTokens: number;
  subagentsSpawned: number;
  subagentsSavedByDeterministicTools: number;
  skillsUsedCount: number;
  skillsSkippedCount: number;
}

export interface BlockedTaskInfo {
  taskId: string;
  title: string;
  claimedBy: string | null;
  reason: string | null;
  insufficientContext: string[];
}

export interface AutopilotWaveItem {
  taskId: string;
  title: string;
  phaseId: string | null;
  phaseName: string | null;
  mode: ExecutionMode;
  ownerRole: string;
  primarySkill: string | null;
  skillPath: string | null;
  skillUri: string | null;
  ownedPaths: string[];
  packetUri: string;
  modelTier: ModelTier;
  requirementIds: string[];
  estimatedPacketTokens: number;
  subagentBrief: string;
  outputSchema: {
    requiredFields: string[];
    handoffFields: Array<keyof TaskHandoff>;
  };
}

export interface DeterministicCheckItem {
  taskId: string;
  title: string;
  phaseId: string | null;
  phaseName: string | null;
  suggestedTools: string[];
  routes: string[];
  colorSchemes: Array<'light' | 'dark'>;
  zeroSubagentTokenNote: string;
}

export interface AutopilotNextResult {
  planId: string;
  state: AutopilotState;
  phase: { id: string; name: string; order: number } | null;
  progress: {
    phasesDone: number;
    phasesTotal: number;
    tasksDone: number;
    tasksTotal: number;
    percentage: number;
  };
  deterministicChecks: DeterministicCheckItem[];
  dispatchWave: AutopilotWaveItem[];
  inProgressTasks: Array<{ taskId: string; title: string; claimedBy: string | null; leaseExpiresAt: string | null }>;
  blockedTasks?: BlockedTaskInfo[];
  humanPrompt: string | null;
  gateStatus: { status: 'pass' | 'blocked'; missing: string[]; failed: string[] } | null;
  traceabilitySummary: TraceabilitySummary;
  traceability?: RequirementTraceabilityEntry[];
  telemetrySummary: TelemetrySummary | null;
  telemetry?: PlanTelemetry | null;
  conventionalCommit?: ConventionalCommitArtifact | null;
  fileSyncAudit?: FinalFileSyncAudit | null;
  instructions: string;
}

export interface RepairFailureContext {
  failedTaskId: string;
  failedTaskTitle: string;
  defectSummary: string;
  targetFiles: string[];
  failedEvidence: Array<{
    id: string;
    kind: string;
    title: string;
    path: string | null;
    details: Record<string, unknown>;
  }>;
  priorRepairAttempts: Array<{
    taskId: string;
    attemptNumber: number;
    summary: string;
    changedFiles: string[];
    decisions: string[];
  }>;
  thrashingWarning: string | null;
}

export interface SharedContractLedger {
  contracts: string[];
  decisions: string[];
  verifiedExports: Record<string, string[]>;
}

export interface CompactTaskPacket {
  planId: string;
  planTitle: string;
  task: {
    id: string;
    title: string;
    description: string;
    ownerRole: string;
    phaseId: string | null;
    phaseName: string | null;
    executionMode: ExecutionMode;
    modelTier: ModelTier;
    ownedPaths: string[];
    recommendedPaths: string[];
    requirementIds: string[];
  };
  primarySkill: { name: string; path: string; uri: string } | null;
  additionalSkills: Array<{ name: string; path: string; uri: string }>;
  requirements: Array<{ id: string; title: string; priority: string; acceptanceCriteria: string[] }>;
  upstreamHandoffs: Array<{
    taskId: string;
    title: string;
    summary: string;
    changedFiles: string[];
    contracts: string[];
    decisions: string[];
    verifiedExports?: Record<string, string[]>;
  }>;
  sharedContracts?: SharedContractLedger;
  failureContext?: RepairFailureContext;
  groundingRules: string[];
  themePolicy: { mode: string; direction: string | null } | null;
  contentPolicy?: {
    language: 'id' | 'en' | 'bilingual';
    tone: string | null;
    forbid3DCopy: boolean;
    recommendedSkillUris: string[];
  } | null;
  estimatedTokens: number;
  tokenBudgetApplied: number;
}

const GROUNDING_RULES: string[] = [
  'Ground every import, symbol, and route on actual disk files or upstreamHandoffs[].verifiedExports — never guess APIs or file paths.',
  'If requirements, APIs, or secrets are missing/ambiguous, DO NOT fabricate; call craftrig_complete_task(status="blocked", reason="INSUFFICIENT_CONTEXT: ...", handoff.insufficientContext=[...]).',
  'Edit only your locked ownedPaths; call craftrig_acquire_file_locks + craftrig_check_file_sync before touching any additional shared file.',
  'Record verifiable evidence before craftrig_complete_task and list only real disk-verified paths in handoff.changedFiles.',
  'UI copy MUST follow contentPolicy language (content-writing-id / content-writing-en) and NEVER contain "3D", "3-D", "tiga dimensi", "three-dimensional", "WebGL", or "Three.js" words/sentences.'
];

const HIGH_SIGNAL_EVIDENCE_KEYS = [
  'auditType',
  'overallStatus',
  'failedCases',
  'totalContrastViolations',
  'totalAxeViolations',
  'maxLcpMs',
  'maxClsScore',
  'totalKeyboardFocusIssues',
  'totalHydrationWarnings',
  'regressionDiff',
  'failedRoutes',
  'issues'
] as const;

function summarizeTraceability(entries: readonly RequirementTraceabilityEntry[]): TraceabilitySummary {
  const verified = entries.filter(e => e.verified).length;
  const pending = entries.filter(e => !e.verified);
  return {
    total: entries.length,
    verified,
    pendingCount: pending.length,
    pendingRequirementIds: pending.slice(0, 12).map(e => e.requirementId)
  };
}

function summarizeTelemetry(telemetry: PlanTelemetry | undefined | null): TelemetrySummary | null {
  if (!telemetry) return null;
  return {
    totalPacketTokens: telemetry.totalPacketTokens,
    subagentsSpawned: telemetry.subagentsSpawned,
    subagentsSavedByDeterministicTools: telemetry.subagentsSavedByDeterministicTools,
    skillsUsedCount: telemetry.skillsUsed.length,
    skillsSkippedCount: telemetry.skillsSkipped.length
  };
}

function buildSubagentBrief(item: {
  taskId: string;
  title: string;
  ownerRole: string;
  primarySkill: string | null;
  packetUri: string;
  ownedPaths: string[];
  requirementIds: string[];
  isRepair: boolean;
}): string {
  const paths = item.ownedPaths.length > 0 ? item.ownedPaths.join(', ') : '(acquire explicit ownedPaths before editing)';
  const reqs = item.requirementIds.length > 0 ? ` | REQs: ${item.requirementIds.join(', ')}` : '';
  const skill = item.primarySkill ? ` | Skill: craftrig://skills/${item.primarySkill}` : '';
  return [
    `[${item.isRepair ? 'REPAIR' : 'TASK'} ${item.taskId}] Role: ${item.ownerRole} — ${item.title}${reqs}${skill}.`,
    `1) Read ONLY packet ${item.packetUri}${item.primarySkill ? ' + your single primarySkill' : ''} (do NOT load skipped skills).`,
    `2) Locked write scope: [${paths}]. Verify disk/exports before coding; run craftrig_check_file_sync before editing shared files.`,
    `3) If specs/context are missing, stop and call craftrig_complete_task(status="blocked", reason="INSUFFICIENT_CONTEXT: ...") instead of guessing.`,
    `4) Record verifiable evidence, then call craftrig_complete_task with structured handoff (summary, changedFiles on disk, contracts, decisions, testsRun).`
  ].join('\n');
}

function collectEffectiveUpstreamTasks(
  rootDepIds: readonly string[],
  tasksById: ReadonlyMap<string, TaskNode>,
  excludeTaskId: string
): TaskNode[] {
  const resolved: TaskNode[] = [];
  const seen = new Set<string>([excludeTaskId]);
  const queue = [...rootDepIds];

  while (queue.length > 0) {
    const depId = queue.shift()!;
    if (seen.has(depId)) continue;
    seen.add(depId);
    const dep = tasksById.get(depId);
    if (!dep) continue;

    // Transparently traverse through deterministic verify/tool barriers that carry no implementation contracts
    const isEmptyBarrier =
      dep.executionMode === 'tool' &&
      (!dep.handoff || (dep.handoff.contracts.length === 0 && !dep.handoff.verifiedExports));

    if (isEmptyBarrier && dep.dependsOn.length > 0) {
      for (const upstreamId of dep.dependsOn) {
        if (!seen.has(upstreamId)) queue.push(upstreamId);
      }
    } else {
      resolved.push(dep);
    }
  }
  return resolved;
}

function extractCompactEvidenceDetails(ev: EvidenceRecord): Record<string, unknown> {
  const details: Record<string, unknown> = {};
  for (const key of HIGH_SIGNAL_EVIDENCE_KEYS) {
    const val = ev.metadata[key];
    if (val !== undefined && val !== null) {
      details[key] = val;
    }
  }
  return details;
}

function buildPhase0ContractLedger(
  tasks: readonly TaskNode[],
  alreadyIncludedIds: ReadonlySet<string>
): SharedContractLedger | undefined {
  const contracts: string[] = [];
  const decisions: string[] = [];
  const verifiedExports: Record<string, string[]> = {};
  const seenContracts = new Set<string>();
  const seenDecisions = new Set<string>();
  let totalExportFiles = 0;

  for (const t of tasks) {
    if (t.status !== 'completed' || t.phaseOrder !== 0 || t.executionMode === 'tool') continue;
    if (alreadyIncludedIds.has(t.id)) continue;
    if (!t.handoff) continue;

    for (const c of t.handoff.contracts) {
      if (contracts.length < 12 && !seenContracts.has(c)) {
        seenContracts.add(c);
        contracts.push(c);
      }
    }
    for (const d of t.handoff.decisions) {
      if (decisions.length < 6 && !seenDecisions.has(d)) {
        seenDecisions.add(d);
        decisions.push(d);
      }
    }
    if (t.handoff.verifiedExports) {
      for (const [file, symbols] of Object.entries(t.handoff.verifiedExports)) {
        if (totalExportFiles >= 6) break;
        if (!verifiedExports[file] && symbols.length > 0) {
          verifiedExports[file] = symbols.slice(0, 10);
          totalExportFiles++;
        }
      }
    }
  }

  if (contracts.length === 0 && decisions.length === 0 && Object.keys(verifiedExports).length === 0) {
    return undefined;
  }
  return { contracts, decisions, verifiedExports };
}

export class AutopilotService {
  constructor(
    private readonly taskService: TaskService,
    private readonly defaultMaxParallelTasks = 4,
    private readonly gitChangesReader?: GitChangesReaderPort
  ) {}

  async buildCompactPacket(planId: string, taskId: string, maxPacketTokens = 2500): Promise<CompactTaskPacket> {
    const { plan, tasks, evidence, blueprint } = await this.taskService.getPlanChecklistBundle(planId);
    const task = tasks.find(t => t.id === taskId);
    if (!task) {
      throw new Error(`Task ${taskId} not found in plan ${planId}`);
    }

    const tasksById = new Map(tasks.map(t => [t.id, t]));
    const evidenceById = new Map(evidence.map(e => [e.id, e]));

    // Barrier-aware upstream resolution (also connects repair tasks to the failing task's upstream implementation)
    let upstreamSeeds = task.dependsOn;
    let failureContext: RepairFailureContext | undefined;

    if (task.repairForTaskId) {
      const failedTask = tasksById.get(task.repairForTaskId);
      if (failedTask) {
        upstreamSeeds = [...new Set([...task.dependsOn, ...failedTask.dependsOn])];

        const failedEvIds = [...new Set([...(task.failedEvidenceIds ?? []), ...failedTask.evidenceIds])];
        const failedEvidence = failedEvIds
          .map(id => evidenceById.get(id))
          .filter((ev): ev is EvidenceRecord => Boolean(ev))
          .slice(0, 6)
          .map(ev => ({
            id: ev.id,
            kind: ev.kind,
            title: ev.title,
            path: ev.path,
            details: extractCompactEvidenceDetails(ev)
          }));

        const priorRepairAttempts = tasks
          .filter(t => t.repairForTaskId === task.repairForTaskId && t.id !== task.id && (t.status === 'completed' || t.status === 'failed'))
          .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
          .map((attempt, idx) => ({
            taskId: attempt.id,
            attemptNumber: idx + 1,
            summary: (attempt.handoff?.summary ?? attempt.failureReason ?? 'No handoff summary recorded.').slice(0, 200),
            changedFiles: (attempt.handoff?.changedFiles ?? attempt.ownedPaths).slice(0, 8),
            decisions: (attempt.handoff?.decisions ?? []).slice(0, 3)
          }));

        failureContext = {
          failedTaskId: failedTask.id,
          failedTaskTitle: failedTask.title,
          defectSummary: failedTask.failureReason ?? task.description,
          targetFiles: (task.recommendedPaths ?? []).slice(0, 12),
          failedEvidence,
          priorRepairAttempts,
          thrashingWarning: priorRepairAttempts.length >= 1
            ? `WARNING: ${priorRepairAttempts.length} prior repair attempt(s) already ran for this defect. Review priorRepairAttempts and apply a distinct root-cause fix — do NOT repeat failed changes.`
            : null
        };
      }
    }

    const effectiveDeps = collectEffectiveUpstreamTasks(upstreamSeeds, tasksById, task.id);
    const includedUpstreamIds = new Set(effectiveDeps.map(d => d.id));
    const upstreamHandoffs = effectiveDeps.slice(0, 6).map(dep => ({
      taskId: dep.id,
      title: dep.title,
      summary: dep.handoff?.summary ?? `Completed (${dep.evidenceIds.length} evidence record(s)).`,
      changedFiles: (dep.handoff?.changedFiles ?? dep.ownedPaths).slice(0, 12),
      contracts: (dep.handoff?.contracts ?? []).slice(0, 10),
      decisions: (dep.handoff?.decisions ?? []).slice(0, 6),
      ...(dep.handoff?.verifiedExports && Object.keys(dep.handoff.verifiedExports).length > 0
        ? { verifiedExports: dep.handoff.verifiedExports }
        : {})
    }));

    // Always provide Phase 0 grounded contract ledger for Phase 1..N tasks so cross-phase contracts never drift
    const sharedContracts = (task.phaseOrder ?? 0) > 0 || Boolean(task.repairForTaskId)
      ? buildPhase0ContractLedger(tasks, includedUpstreamIds)
      : undefined;

    const linkedReqs = blueprint
      ? blueprint.requirements
          .filter(r => (task.requirementIds ?? []).includes(r.id))
          .map(r => ({
            id: r.id,
            title: r.title,
            priority: r.priority,
            acceptanceCriteria: r.acceptanceCriteria.slice(0, 4)
          }))
      : [];

    const primaryName = task.primarySkill ?? task.skillIds[0] ?? null;
    const primarySkill = primaryName
      ? { name: primaryName, path: skillPathFor(primaryName), uri: `craftrig://skills/${primaryName}` }
      : null;
    const additionalSkills = task.skillIds
      .filter(s => s !== primaryName)
      .slice(0, 1)
      .map(s => ({ name: s, path: skillPathFor(s), uri: `craftrig://skills/${s}` }));

    const contentSkillUris = blueprint
      ? selectContentWritingSkills(blueprint).map(s => `craftrig://skills/${s}`)
      : [];
    const contentPolicy = blueprint?.contentPolicy
      ? {
          language: blueprint.contentPolicy.language,
          tone: blueprint.contentPolicy.tone,
          forbid3DCopy: blueprint.contentPolicy.forbid3DCopy,
          recommendedSkillUris: contentSkillUris
        }
      : null;

    const packet: CompactTaskPacket = {
      planId,
      planTitle: plan.title,
      task: {
        id: task.id,
        title: task.title,
        description: task.description,
        ownerRole: task.ownerRole,
        phaseId: task.phaseId ?? null,
        phaseName: task.phaseName ?? null,
        executionMode: task.executionMode ?? 'subagent',
        modelTier: task.modelTier ?? 'standard',
        ownedPaths: task.ownedPaths,
        recommendedPaths: task.recommendedPaths ?? [],
        requirementIds: task.requirementIds ?? []
      },
      primarySkill,
      additionalSkills,
      requirements: linkedReqs,
      upstreamHandoffs,
      ...(sharedContracts ? { sharedContracts } : {}),
      ...(failureContext ? { failureContext } : {}),
      groundingRules: GROUNDING_RULES,
      themePolicy: blueprint ? blueprint.themePolicy : null,
      ...(contentPolicy ? { contentPolicy } : {}),
      estimatedTokens: 0,
      tokenBudgetApplied: maxPacketTokens
    };

    let tokens = estimateTokens(packet);
    if (tokens > maxPacketTokens) {
      // Pass 1: trim verbose descriptions & decisions while preserving contracts, verifiedExports, ownedPaths, and failureContext
      packet.task.description = packet.task.description.slice(0, 360);
      packet.upstreamHandoffs = packet.upstreamHandoffs.map(h => ({
        ...h,
        summary: h.summary.slice(0, 160),
        decisions: h.decisions.slice(0, 2)
      }));
      if (packet.sharedContracts) {
        packet.sharedContracts.decisions = packet.sharedContracts.decisions.slice(0, 2);
      }
      tokens = estimateTokens(packet);
    }
    if (tokens > maxPacketTokens) {
      // Pass 2: cap upstream fan-in & symbol count per file while still preserving failureContext & ownedPaths
      packet.upstreamHandoffs = packet.upstreamHandoffs.slice(0, 4).map(h => {
        if (!h.verifiedExports) return h;
        const trimmedExports: Record<string, string[]> = {};
        for (const [file, syms] of Object.entries(h.verifiedExports).slice(0, 4)) {
          trimmedExports[file] = syms.slice(0, 6);
        }
        return { ...h, contracts: h.contracts.slice(0, 6), verifiedExports: trimmedExports };
      });
      if (packet.sharedContracts) {
        packet.sharedContracts.contracts = packet.sharedContracts.contracts.slice(0, 6);
        const trimmedShared: Record<string, string[]> = {};
        for (const [file, syms] of Object.entries(packet.sharedContracts.verifiedExports).slice(0, 4)) {
          trimmedShared[file] = syms.slice(0, 6);
        }
        packet.sharedContracts.verifiedExports = trimmedShared;
      }
      tokens = estimateTokens(packet);
    }
    packet.estimatedTokens = tokens;
    return packet;
  }

  private selectDisjointWave(ready: TaskNode[], limit: number, activeLockedPaths: readonly string[] = []): TaskNode[] {
    const selected: TaskNode[] = [];
    const claimedPaths: string[] = [...activeLockedPaths];
    let hasUnscopedTask = false;

    for (const task of ready) {
      if (selected.length >= limit) break;
      const candidatePaths = task.ownedPaths.length > 0 ? task.ownedPaths : (task.recommendedPaths ?? []);
      if (candidatePaths.length === 0) {
        // Never batch unscoped tasks concurrently with other tasks (prevents blind Compare/Overwrite collisions on shared files)
        if (selected.length > 0 || activeLockedPaths.length > 0 || hasUnscopedTask) continue;
        selected.push(task);
        hasUnscopedTask = true;
        break;
      }
      const conflictsWithActive = candidatePaths.some(p => activeLockedPaths.some(existing => pathsOverlap(p, existing)));
      if (conflictsWithActive) continue;
      const conflictsWithWave = candidatePaths.some(p => claimedPaths.some(existing => pathsOverlap(p, existing)));
      if (conflictsWithWave && selected.length > 0) continue;
      selected.push(task);
      claimedPaths.push(...candidatePaths);
    }
    return selected;
  }

  async next(
    planId: string,
    options: { approvePhaseId?: string; maxWaveSize?: number; includeTraceability?: boolean } = {}
  ): Promise<AutopilotNextResult> {
    if (options.approvePhaseId) {
      await this.taskService.approvePhase(planId, options.approvePhaseId);
    }

    // Trigger automatic lease expiration recovery first, then load entire plan slice in 1 query
    const readyTasks = await this.taskService.getReadyTasks(planId);
    const { plan, tasks, fileLocks, blueprint } = await this.taskService.getPlanChecklistBundle(planId);
    const traceability = computeRequirementTraceabilityFromSlice(tasks, blueprint);
    const traceabilitySummary = summarizeTraceability(traceability);
    const telemetrySummary = summarizeTelemetry(plan.telemetry);
    const includeFull = Boolean(options.includeTraceability);

    const optionalFullMeta = includeFull
      ? { traceability, telemetry: plan.telemetry ?? null }
      : {};

    const phases = plan.phases ?? [];
    const completedTaskIds = new Set(tasks.filter(t => t.status === 'completed').map(t => t.id));
    const phasesDone = phases.filter(p => p.taskIds.length > 0 && p.taskIds.every(id => completedTaskIds.has(id))).length;
    const tasksDone = completedTaskIds.size;
    const tasksTotal = tasks.length;
    const progress = {
      phasesDone,
      phasesTotal: phases.length || 1,
      tasksDone,
      tasksTotal,
      percentage: tasksTotal > 0 ? Math.round((tasksDone / tasksTotal) * 100) : 0
    };

    const currentPhaseSummary = phases.find(p => p.taskIds.some(id => !completedTaskIds.has(id))) ?? phases[phases.length - 1] ?? null;
    const phaseInfo = currentPhaseSummary
      ? { id: currentPhaseSummary.id, name: currentPhaseSummary.name, order: currentPhaseSummary.order }
      : null;

    const inProgressTasks = tasks
      .filter(t => t.status === 'in_progress')
      .map(t => ({
        taskId: t.id,
        title: t.title,
        claimedBy: t.claimedBy,
        leaseExpiresAt: t.leaseExpiresAt ?? null
      }));

    // 1a. Check BLOCKED tasks (INSUFFICIENT_CONTEXT / missing spec / human dependency) -> escalate cleanly WITHOUT burning repair budget!
    const blockedTasksRaw = tasks.filter(t => t.status === 'blocked');
    if (blockedTasksRaw.length > 0) {
      const blockedTasks: BlockedTaskInfo[] = blockedTasksRaw.map(t => ({
        taskId: t.id,
        title: t.title,
        claimedBy: t.claimedBy,
        reason: t.failureReason,
        insufficientContext: t.handoff?.insufficientContext ?? []
      }));
      const summaryLines = blockedTasks.map(b =>
        `"${b.title}": ${b.reason ?? 'Missing required context'}${b.insufficientContext.length ? ` [${b.insufficientContext.join('; ')}]` : ''}`
      );
      return {
        planId,
        state: 'needs_human',
        phase: phaseInfo,
        progress,
        deterministicChecks: [],
        dispatchWave: [],
        inProgressTasks,
        blockedTasks,
        humanPrompt: `Task blocked due to missing context/clarification (0 repair iterations consumed): ${summaryLines.join(' | ')}. Resolve the clarification, reopen the blocked task via craftrig_reopen_task, and call craftrig_autopilot_next.`,
        gateStatus: null,
        traceabilitySummary,
        telemetrySummary,
        ...optionalFullMeta,
        instructions: 'Pause and ask the user to resolve blockedTasks (INSUFFICIENT_CONTEXT). Do NOT fabricate answers or spend repair iterations. Once clarified, call craftrig_reopen_task on the blocked task and resume with craftrig_autopilot_next.'
      };
    }

    // 1b. Check FAILED tasks -> auto-create targeted repair or escalate if budget exhausted
    const failedTasks = tasks.filter(t => t.status === 'failed');
    if (failedTasks.length > 0) {
      const target = failedTasks[0]!;
      if (plan.repairIterations >= plan.maxRepairIterations) {
        return {
          planId,
          state: 'needs_human',
          phase: phaseInfo,
          progress,
          deterministicChecks: [],
          dispatchWave: [],
          inProgressTasks,
          humanPrompt: `Repair budget exhausted (${plan.repairIterations}/${plan.maxRepairIterations}) on "${target.title}": ${target.failureReason ?? 'unknown error'}. Human decision required.`,
          gateStatus: null,
          traceabilitySummary,
          telemetrySummary,
          ...optionalFullMeta,
          instructions: 'Pause autopilot and report the failure details and evidence to the user for manual direction.'
        };
      }

      const { repairTask } = await this.taskService.createTargetedRepairTask(
        planId,
        target.id,
        target.failureReason ?? 'Verification failed',
        target.evidenceIds,
        target.domains[0]
      );
      const packet = await this.buildCompactPacket(planId, repairTask.id);
      const primary = repairTask.primarySkill ?? repairTask.skillIds[0] ?? null;
      const ownedPaths = repairTask.recommendedPaths?.length ? repairTask.recommendedPaths : ['src'];
      const packetUri = `craftrig://plans/${planId}/tasks/${repairTask.id}/packet`;
      const waveItem: AutopilotWaveItem = {
        taskId: repairTask.id,
        title: repairTask.title,
        phaseId: repairTask.phaseId ?? null,
        phaseName: repairTask.phaseName ?? null,
        mode: 'subagent',
        ownerRole: repairTask.ownerRole,
        primarySkill: primary,
        skillPath: primary ? skillPathFor(primary) : null,
        skillUri: primary ? `craftrig://skills/${primary}` : null,
        ownedPaths,
        packetUri,
        modelTier: repairTask.modelTier ?? 'standard',
        requirementIds: repairTask.requirementIds ?? [],
        estimatedPacketTokens: packet.estimatedTokens,
        subagentBrief: buildSubagentBrief({
          taskId: repairTask.id,
          title: repairTask.title,
          ownerRole: repairTask.ownerRole,
          primarySkill: primary,
          packetUri,
          ownedPaths,
          requirementIds: repairTask.requirementIds ?? [],
          isRepair: true
        }),
        outputSchema: {
          requiredFields: ['taskId', 'status', 'evidenceIds', 'handoff'],
          handoffFields: ['summary', 'changedFiles', 'contracts', 'decisions', 'testsRun']
        }
      };

      return {
        planId,
        state: 'repair',
        phase: phaseInfo,
        progress,
        deterministicChecks: [],
        dispatchWave: [waveItem],
        inProgressTasks,
        humanPrompt: null,
        gateStatus: null,
        traceabilitySummary,
        telemetrySummary,
        ...optionalFullMeta,
        instructions: `Targeted repair created (iteration ${plan.repairIterations + 1}/${plan.maxRepairIterations}) with grounded failureContext. Claim and dispatch ONLY this 1 repair subagent using its subagentBrief + packetUri, complete it with verified evidence, then call autopilot_next to re-verify.`
      };
    }

    // 2. Check phase-gate autonomy pause
    if (plan.autonomyMode === 'phase-gate' && phases.length > 1) {
      const approved = new Set(plan.approvedPhaseIds ?? []);
      const finishedUnapproved = phases.find(p =>
        p.id !== 'final-assurance' &&
        p.taskIds.length > 0 &&
        p.taskIds.every(id => completedTaskIds.has(id)) &&
        !approved.has(p.id)
      );
      if (finishedUnapproved && tasksDone < tasksTotal) {
        return {
          planId,
          state: 'needs_human',
          phase: { id: finishedUnapproved.id, name: finishedUnapproved.name, order: finishedUnapproved.order },
          progress,
          deterministicChecks: [],
          dispatchWave: [],
          inProgressTasks,
          humanPrompt: `Phase "${finishedUnapproved.name}" is completed and verified. Review progress and call autopilot_next with approvePhaseId="${finishedUnapproved.id}" to proceed to the next phase.`,
          gateStatus: null,
          traceabilitySummary,
          telemetrySummary,
          ...optionalFullMeta,
          instructions: 'Present the completed phase summary to the user. Once approved, call craftrig_autopilot_next with approvePhaseId.'
        };
      }
    }

    // 3. Deterministic zero-token tool tasks FIRST before spawning any subagents
    const toolReady = readyTasks.filter(t => t.executionMode === 'tool');
    if (toolReady.length > 0) {
      const schemes: Array<'light' | 'dark'> =
        blueprint?.themePolicy.mode === 'light' ? ['light']
        : blueprint?.themePolicy.mode === 'dark' ? ['dark']
        : ['light', 'dark'];
      const routes = blueprint?.routes.length ? blueprint.routes : ['/'];

      const deterministicChecks: DeterministicCheckItem[] = toolReady.map(t => ({
        taskId: t.id,
        title: t.title,
        phaseId: t.phaseId ?? null,
        phaseName: t.phaseName ?? null,
        suggestedTools: [
          'localhost_ensure_dev_server',
          'localhost_inspect_responsive',
          'localhost_audit_visual_a11y'
        ],
        routes,
        colorSchemes: schemes,
        zeroSubagentTokenNote: 'Execute directly with MCP tools (0 subagent tokens). If all checks PASS, record evidence and complete_task without spawning QA subagents; if FAIL, complete_task with status="failed" + evidenceIds so autopilot spawns a single grounded repair subagent.'
      }));

      return {
        planId,
        state: 'verify',
        phase: phaseInfo,
        progress,
        deterministicChecks,
        dispatchWave: [],
        inProgressTasks,
        humanPrompt: null,
        gateStatus: null,
        traceabilitySummary,
        telemetrySummary,
        ...optionalFullMeta,
        instructions: 'Run deterministicChecks directly using MCP/CLI tools (no QA subagents needed if PASS). Claim each check task, record evidence, update matching quality checkpoints, complete_task, and call autopilot_next.'
      };
    }

    // 4. Dispatch subagent / inline wave (respecting maxSubagentsPerWave, active file locks & disjoint paths)
    const maxWave = Math.max(1, options.maxWaveSize ?? plan.maxSubagentsPerWave ?? this.defaultMaxParallelTasks);
    const waveTasks = this.selectDisjointWave(readyTasks, maxWave, fileLocks.map(l => l.path));
    if (waveTasks.length > 0) {
      const dispatchWave: AutopilotWaveItem[] = [];
      for (const t of waveTasks) {
        const packet = await this.buildCompactPacket(planId, t.id);
        const primary = t.primarySkill ?? t.skillIds[0] ?? null;
        const ownedPaths = t.ownedPaths.length > 0 ? t.ownedPaths : (t.recommendedPaths ?? ['src']);
        const packetUri = `craftrig://plans/${planId}/tasks/${t.id}/packet`;
        dispatchWave.push({
          taskId: t.id,
          title: t.title,
          phaseId: t.phaseId ?? null,
          phaseName: t.phaseName ?? null,
          mode: t.executionMode ?? 'subagent',
          ownerRole: t.ownerRole,
          primarySkill: primary,
          skillPath: primary ? skillPathFor(primary) : null,
          skillUri: primary ? `craftrig://skills/${primary}` : null,
          ownedPaths,
          packetUri,
          modelTier: t.modelTier ?? 'standard',
          requirementIds: t.requirementIds ?? [],
          estimatedPacketTokens: packet.estimatedTokens,
          subagentBrief: buildSubagentBrief({
            taskId: t.id,
            title: t.title,
            ownerRole: t.ownerRole,
            primarySkill: primary,
            packetUri,
            ownedPaths,
            requirementIds: t.requirementIds ?? [],
            isRepair: false
          }),
          outputSchema: {
            requiredFields: ['taskId', 'status', 'evidenceIds', 'handoff'],
            handoffFields: ['summary', 'changedFiles', 'contracts', 'decisions', 'testsRun']
          }
        });
      }

      return {
        planId,
        state: 'dispatch',
        phase: phaseInfo,
        progress,
        deterministicChecks: [],
        dispatchWave,
        inProgressTasks,
        humanPrompt: null,
        gateStatus: null,
        traceabilitySummary,
        telemetrySummary,
        ...optionalFullMeta,
        instructions: `Call craftrig_claim_ready_batch for these ${dispatchWave.length} disjoint task(s), dispatch each mode="subagent" task in parallel using its subagentBrief + packetUri (do NOT load skipped skills), complete_task with disk-verified handoff + evidence, then call craftrig_autopilot_next.`
      };
    }

    // 5. Tasks still in progress
    if (inProgressTasks.length > 0) {
      return {
        planId,
        state: 'waiting',
        phase: phaseInfo,
        progress,
        deterministicChecks: [],
        dispatchWave: [],
        inProgressTasks,
        humanPrompt: null,
        gateStatus: null,
        traceabilitySummary,
        telemetrySummary,
        ...optionalFullMeta,
        instructions: 'Wait for active subagent(s) to finish and call complete_task (or call heartbeat_task if long-running), then invoke autopilot_next.'
      };
    }

    // 6. All tasks completed -> evaluate quality gate
    const gate = await this.taskService.evaluateGate(planId);
    if (gate.status === 'pass') {
      const conventionalCommit = gate.conventionalCommit
        ?? await buildPlanConventionalCommit(await this.taskService.getPlan(planId), traceability, this.gitChangesReader);
      const fileSyncAudit = gate.fileSyncAudit
        ?? await this.taskService.buildFinalFileSyncAudit(planId, conventionalCommit.changedFiles);
      return {
        planId,
        state: 'done',
        phase: phaseInfo,
        progress: { ...progress, phasesDone: progress.phasesTotal, percentage: 100 },
        deterministicChecks: [],
        dispatchWave: [],
        inProgressTasks: [],
        humanPrompt: null,
        gateStatus: { status: gate.status, missing: gate.missing, failed: gate.failed },
        traceabilitySummary,
        traceability,
        telemetrySummary,
        telemetry: plan.telemetry ?? null,
        conventionalCommit,
        fileSyncAudit,
        instructions: 'All phases, requirements, and quality checkpoints PASSED with evidence. MANDATORY: (1) Report fileSyncAudit (verified files on disk + warn the user NOT to click Overwrite on stale/unsaved editor tabs; close with Don\'t Save or run File: Revert File) and (2) Include conventionalCommit.fullMessage (Conventional Commits 1.0.0) in your final output — NEVER run git push without explicit user authorization. Present the traceability matrix, telemetry report, and release handoff to the user. Optionally call craftrig_archive_plan to compress state and reclaim disk.'
      };
    }

    return {
      planId,
      state: 'verify',
      phase: phaseInfo,
      progress,
      deterministicChecks: [],
      dispatchWave: [],
      inProgressTasks: [],
      humanPrompt: null,
      gateStatus: { status: gate.status, missing: gate.missing, failed: gate.failed },
      traceabilitySummary,
      telemetrySummary,
      ...optionalFullMeta,
      instructions: `All execution tasks completed, but quality gate is blocked by: ${[...gate.missing, ...gate.failed].join(', ')}. Attach verified evidence via craftrig_update_quality_checkpoint and call autopilot_next.`
    };
  }

  async resume(planId: string): Promise<AutopilotNextResult & { recoveredLocksCount: number }> {
    const recovered = await this.taskService.recoverStaleLocks(planId);
    const nextState = await this.next(planId);
    return {
      ...nextState,
      recoveredLocksCount: recovered.recovered.length
    };
  }
}
