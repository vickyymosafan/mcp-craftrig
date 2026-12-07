import type { ProjectBlueprint, RequirementTraceabilityEntry } from '../domain/blueprint.js';
import type {
  EvidenceRecord,
  ExecutionPlan,
  FileLockRecord,
  PlanInsights,
  QualityCheckpoint,
  TaskNode
} from '../domain/models.js';
import { QUALITY_DIMENSIONS } from '../domain/models.js';
import { ValidationError } from '../domain/errors.js';
import { computeDownstreamMetrics } from '../domain/dag-validator.js';

export function buildInitialCheckpoints(plan: ExecutionPlan, timestamp: string): QualityCheckpoint[] {
  const checkpointSet = QUALITY_DIMENSIONS.filter(item => plan.checkpointIds.includes(item.id));
  return checkpointSet.map(item => ({
    id: `${plan.id}:${item.id}`,
    title: item.title,
    status: 'pending',
    required:
      item.required ||
      (item.id === 'motion' && plan.domains.includes('motion')) ||
      (item.id === '3d-rendering' && plan.domains.includes('threejs')),
    evidenceIds: [],
    reason: null,
    updatedAt: timestamp
  }));
}

export const MAX_GOOD_LCP_MS = 2500;
export const MAX_GOOD_CLS_SCORE = 0.1;

const NON_AUTHOR_QA_ROLES = new Set([
  'responsive-qa-agent',
  'visual-qa-agent',
  'functional-qa-agent',
  'design-qa-agent',
  'threejs-qa-agent',
  'accessibility-qa-agent',
  'security-qa-agent',
  'performance-qa-agent',
  'independent-assurance-lead',
  'release-lead',
  'discovery-lead',
  'governance-lead'
]);

const DETERMINISTIC_EVIDENCE_KINDS = new Set([
  'browser-report',
  'test-report',
  'build-log',
  'security-report'
]);

/**
 * Enforces the AGENTS.md independent-verification contract:
 * An implementation agent cannot self-approve a QA checkpoint using only manual-review evidence.
 * Deterministic tool artifacts (Playwright, axe, build/test/security reports) always pass without subagent tokens.
 */
export function validateIndependentVerification(
  dimension: string,
  attached: readonly EvidenceRecord[],
  planTasks: readonly TaskNode[]
): void {
  if (attached.length === 0) return;

  const hasDeterministicOrFallback = attached.some(ev =>
    ev.metadata.source === 'deterministic-tool' ||
    DETERMINISTIC_EVIDENCE_KINDS.has(ev.kind) ||
    ev.metadata.singleAgentFallback === true
  );
  if (hasDeterministicOrFallback) return;

  const implementationAuthors = new Set<string>();
  for (const task of planTasks) {
    if (task.status !== 'completed') continue;
    if (task.executionMode === 'tool') continue;
    if (!task.claimedBy?.trim()) continue;
    if (NON_AUTHOR_QA_ROLES.has(task.ownerRole) || task.ownerRole.endsWith('-qa-agent')) continue;
    implementationAuthors.add(task.claimedBy.trim().toLowerCase());
  }
  if (implementationAuthors.size === 0) return;

  const allSelfApproved = attached.every(ev =>
    implementationAuthors.has(ev.createdBy.trim().toLowerCase())
  );
  if (allSelfApproved) {
    const selfAuthor = attached[0]!.createdBy;
    throw new ValidationError(
      `Independent verification violation: agent "${selfAuthor}" authored implementation work in this plan and cannot self-approve "${dimension}" using manual-review evidence alone. Run deterministic QA tools or delegate verification to an independent reviewer agent (or record metadata.singleAgentFallback=true when single-agent fallback is required).`
    );
  }
}

export function validateVisualOrA11yCheckpointEvidence(dimension: string, attached: readonly EvidenceRecord[]): void {
  if (dimension === 'performance') {
    const browserReports = attached.filter(ev => ev.kind === 'browser-report');
    for (const report of browserReports) {
      const maxLcpMs = typeof report.metadata.maxLcpMs === 'number' ? report.metadata.maxLcpMs : null;
      const maxClsScore = typeof report.metadata.maxClsScore === 'number' ? report.metadata.maxClsScore : null;
      if (maxLcpMs !== null && maxLcpMs > MAX_GOOD_LCP_MS) {
        throw new ValidationError(
          `Cannot mark performance PASS while browser report LCP (${maxLcpMs}ms) exceeds the ${MAX_GOOD_LCP_MS}ms budget.`
        );
      }
      if (maxClsScore !== null && maxClsScore > MAX_GOOD_CLS_SCORE) {
        throw new ValidationError(
          `Cannot mark performance PASS while browser report CLS (${maxClsScore}) exceeds the ${MAX_GOOD_CLS_SCORE} budget.`
        );
      }
      if (report.metadata.overallStatus === 'fail') {
        throw new ValidationError('Cannot mark performance PASS using a failing browser report.');
      }
    }
    return;
  }

  if (dimension !== 'typography-color' && dimension !== 'accessibility') return;

  if (attached.every(ev => ev.kind === 'screenshot')) {
    throw new ValidationError(
      `Cannot mark ${dimension} PASS using screenshot evidence alone; run localhost_audit_visual_a11y or attach verified contrast/a11y audit evidence.`
    );
  }

  const visualA11yReports = attached.filter(
    ev => ev.kind === 'browser-report' && ev.metadata.auditType === 'visual-a11y'
  );
  const nonVisualBrowserReports = attached.filter(
    ev => ev.kind === 'browser-report' && ev.metadata.auditType !== 'visual-a11y'
  );

  if (visualA11yReports.length === 0 && nonVisualBrowserReports.length > 0) {
    throw new ValidationError(
      `Cannot mark ${dimension} PASS using responsive/interaction browser reports alone; run localhost_audit_visual_a11y first.`
    );
  }

  for (const report of visualA11yReports) {
    const contrastViolations = Number(report.metadata.totalContrastViolations ?? 0);
    const axeViolations = Number(report.metadata.totalAxeViolations ?? 0);
    const keyboardFocusIssues = Number(report.metadata.totalKeyboardFocusIssues ?? 0);
    const hydrationWarnings = Number(report.metadata.totalHydrationWarnings ?? 0);
    const contentCopyErrors = Number(report.metadata.totalContentCopyErrors ?? 0);
    if (
      report.metadata.overallStatus !== 'pass' ||
      contrastViolations > 0 ||
      axeViolations > 0 ||
      contentCopyErrors > 0 ||
      (dimension === 'accessibility' && (keyboardFocusIssues > 0 || hydrationWarnings > 0))
    ) {
      throw new ValidationError(
        `Cannot mark ${dimension} PASS while visual-a11y audit reports failures (status=${String(report.metadata.overallStatus)}, contrastViolations=${contrastViolations}, axeViolations=${axeViolations}, keyboardFocusIssues=${keyboardFocusIssues}, hydrationWarnings=${hydrationWarnings}, contentCopyErrors=${contentCopyErrors}).`
      );
    }

    const expectedSchemes = Array.isArray(report.metadata.expectedColorSchemes)
      ? report.metadata.expectedColorSchemes.map(String)
      : [];
    const testedSchemes = Array.isArray(report.metadata.testedColorSchemes)
      ? new Set(report.metadata.testedColorSchemes.map(String))
      : new Set<string>();
    if (expectedSchemes.some(scheme => !testedSchemes.has(scheme))) {
      throw new ValidationError(
        `Cannot mark ${dimension} PASS: visual-a11y audit did not test all expected color schemes.`
      );
    }
  }
}

export function computeRequirementTraceabilityFromSlice(
  tasks: readonly TaskNode[],
  blueprint: ProjectBlueprint | null
): RequirementTraceabilityEntry[] {
  if (!blueprint) return [];
  return blueprint.requirements.map(req => {
    const linkedTasks = tasks.filter(t => (t.requirementIds ?? []).includes(req.id));
    const completedTasks = linkedTasks.filter(t => t.status === 'completed');
    const evidenceIds = [...new Set(completedTasks.flatMap(t => t.evidenceIds))];
    return {
      requirementId: req.id,
      phaseId: req.phaseId,
      title: req.title,
      priority: req.priority,
      taskIds: linkedTasks.map(t => t.id),
      completedTaskIds: completedTasks.map(t => t.id),
      evidenceIds,
      verified: linkedTasks.length > 0 && completedTasks.length === linkedTasks.length && evidenceIds.length > 0
    };
  });
}

export function evaluateGateChecks(
  tasks: readonly TaskNode[],
  checkpoints: readonly QualityCheckpoint[],
  evidence: readonly EvidenceRecord[]
): { incomplete: boolean; missing: string[]; failed: string[] } {
  const evidenceById = new Map(evidence.map(item => [item.id, item]));
  const tasksById = new Map(tasks.map(task => [task.id, task]));

  const pendingTasks = tasks
    .filter(task => task.status === 'pending' || task.status === 'in_progress')
    .map(task => `Task: ${task.title}`);
  const failedTasks = tasks
    .filter(task => task.status === 'blocked' || task.status === 'failed' || task.status === 'cancelled')
    .map(task => `Task: ${task.title}`);

  const missing = [
    ...pendingTasks,
    ...checkpoints.filter(item => item.required && item.status === 'pending').map(item => item.title)
  ];
  const failed = [
    ...failedTasks,
    ...checkpoints.filter(item => item.required && (item.status === 'fail' || item.status === 'blocked')).map(item => item.title)
  ];
  const invalidNA = checkpoints
    .filter(item => item.required && item.status === 'not_applicable' && !item.reason?.trim())
    .map(item => item.title);
  const passWithoutEvidence = checkpoints
    .filter(item => item.required && item.status === 'pass' && (item.evidenceIds.length === 0 || item.evidenceIds.some(id => !evidenceById.has(id))))
    .map(item => item.title);
  const staleEvidence = checkpoints
    .filter(item => {
      if (!item.required || item.status !== 'pass') return false;
      return item.evidenceIds.some(id => {
        const ev = evidenceById.get(id);
        if (!ev || !ev.taskId) return false;
        const linkedTask = tasksById.get(ev.taskId);
        return Boolean(linkedTask && linkedTask.status !== 'completed');
      });
    })
    .map(item => `${item.title} (stale evidence linked to non-completed task)`);

  const allFailed = [...failed, ...invalidNA, ...passWithoutEvidence, ...staleEvidence];
  return {
    incomplete: missing.length + allFailed.length > 0,
    missing,
    failed: allFailed
  };
}

export function computePlanInsightsFromSlice(
  plan: ExecutionPlan,
  tasks: readonly TaskNode[],
  planLocks: readonly FileLockRecord[]
): PlanInsights {
  const tasksById = new Map(tasks.map(t => [t.id, t]));
  const totalTasks = tasks.length;
  const completedTasks = tasks.filter(t => t.status === 'completed').length;
  const inProgressTasks = tasks.filter(t => t.status === 'in_progress').length;
  const pendingTasks = tasks.filter(t => t.status === 'pending').length;
  const failedOrBlockedTasks = tasks.filter(t => t.status === 'failed' || t.status === 'blocked').length;
  const completionPercentage = totalTasks > 0 ? Math.round((completedTasks / totalTasks) * 100) : 0;

  const metrics = computeDownstreamMetrics(tasks);

  const unfinishedMap = new Map<string, TaskNode>();
  for (const task of tasks) {
    if (task.status !== 'completed') unfinishedMap.set(task.id, task);
  }

  let criticalPath: PlanInsights['criticalPath'] = { taskIds: [], taskTitles: [], length: 0 };
  if (unfinishedMap.size > 0) {
    const memoPath = new Map<string, string[]>();
    const getLongestPath = (id: string): string[] => {
      const existing = memoPath.get(id);
      if (existing) return existing;
      const taskMetric = metrics.get(id);
      const unfinishedDependents = (taskMetric?.directDependents ?? []).filter(depId => unfinishedMap.has(depId));

      let bestChildPath: string[] = [];
      for (const depId of unfinishedDependents) {
        const childPath = getLongestPath(depId);
        if (childPath.length > bestChildPath.length) bestChildPath = childPath;
      }

      const fullPath = [id, ...bestChildPath];
      memoPath.set(id, fullPath);
      return fullPath;
    };

    let bestPath: string[] = [];
    for (const id of unfinishedMap.keys()) {
      const candidate = getLongestPath(id);
      if (candidate.length > bestPath.length) bestPath = candidate;
    }

    criticalPath = {
      taskIds: bestPath,
      taskTitles: bestPath.map(id => tasksById.get(id)?.title ?? id),
      length: bestPath.length
    };
  }

  const bottlenecks = tasks
    .filter(t => t.status !== 'completed')
    .sort((a, b) => (metrics.get(b.id)?.transitiveCount ?? 0) - (metrics.get(a.id)?.transitiveCount ?? 0))
    .slice(0, 5)
    .map(t => ({
      taskId: t.id,
      title: t.title,
      status: t.status,
      claimedBy: t.claimedBy,
      downstreamDependentCount: metrics.get(t.id)?.transitiveCount ?? 0,
      ownedPaths: t.ownedPaths
    }));

  const activeLocksCount = planLocks.length;
  const lockContentionRisk: 'low' | 'moderate' | 'high' =
    failedOrBlockedTasks > 1 && activeLocksCount > 0
      ? 'high'
      : activeLocksCount >= 6 || (failedOrBlockedTasks > 0 && activeLocksCount > 0)
        ? 'moderate'
        : 'low';

  const recommendedActions: PlanInsights['recommendedActions'] = [];
  for (const troubled of tasks.filter(t => t.status === 'blocked' || t.status === 'failed')) {
    recommendedActions.push({
      type: 'unblock_task',
      priority: 'urgent',
      message: `Task "${troubled.title}" is ${troubled.status} (${troubled.failureReason ?? 'no failure reason provided'}). Reopen or unblock to resume workflow.`,
      targetTaskIds: [troubled.id]
    });
  }

  if (plan.repairIterations >= plan.maxRepairIterations) {
    recommendedActions.push({
      type: 'escalate_budget',
      priority: 'urgent',
      message: `Plan reached repair iteration limit (${plan.repairIterations}/${plan.maxRepairIterations}). Escalate to human review before proceeding.`
    });
  }

  const readyTasks = tasks.filter(task =>
    task.status === 'pending' && task.dependsOn.every(depId => tasksById.get(depId)?.status === 'completed')
  );
  if (readyTasks.length > 0) {
    const sortedReady = [...readyTasks].sort(
      (a, b) => (metrics.get(b.id)?.transitiveCount ?? 0) - (metrics.get(a.id)?.transitiveCount ?? 0)
    );
    recommendedActions.push({
      type: 'delegate_ready_tasks',
      priority: 'high',
      message: `${sortedReady.length} task(s) ready for delegation. Priority critical path task: "${sortedReady[0]!.title}".`,
      targetTaskIds: sortedReady.map(t => t.id)
    });
  }

  if (completedTasks === totalTasks && totalTasks > 0) {
    recommendedActions.push({
      type: 'evaluate_gate',
      priority: 'high',
      message: 'All plan execution tasks are completed. Evaluate quality gate via craftrig_evaluate_quality_gate.'
    });
  }

  return {
    planId: plan.id,
    totalTasks,
    completedTasks,
    inProgressTasks,
    pendingTasks,
    failedOrBlockedTasks,
    completionPercentage,
    criticalPath,
    bottlenecks,
    activeLocksCount,
    lockContentionRisk,
    recommendedActions
  };
}
