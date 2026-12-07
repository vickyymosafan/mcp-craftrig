import { randomUUID } from 'node:crypto';
import type {
  AutonomyMode,
  ProjectBlueprint,
  RequirementTraceabilityEntry,
  TaskHandoff
} from '../domain/blueprint.js';
import type {
  StateRepository,
  GitChangesReaderPort,
  WorkingTreeChanges,
  FileFingerprinterPort,
  PlanStateSlice
} from '../domain/ports.js';
import type { ConventionalCommitArtifact } from '../domain/conventional-commit.js';
import type {
  BatchClaimItem,
  BatchClaimResult,
  EvidenceRecord,
  ExecutionPlan,
  FileLockRecord,
  PlanInsights,
  QualityCheckpoint,
  ServerProcessRecord,
  TaskNode,
  TaskStatus,
  WorkDomain
} from '../domain/models.js';
import { ConflictError, NotFoundError, ValidationError } from '../domain/errors.js';
import { normalizeOwnedPath, normalizeOwnedPaths, pathsOverlap } from '../domain/file-ownership.js';
import { computeDownstreamMetrics } from '../domain/dag-validator.js';
import { buildPlanConventionalCommit, type CommitOverrides } from './commit-message-builder.js';
import { buildFinalFileSyncAudit, type FinalFileSyncAudit } from './final-file-sync-audit.js';
import { TaskPlanner, type CreatePlanInput } from './task-planner.js';
import { selectTaskEffortProfile } from './skill-router.js';
import { groundTaskHandoff } from './handoff-grounder.js';
import {
  acquireTaskLocks,
  autoRecoverExpiredLeases,
  capturePathFingerprints,
  ensureFileLocks,
  evaluateFileSyncEntries,
  inspectLocksDrift,
  releaseLocksForTasks,
  type FileSyncCheckResult,
  type FileSyncEntry,
  type ListFileLocksFilter
} from './file-lock-manager.js';
import {
  buildInitialCheckpoints,
  computePlanInsightsFromSlice,
  computeRequirementTraceabilityFromSlice,
  evaluateGateChecks,
  validateIndependentVerification,
  validateVisualOrA11yCheckpointEvidence
} from './plan-analytics.js';

export type { ListFileLocksFilter, FileSyncEntry, FileSyncCheckResult };

const now = () => new Date().toISOString();

export class TaskService {
  constructor(
    private readonly repository: StateRepository,
    private readonly planner = new TaskPlanner(),
    private readonly gitChangesReader?: GitChangesReaderPort,
    private readonly fileFingerprinter?: FileFingerprinterPort
  ) {}

  async createPlan(input: CreatePlanInput): Promise<{ plan: ExecutionPlan; tasks: TaskNode[]; checkpoints: QualityCheckpoint[] }> {
    const { plan, tasks } = this.planner.create(input);
    const checkpoints = buildInitialCheckpoints(plan, now());
    await this.repository.transact(state => {
      state.plans[plan.id] = plan;
      for (const task of tasks) state.tasks[task.id] = task;
      for (const checkpoint of checkpoints) state.checkpoints[checkpoint.id] = checkpoint;
    });
    return { plan, tasks, checkpoints };
  }

  async createPlanFromBlueprint(
    blueprint: ProjectBlueprint,
    options: {
      autonomyMode?: AutonomyMode;
      maxRepairIterations?: number;
      maxSubagentsPerWave?: number;
      tokenBudget?: number | null;
    } = {}
  ): Promise<{ plan: ExecutionPlan; tasks: TaskNode[]; checkpoints: QualityCheckpoint[]; blueprint: ProjectBlueprint }> {
    const { plan, tasks } = this.planner.createFromBlueprint(blueprint, options);
    const checkpoints = buildInitialCheckpoints(plan, now());

    await this.repository.transact(state => {
      state.blueprints = state.blueprints ?? {};
      state.blueprints[blueprint.id] = blueprint;
      state.plans[plan.id] = plan;
      for (const task of tasks) state.tasks[task.id] = task;
      for (const checkpoint of checkpoints) state.checkpoints[checkpoint.id] = checkpoint;
    });

    return { plan, tasks, checkpoints, blueprint };
  }

  async getBlueprint(blueprintId: string): Promise<ProjectBlueprint> {
    const state = await this.repository.read();
    const bp = state.blueprints?.[blueprintId];
    if (!bp) throw new NotFoundError('Blueprint', blueprintId);
    return bp;
  }

  private async loadPlanSlice(planId: string): Promise<PlanStateSlice & { plan: ExecutionPlan }> {
    if (this.repository.readPlanSlice) {
      const slice = await this.repository.readPlanSlice(planId);
      if (!slice.plan) throw new NotFoundError('Plan', planId);
      return { ...slice, plan: slice.plan };
    }
    const state = await this.repository.read();
    const plan = state.plans[planId];
    if (!plan) throw new NotFoundError('Plan', planId);
    return {
      plan,
      tasks: plan.taskIds.map(id => state.tasks[id]).filter((task): task is TaskNode => Boolean(task)),
      checkpoints: plan.checkpointIds
        .map(id => state.checkpoints[`${plan.id}:${id}`])
        .filter((item): item is QualityCheckpoint => Boolean(item)),
      evidence: Object.values(state.evidence)
        .filter(item => item.planId === planId)
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
      fileLocks: Object.values(state.fileLocks ?? {})
        .filter(lock => lock.planId === planId)
        .sort((a, b) => a.path.localeCompare(b.path)),
      blueprint: plan.blueprintId ? (state.blueprints?.[plan.blueprintId] ?? null) : null
    };
  }

  async getPlanChecklistBundle(planId: string): Promise<PlanStateSlice & { plan: ExecutionPlan }> {
    return this.loadPlanSlice(planId);
  }

  async getPlan(planId: string): Promise<{ plan: ExecutionPlan; tasks: TaskNode[]; checkpoints: QualityCheckpoint[] }> {
    const { plan, tasks, checkpoints } = await this.loadPlanSlice(planId);
    return { plan, tasks, checkpoints };
  }

  async getEvidenceForPlan(planId: string): Promise<EvidenceRecord[]> {
    const { evidence } = await this.loadPlanSlice(planId);
    return evidence;
  }

  async getReadyTasks(planId: string): Promise<TaskNode[]> {
    return this.repository.transact(state => {
      autoRecoverExpiredLeases(state);
      const plan = state.plans[planId];
      if (!plan) throw new NotFoundError('Plan', planId);
      const planTasks = plan.taskIds.map(id => state.tasks[id]).filter((task): task is TaskNode => Boolean(task));
      const readyTasks = planTasks.filter(task =>
        task.status === 'pending' && task.dependsOn.every(depId => state.tasks[depId]?.status === 'completed')
      );
      if (readyTasks.length <= 1) return readyTasks;

      const metrics = computeDownstreamMetrics(planTasks);
      return [...readyTasks].sort((a, b) => {
        const metricA = metrics.get(a.id) ?? { transitiveCount: 0, maxDepth: 0 };
        const metricB = metrics.get(b.id) ?? { transitiveCount: 0, maxDepth: 0 };
        if (metricB.transitiveCount !== metricA.transitiveCount) return metricB.transitiveCount - metricA.transitiveCount;
        if (metricB.maxDepth !== metricA.maxDepth) return metricB.maxDepth - metricA.maxDepth;
        return 0;
      });
    });
  }

  async getPlanInsights(planId: string): Promise<PlanInsights> {
    const { plan, tasks, fileLocks } = await this.loadPlanSlice(planId);
    return computePlanInsightsFromSlice(plan, tasks, fileLocks);
  }

  async claimTask(taskId: string, agentId: string, ownedPaths?: readonly string[], leaseTimeoutMs?: number): Promise<TaskNode> {
    if (!agentId.trim()) throw new ValidationError('agentId must not be empty.');
    const fingerprints = ownedPaths ? await capturePathFingerprints(ownedPaths, this.fileFingerprinter) : undefined;
    return this.repository.transact(state => {
      autoRecoverExpiredLeases(state);
      const task = state.tasks[taskId];
      if (!task) throw new NotFoundError('Task', taskId);
      if (task.status !== 'pending') throw new ConflictError(`Task cannot be claimed from status ${task.status}.`);
      const blockedBy = task.dependsOn.filter(id => state.tasks[id]?.status !== 'completed');
      if (blockedBy.length) throw new ConflictError(`Task dependencies are not complete: ${blockedBy.join(', ')}`);
      const timestamp = now();
      const leaseMs = leaseTimeoutMs ?? (15 * 60 * 1000);
      const leaseExpiresAt = new Date(Date.now() + leaseMs).toISOString();
      const targetPaths = ownedPaths !== undefined ? ownedPaths : (task.ownedPaths ?? []);
      const lockedPaths = acquireTaskLocks(state, task, agentId, targetPaths, timestamp, leaseExpiresAt, fingerprints);
      const updated: TaskNode = {
        ...task,
        ownedPaths: lockedPaths,
        status: 'in_progress',
        claimedBy: agentId,
        updatedAt: timestamp,
        leaseExpiresAt,
        leaseTimeoutMs: leaseMs,
        attemptCount: (task.attemptCount ?? 0) + 1
      };
      state.tasks[taskId] = updated;
      const plan = state.plans[task.planId];
      if (plan) state.plans[task.planId] = { ...plan, updatedAt: timestamp };
      return updated;
    });
  }

  async claimReadyBatch(planId: string, claims: readonly BatchClaimItem[]): Promise<BatchClaimResult> {
    if (claims.length === 0) throw new ValidationError('At least one claim request is required.');
    const preRead = await this.repository.read();
    const candidatePathsToFingerprint: string[] = [];
    for (const item of claims) {
      const t = preRead.tasks[item.taskId];
      const paths = item.ownedPaths !== undefined
        ? item.ownedPaths
        : (t?.ownedPaths?.length ? t.ownedPaths : (claims.length > 1 ? (t?.recommendedPaths ?? []) : []));
      candidatePathsToFingerprint.push(...paths);
    }
    const fingerprints = await capturePathFingerprints(candidatePathsToFingerprint, this.fileFingerprinter);

    return this.repository.transact(state => {
      autoRecoverExpiredLeases(state);
      const plan = state.plans[planId];
      if (!plan) throw new NotFoundError('Plan', planId);

      const claimedTasks: TaskNode[] = [];
      const failedTasks: Array<{ taskId: string; reason: string }> = [];
      const acquiredLocks: string[] = [];
      const timestamp = now();

      for (const item of claims) {
        if (!item.agentId?.trim()) {
          failedTasks.push({ taskId: item.taskId, reason: 'agentId must not be empty.' });
          continue;
        }
        const task = state.tasks[item.taskId];
        if (!task) {
          failedTasks.push({ taskId: item.taskId, reason: `Task ${item.taskId} not found.` });
          continue;
        }
        if (task.planId !== planId) {
          failedTasks.push({ taskId: item.taskId, reason: `Task ${item.taskId} does not belong to plan ${planId}.` });
          continue;
        }
        if (task.status !== 'pending') {
          failedTasks.push({ taskId: item.taskId, reason: `Task cannot be claimed from status ${task.status}.` });
          continue;
        }
        const blockedBy = task.dependsOn.filter(id => state.tasks[id]?.status !== 'completed');
        if (blockedBy.length > 0) {
          failedTasks.push({ taskId: item.taskId, reason: `Dependencies not complete: ${blockedBy.join(', ')}` });
          continue;
        }

        const leaseMs = item.leaseTimeoutMs ?? (15 * 60 * 1000);
        const leaseExpiresAt = new Date(Date.now() + leaseMs).toISOString();
        const targetPaths = item.ownedPaths !== undefined
          ? item.ownedPaths
          : (task.ownedPaths.length > 0 ? task.ownedPaths : (claims.length > 1 ? (task.recommendedPaths ?? []) : []));

        try {
          const lockedPaths = acquireTaskLocks(state, task, item.agentId, targetPaths, timestamp, leaseExpiresAt, fingerprints);
          acquiredLocks.push(...lockedPaths);
          const updated: TaskNode = {
            ...task,
            ownedPaths: lockedPaths,
            status: 'in_progress',
            claimedBy: item.agentId,
            updatedAt: timestamp,
            leaseExpiresAt,
            leaseTimeoutMs: leaseMs,
            attemptCount: (task.attemptCount ?? 0) + 1
          };
          state.tasks[task.id] = updated;
          claimedTasks.push(updated);
        } catch (err) {
          failedTasks.push({ taskId: item.taskId, reason: err instanceof Error ? err.message : String(err) });
        }
      }

      if (claimedTasks.length > 0) {
        state.plans[planId] = { ...plan, updatedAt: timestamp };
      }

      return { claimedTasks, failedTasks, acquiredLocks };
    });
  }

  async heartbeatTask(taskId: string, agentId: string, extendMs = 15 * 60 * 1000): Promise<TaskNode> {
    if (!agentId.trim()) throw new ValidationError('agentId must not be empty.');
    const timestamp = now();
    const leaseExpiresAt = new Date(Date.now() + extendMs).toISOString();
    if (this.repository.updateTaskLeaseDirect) {
      return this.repository.updateTaskLeaseDirect(taskId, agentId, timestamp, leaseExpiresAt, extendMs);
    }
    return this.repository.transact(state => {
      const task = state.tasks[taskId];
      if (!task) throw new NotFoundError('Task', taskId);
      if (task.status !== 'in_progress') throw new ConflictError(`Task must be in_progress to heartbeat. Current: ${task.status}`);
      if (task.claimedBy !== agentId) throw new ConflictError(`Task is claimed by "${task.claimedBy ?? 'unassigned'}", not "${agentId}".`);

      const updated: TaskNode = { ...task, updatedAt: timestamp, leaseExpiresAt, leaseTimeoutMs: extendMs };
      state.tasks[taskId] = updated;

      const fileLocks = ensureFileLocks(state);
      for (const lock of Object.values(fileLocks)) {
        if (lock.taskId === taskId) lock.expiresAt = leaseExpiresAt;
      }

      const plan = state.plans[task.planId];
      if (plan) state.plans[task.planId] = { ...plan, updatedAt: timestamp };
      return updated;
    });
  }

  async acquireFileLocks(taskId: string, agentId: string, paths: readonly string[]): Promise<{ task: TaskNode; locks: FileLockRecord[] }> {
    if (!agentId.trim()) throw new ValidationError('agentId must not be empty.');
    if (paths.length === 0) throw new ValidationError('At least one workspace-relative path is required.');
    const fingerprints = await capturePathFingerprints(paths, this.fileFingerprinter);
    return this.repository.transact(state => {
      const task = state.tasks[taskId];
      if (!task) throw new NotFoundError('Task', taskId);
      if (task.status !== 'in_progress') throw new ConflictError(`Task must be in_progress to acquire file locks. Current: ${task.status}`);
      if (task.claimedBy !== agentId) throw new ConflictError(`Task is claimed by "${task.claimedBy ?? 'unassigned'}", not "${agentId}".`);
      const timestamp = now();
      const acquiredPaths = acquireTaskLocks(state, task, agentId, paths, timestamp, task.leaseExpiresAt, fingerprints);
      const ownedPaths = normalizeOwnedPaths([...(task.ownedPaths ?? []), ...acquiredPaths]);
      const updated: TaskNode = { ...task, ownedPaths, updatedAt: timestamp };
      state.tasks[taskId] = updated;
      const plan = state.plans[task.planId];
      if (plan) state.plans[task.planId] = { ...plan, updatedAt: timestamp };
      const fileLocks = ensureFileLocks(state);
      return { task: updated, locks: acquiredPaths.map(lockPath => fileLocks[lockPath]!) };
    });
  }

  async releaseFileLocks(taskId: string, agentId: string, paths?: readonly string[]): Promise<{ task: TaskNode; releasedPaths: string[] }> {
    if (!agentId.trim()) throw new ValidationError('agentId must not be empty.');
    if (paths !== undefined && paths.length === 0) {
      throw new ValidationError('When paths are provided to release, at least one path is required.');
    }
    return this.repository.transact(state => {
      const task = state.tasks[taskId];
      if (!task) throw new NotFoundError('Task', taskId);
      if (task.status !== 'in_progress') throw new ConflictError(`Task must be in_progress to release file locks. Current: ${task.status}`);
      if (task.claimedBy !== agentId) throw new ConflictError(`Task is claimed by "${task.claimedBy ?? 'unassigned'}", not "${agentId}".`);
      const fileLocks = ensureFileLocks(state);
      const targetLowerSet = paths !== undefined ? new Set(normalizeOwnedPaths(paths).map(p => p.toLowerCase())) : null;
      const releasedPaths: string[] = [];
      for (const [lockPath, lock] of Object.entries(fileLocks)) {
        if (lock.taskId === taskId && (targetLowerSet === null || targetLowerSet.has(lockPath.toLowerCase()))) {
          delete fileLocks[lockPath];
          releasedPaths.push(lockPath);
        }
      }
      const nextOwned = targetLowerSet === null
        ? []
        : (task.ownedPaths ?? []).filter(ownedPath => !targetLowerSet.has(ownedPath.toLowerCase()));
      const timestamp = now();
      const updated: TaskNode = { ...task, ownedPaths: nextOwned, updatedAt: timestamp };
      state.tasks[taskId] = updated;
      const plan = state.plans[task.planId];
      if (plan) state.plans[task.planId] = { ...plan, updatedAt: timestamp };
      return { task: updated, releasedPaths: releasedPaths.sort() };
    });
  }

  async checkFileSync(input: { paths: readonly string[]; taskId?: string; agentId?: string }): Promise<FileSyncCheckResult> {
    if (input.paths.length === 0) {
      throw new ValidationError('At least one workspace-relative path is required for checkFileSync.');
    }
    const state = await this.repository.read();
    return evaluateFileSyncEntries({
      paths: input.paths,
      activeLocks: Object.values(state.fileLocks ?? {}),
      ...(input.taskId !== undefined ? { taskId: input.taskId } : {}),
      ...(input.agentId !== undefined ? { agentId: input.agentId } : {}),
      ...(this.fileFingerprinter ? { fileFingerprinter: this.fileFingerprinter } : {})
    });
  }

  async inspectLocksHealth(planId?: string): Promise<{
    locks: FileLockRecord[];
    expiredLocks: FileLockRecord[];
    driftedLocks: Array<{ path: string; status: 'drifted_on_disk' | 'deleted_on_disk'; detail: string }>;
  }> {
    const state = await this.repository.read();
    const locks = Object.values(state.fileLocks ?? {})
      .filter(lock => (planId ? lock.planId === planId : true))
      .sort((a, b) => a.path.localeCompare(b.path));
    const nowMs = Date.now();
    const expiredLocks = locks.filter(l => l.expiresAt && nowMs > Date.parse(l.expiresAt));
    const driftedLocks = await inspectLocksDrift(locks, this.fileFingerprinter);
    return { locks, expiredLocks, driftedLocks };
  }

  async listFileLocks(filter?: ListFileLocksFilter): Promise<FileLockRecord[]> {
    const targetPath = filter?.path !== undefined ? normalizeOwnedPath(filter.path) : null;
    const state = await this.repository.read();
    return Object.values(state.fileLocks ?? {})
      .filter(lock => (filter?.planId ? lock.planId === filter.planId : true))
      .filter(lock => (filter?.taskId ? lock.taskId === filter.taskId : true))
      .filter(lock => (targetPath !== null ? pathsOverlap(lock.path, targetPath) : true))
      .sort((a, b) => a.path.localeCompare(b.path));
  }

  async recoverStaleLocks(planId?: string, maxAgeMs = 30 * 60 * 1000): Promise<{ recovered: FileLockRecord[]; message: string }> {
    return this.repository.transact(state => {
      const fileLocks = ensureFileLocks(state);
      const currentTime = Date.now();
      const recovered: FileLockRecord[] = [];
      autoRecoverExpiredLeases(state, currentTime);

      for (const [lockPath, lock] of Object.entries(fileLocks)) {
        if (planId && lock.planId !== planId) continue;
        const task = state.tasks[lock.taskId];
        const isOrphaned = !task || task.status !== 'in_progress';
        const lockAge = currentTime - Date.parse(lock.acquiredAt);
        const isExpiredByAge = Number.isFinite(lockAge) && lockAge > maxAgeMs;
        const isExpiredByLease = lock.expiresAt ? currentTime > Date.parse(lock.expiresAt) : false;

        if (isOrphaned || isExpiredByAge || isExpiredByLease) {
          delete fileLocks[lockPath];
          recovered.push(lock);
          if (task && task.ownedPaths.includes(lockPath)) {
            task.ownedPaths = task.ownedPaths.filter(p => p !== lockPath);
            task.updatedAt = now();
          }
        }
      }

      return {
        recovered,
        message: recovered.length > 0
          ? `Successfully recovered ${recovered.length} stale or orphaned file lock(s).`
          : 'No stale or orphaned file locks detected.'
      };
    });
  }

  async completeTask(
    taskId: string,
    status: Extract<TaskStatus, 'completed' | 'blocked' | 'failed'>,
    evidenceIds: string[] = [],
    reason: string | null = null,
    handoff: TaskHandoff | null = null
  ): Promise<TaskNode> {
    let groundedHandoff: TaskHandoff | null = handoff;
    if (status === 'completed' && handoff !== null && handoff.changedFiles.length > 0) {
      const snapshot = await this.repository.read();
      const peerActiveLocks = Object.values(snapshot.fileLocks ?? {}).filter(lock => lock.taskId !== taskId);
      groundedHandoff = await groundTaskHandoff({
        taskId,
        handoff,
        peerActiveLocks,
        ...(this.fileFingerprinter ? { fileFingerprinter: this.fileFingerprinter } : {}),
        ...(this.gitChangesReader ? { gitChangesReader: this.gitChangesReader } : {})
      });
    }

    return this.repository.transact(state => {
      const task = state.tasks[taskId];
      if (!task) throw new NotFoundError('Task', taskId);
      if (task.status !== 'in_progress') throw new ConflictError(`Task must be in_progress before completion. Current: ${task.status}`);
      if (status !== 'completed' && !reason?.trim()) throw new ValidationError(`${status.toUpperCase()} requires a documented reason.`);
      if (status === 'completed' && task.requiredEvidence && evidenceIds.length === 0) {
        throw new ValidationError('This task requires at least one evidence record before it can be completed.');
      }
      const missing = evidenceIds.filter(id => !state.evidence[id]);
      if (missing.length) throw new ValidationError(`Unknown evidence IDs: ${missing.join(', ')}`);
      const unrelated = evidenceIds.filter(id => {
        const item = state.evidence[id]!;
        return item.planId !== task.planId || (item.taskId !== null && item.taskId !== taskId);
      });
      if (unrelated.length) {
        throw new ValidationError(`Evidence must belong to this plan and may only be linked to this task: ${unrelated.join(', ')}`);
      }
      // Atomic re-check for peer active locks to eliminate TOCTOU races during async handoff grounding
      if (status === 'completed' && groundedHandoff?.changedFiles.length) {
        const activeLocks = Object.values(state.fileLocks ?? {});
        for (const changedPath of groundedHandoff.changedFiles) {
          const conflicting = activeLocks.find(lock => lock.taskId !== taskId && pathsOverlap(changedPath, lock.path));
          if (conflicting) {
            throw new ConflictError(
              `Scope-escape detected: handoff changedFiles path "${changedPath}" overlaps active lock "${conflicting.path}" held by task ${conflicting.taskId} (agent "${conflicting.agentId}").`
            );
          }
        }
      }
      releaseLocksForTasks(state, new Set([taskId]));
      const timestamp = now();
      const updated: TaskNode = {
        ...task,
        status,
        evidenceIds: [...new Set([...task.evidenceIds, ...evidenceIds])],
        failureReason: reason,
        handoff: groundedHandoff ?? task.handoff ?? null,
        completedAt: status === 'completed' ? timestamp : null,
        updatedAt: timestamp
      };
      state.tasks[taskId] = updated;
      const plan = state.plans[task.planId];
      if (plan) {
        const telemetry = plan.telemetry ? { ...plan.telemetry } : undefined;
        if (telemetry && status === 'completed') {
          if (task.executionMode === 'subagent') telemetry.subagentsSpawned += 1;
          const packetTokens =
            task.estimatedPacketTokens ??
            Math.max(80, Math.ceil((task.title.length + task.description.length + JSON.stringify(handoff ?? {}).length) / 4));
          telemetry.totalPacketTokens += packetTokens;
        }
        state.plans[task.planId] = { ...plan, ...(telemetry ? { telemetry } : {}), updatedAt: timestamp };
      }
      return updated;
    });
  }

  async recordEvidence(input: Omit<EvidenceRecord, 'id' | 'createdAt'>): Promise<EvidenceRecord> {
    if (!input.path?.trim() && !input.uri?.trim()) {
      throw new ValidationError('Evidence must reference a workspace artifact path or reproducible URI.');
    }
    let artifactSha256 = input.artifactSha256;
    if (artifactSha256 === undefined && input.path && this.fileFingerprinter) {
      const fp = await this.fileFingerprinter.capture(input.path).catch(() => null);
      if (fp?.exists && fp.sha256) {
        artifactSha256 = fp.sha256;
      }
    }
    const enrichedInput: Omit<EvidenceRecord, 'id' | 'createdAt'> =
      artifactSha256 !== undefined ? { ...input, artifactSha256 } : input;

    const id = randomUUID();
    const createdAt = now();
    if (this.repository.insertEvidenceDirect) {
      return this.repository.insertEvidenceDirect(enrichedInput, id, createdAt);
    }
    return this.repository.transact(state => {
      let planId = enrichedInput.planId;
      if (planId && !state.plans[planId]) throw new NotFoundError('Plan', planId);
      if (enrichedInput.taskId) {
        const task = state.tasks[enrichedInput.taskId];
        if (!task) throw new NotFoundError('Task', enrichedInput.taskId);
        if (planId && planId !== task.planId) throw new ValidationError('Evidence planId does not match the task plan.');
        planId = task.planId;
      }
      const record: EvidenceRecord = { ...enrichedInput, planId, id, createdAt };
      state.evidence[record.id] = record;
      return record;
    });
  }

  async updateCheckpoint(planId: string, dimension: string, status: QualityCheckpoint['status'], evidenceIds: string[], reason: string | null): Promise<QualityCheckpoint> {
    return this.repository.transact(state => {
      const plan = state.plans[planId];
      if (!plan) throw new NotFoundError('Plan', planId);
      if (!plan.checkpointIds.includes(dimension)) throw new ValidationError(`Checkpoint is not part of this plan: ${dimension}`);
      if (status === 'pass' && evidenceIds.length === 0) throw new ValidationError('A PASS checkpoint requires evidence.');
      if (['not_applicable', 'fail', 'blocked'].includes(status) && !reason?.trim()) throw new ValidationError(`${status.toUpperCase()} requires a documented reason.`);
      const missing = evidenceIds.filter(id => !state.evidence[id]);
      if (missing.length) throw new ValidationError(`Unknown evidence IDs: ${missing.join(', ')}`);
      const unrelated = evidenceIds.filter(id => state.evidence[id]!.planId !== planId);
      if (unrelated.length) throw new ValidationError(`Checkpoint evidence must belong to this plan: ${unrelated.join(', ')}`);
      const uniqueIds = [...new Set(evidenceIds)];
      if (status === 'pass') {
        const attachedEvidence = uniqueIds.map(id => state.evidence[id]!);
        validateVisualOrA11yCheckpointEvidence(dimension, attachedEvidence);
        const planTasks = plan.taskIds
          .map(id => state.tasks[id])
          .filter((item): item is TaskNode => Boolean(item));
        validateIndependentVerification(dimension, attachedEvidence, planTasks);
      }
      const checkpointId = `${planId}:${dimension}`;
      const previous = state.checkpoints[checkpointId];
      if (!previous) throw new NotFoundError('Checkpoint', checkpointId);
      const checkpoint: QualityCheckpoint = { ...previous, status, evidenceIds: uniqueIds, reason, updatedAt: now() };
      state.checkpoints[checkpointId] = checkpoint;
      state.plans[planId] = { ...plan, updatedAt: now() };
      return checkpoint;
    });
  }

  async buildConventionalCommit(planId: string, overrides: CommitOverrides = {}): Promise<ConventionalCommitArtifact> {
    const { plan, tasks, checkpoints, blueprint } = await this.loadPlanSlice(planId);
    const traceability = computeRequirementTraceabilityFromSlice(tasks, blueprint);
    return buildPlanConventionalCommit({ plan, tasks, checkpoints }, traceability, this.gitChangesReader, overrides);
  }

  async buildPlanFinalArtifacts(
    planId: string,
    preloadedWorkingTree?: WorkingTreeChanges
  ): Promise<{ conventionalCommit: ConventionalCommitArtifact; fileSyncAudit: FinalFileSyncAudit }> {
    const { plan, tasks, checkpoints, fileLocks, blueprint } = await this.loadPlanSlice(planId);
    const traceability = computeRequirementTraceabilityFromSlice(tasks, blueprint);
    const workingTree = preloadedWorkingTree
      ?? (this.gitChangesReader
        ? await this.gitChangesReader.readWorkingTreeChanges().catch(() => ({ isGitRepo: false, changedFiles: [], entries: [] }))
        : { isGitRepo: false, changedFiles: [], entries: [] });

    const conventionalCommit = await buildPlanConventionalCommit(
      { plan, tasks, checkpoints },
      traceability,
      this.gitChangesReader,
      { preloadedWorkingTree: workingTree }
    );
    const candidatePaths: string[] = [...conventionalCommit.changedFiles];
    for (const task of tasks) {
      if (task.handoff?.changedFiles?.length) candidatePaths.push(...task.handoff.changedFiles);
      if (task.ownedPaths?.length) candidatePaths.push(...task.ownedPaths);
    }
    const fileSyncAudit = await buildFinalFileSyncAudit({
      candidatePaths,
      activeLocks: fileLocks,
      preloadedWorkingTree: workingTree,
      ...(this.fileFingerprinter ? { fileFingerprinter: this.fileFingerprinter } : {})
    });
    return { conventionalCommit, fileSyncAudit };
  }

  async buildFinalFileSyncAudit(
    planId?: string,
    extraPaths: readonly string[] = [],
    preloadedWorkingTree?: WorkingTreeChanges
  ): Promise<FinalFileSyncAudit> {
    const candidatePaths: string[] = [...extraPaths];
    let activeLocks: FileLockRecord[];

    if (planId) {
      const { tasks, fileLocks } = await this.loadPlanSlice(planId);
      for (const task of tasks) {
        if (task.handoff?.changedFiles?.length) candidatePaths.push(...task.handoff.changedFiles);
        if (task.ownedPaths?.length) candidatePaths.push(...task.ownedPaths);
      }
      activeLocks = fileLocks;
    } else {
      const state = await this.repository.read();
      activeLocks = Object.values(state.fileLocks ?? {});
    }

    return buildFinalFileSyncAudit({
      candidatePaths,
      activeLocks,
      ...(preloadedWorkingTree ? { preloadedWorkingTree } : {}),
      ...(this.gitChangesReader ? { gitChangesReader: this.gitChangesReader } : {}),
      ...(this.fileFingerprinter ? { fileFingerprinter: this.fileFingerprinter } : {})
    });
  }

  async evaluateGate(planId: string): Promise<{
    status: 'pass' | 'blocked';
    missing: string[];
    failed: string[];
    checkpoints: QualityCheckpoint[];
    conventionalCommit?: ConventionalCommitArtifact;
    fileSyncAudit?: FinalFileSyncAudit;
    finalOutputRequirement?: string;
  }> {
    const { plan, tasks, checkpoints, evidence, fileLocks, blueprint } = await this.loadPlanSlice(planId);

    const check = evaluateGateChecks(tasks, checkpoints, evidence);
    if (check.incomplete) {
      return { status: 'blocked', missing: check.missing, failed: check.failed, checkpoints };
    }

    // Tamper-evident verification: confirm recorded evidence artifacts still exist & match artifactSha256
    const integrityFailures: string[] = [];
    if (this.fileFingerprinter) {
      const evidenceById = new Map(evidence.map(e => [e.id, e]));
      const checkedEvidenceIds = new Set<string>();
      for (const cp of checkpoints) {
        if (!cp.required || cp.status !== 'pass') continue;
        for (const evId of cp.evidenceIds) {
          if (checkedEvidenceIds.has(evId)) continue;
          checkedEvidenceIds.add(evId);
          const ev = evidenceById.get(evId);
          if (!ev?.path || !ev.artifactSha256) continue;
          const currentFp = await this.fileFingerprinter.capture(ev.path).catch(() => null);
          if (!currentFp || !currentFp.exists || currentFp.size === 0) {
            integrityFailures.push(`Evidence "${ev.title}" (${ev.path}) is missing or empty on disk.`);
          } else if (currentFp.sha256 && currentFp.sha256 !== ev.artifactSha256) {
            integrityFailures.push(`Evidence "${ev.title}" (${ev.path}) failed SHA-256 integrity check (modified after recording).`);
          }
        }
      }
    }
    if (integrityFailures.length > 0) {
      return { status: 'blocked', missing: check.missing, failed: integrityFailures, checkpoints };
    }

    const traceability = computeRequirementTraceabilityFromSlice(tasks, blueprint);
    const workingTree = this.gitChangesReader
      ? await this.gitChangesReader.readWorkingTreeChanges().catch(() => ({ isGitRepo: false, changedFiles: [], entries: [] }))
      : { isGitRepo: false, changedFiles: [], entries: [] };

    const conventionalCommit = await buildPlanConventionalCommit(
      { plan, tasks, checkpoints },
      traceability,
      this.gitChangesReader,
      { preloadedWorkingTree: workingTree }
    );

    const candidatePaths: string[] = [...conventionalCommit.changedFiles];
    for (const task of tasks) {
      if (task.handoff?.changedFiles?.length) candidatePaths.push(...task.handoff.changedFiles);
      if (task.ownedPaths?.length) candidatePaths.push(...task.ownedPaths);
    }
    const fileSyncAudit = await buildFinalFileSyncAudit({
      candidatePaths,
      activeLocks: fileLocks,
      preloadedWorkingTree: workingTree,
      ...(this.fileFingerprinter ? { fileFingerprinter: this.fileFingerprinter } : {})
    });

    if (fileSyncAudit.secretLeaks.length > 0) {
      const leakMessages = fileSyncAudit.secretLeaks.map(
        leak => `Secret leak [${leak.ruleId}] in ${leak.path}${leak.line > 0 ? `:${leak.line}` : ''} (${leak.redactedMatch})`
      );
      return {
        status: 'blocked',
        missing: check.missing,
        failed: leakMessages,
        checkpoints,
        fileSyncAudit
      };
    }

    return {
      status: 'pass',
      missing: check.missing,
      failed: [],
      checkpoints,
      conventionalCommit,
      fileSyncAudit,
      finalOutputRequirement: 'MANDATORY: Report fileSyncAudit (verified files on disk + DO NOT click Overwrite on stale editor tabs; use Don\'t Save or File: Revert File) AND include conventionalCommit.fullMessage in your final output. Commit locally only if needed — NEVER run git push without explicit user authorization.'
    };
  }

  async incrementRepairIteration(planId: string): Promise<{ repairIterations: number; maxRepairIterations: number }> {
    return this.repository.transact(state => {
      const plan = state.plans[planId];
      if (!plan) throw new NotFoundError('Plan', planId);
      if (plan.repairIterations >= plan.maxRepairIterations) {
        throw new ConflictError(`Repair budget exhausted (${plan.maxRepairIterations}). Escalate to human review.`);
      }
      const updated = { ...plan, repairIterations: plan.repairIterations + 1, updatedAt: now() };
      state.plans[planId] = updated;
      return { repairIterations: updated.repairIterations, maxRepairIterations: updated.maxRepairIterations };
    });
  }

  async invalidateCheckpoints(planId: string, dimensions: string[], reason: string): Promise<QualityCheckpoint[]> {
    return this.repository.transact(state => {
      const plan = state.plans[planId];
      if (!plan) throw new NotFoundError('Plan', planId);
      const updated: QualityCheckpoint[] = [];
      for (const dimension of dimensions) {
        if (!plan.checkpointIds.includes(dimension)) throw new ValidationError(`Checkpoint is not part of this plan: ${dimension}`);
        const id = `${planId}:${dimension}`;
        const previous = state.checkpoints[id];
        if (!previous) throw new NotFoundError('Checkpoint', id);
        const checkpoint: QualityCheckpoint = { ...previous, status: 'pending', evidenceIds: [], reason: `Invalidated: ${reason}`, updatedAt: now() };
        state.checkpoints[id] = checkpoint;
        updated.push(checkpoint);
      }
      state.plans[planId] = { ...plan, updatedAt: now() };
      return updated;
    });
  }

  async reopenTask(taskId: string, reason: string, cascade = true): Promise<TaskNode[]> {
    return this.repository.transact(state => {
      const target = state.tasks[taskId];
      if (!target) throw new NotFoundError('Task', taskId);
      const affected = new Set<string>([taskId]);
      if (cascade) {
        let changed = true;
        while (changed) {
          changed = false;
          for (const task of Object.values(state.tasks)) {
            if (task.planId === target.planId && !affected.has(task.id) && task.dependsOn.some(dep => affected.has(dep))) {
              affected.add(task.id);
              changed = true;
            }
          }
        }
      }
      releaseLocksForTasks(state, affected);
      const reopened: TaskNode[] = [];
      for (const id of affected) {
        const current = state.tasks[id]!;
        const updated: TaskNode = { ...current, ownedPaths: [], status: 'pending', evidenceIds: [], claimedBy: null, completedAt: null, failureReason: reason, updatedAt: now() };
        state.tasks[id] = updated;
        reopened.push(updated);
      }
      const plan = state.plans[target.planId]!;
      for (const dimension of plan.checkpointIds) {
        const checkpointId = `${target.planId}:${dimension}`;
        const previous = state.checkpoints[checkpointId];
        if (previous) state.checkpoints[checkpointId] = { ...previous, status: 'pending', evidenceIds: [], reason: `Invalidated by reopened task: ${reason}`, updatedAt: now() };
      }
      state.plans[target.planId] = { ...plan, updatedAt: now() };
      return reopened;
    });
  }

  async getServerProcess(id: string): Promise<ServerProcessRecord> {
    const state = await this.repository.read();
    const record = state.serverProcesses[id];
    if (!record) throw new NotFoundError('Server process', id);
    return record;
  }

  async registerServerProcess(record: ServerProcessRecord): Promise<void> {
    await this.repository.transact(state => { state.serverProcesses[record.id] = record; });
  }

  async updateServerProcess(id: string, patch: Partial<ServerProcessRecord>): Promise<void> {
    await this.repository.transact(state => {
      const current = state.serverProcesses[id];
      if (!current) throw new NotFoundError('Server process', id);
      state.serverProcesses[id] = { ...current, ...patch };
    });
  }

  async approvePhase(planId: string, phaseId: string): Promise<ExecutionPlan> {
    return this.repository.transact(state => {
      const plan = state.plans[planId];
      if (!plan) throw new NotFoundError('Plan', planId);
      const approved = new Set(plan.approvedPhaseIds ?? []);
      approved.add(phaseId);
      const updated: ExecutionPlan = { ...plan, approvedPhaseIds: [...approved], updatedAt: now() };
      state.plans[planId] = updated;
      return updated;
    });
  }

  async createTargetedRepairTask(
    planId: string,
    failedTaskId: string,
    defectSummary: string,
    failedEvidenceIds: string[],
    domainOverride?: WorkDomain
  ): Promise<{ repairTask: TaskNode; reopenedTask: TaskNode }> {
    return this.repository.transact(state => {
      const plan = state.plans[planId];
      if (!plan) throw new NotFoundError('Plan', planId);
      const failedTask = state.tasks[failedTaskId];
      if (!failedTask || failedTask.planId !== planId) throw new NotFoundError('Task', failedTaskId);
      if (plan.repairIterations >= plan.maxRepairIterations) {
        throw new ConflictError(`Repair budget exhausted (${plan.maxRepairIterations}). Escalate to human review.`);
      }

      const targetDomain: WorkDomain = domainOverride ?? failedTask.domains[0] ?? 'frontend';
      const profile = selectTaskEffortProfile('repair', targetDomain);
      const timestamp = now();
      const repairId = randomUUID();

      const isEvidenceOrRigPath = (p: string) => /^(evidence|\.craftrig)(\/|$)/i.test(p.replace(/\\/g, '/'));
      const upstreamImplPaths: string[] = [];
      for (const depId of failedTask.dependsOn) {
        const dep = state.tasks[depId];
        if (!dep) continue;
        const candidateList = dep.handoff?.changedFiles?.length ? dep.handoff.changedFiles : dep.ownedPaths;
        for (const p of candidateList) {
          if (!isEvidenceOrRigPath(p)) upstreamImplPaths.push(p);
        }
      }
      if (upstreamImplPaths.length === 0 && failedTask.phaseId) {
        for (const id of plan.taskIds) {
          const sibling = state.tasks[id];
          if (!sibling || sibling.id === failedTask.id || sibling.phaseId !== failedTask.phaseId || sibling.executionMode === 'tool') continue;
          const candidateList = sibling.handoff?.changedFiles?.length ? sibling.handoff.changedFiles : sibling.ownedPaths;
          for (const p of candidateList) {
            if (!isEvidenceOrRigPath(p)) upstreamImplPaths.push(p);
          }
        }
      }
      const fallbackNonEvidencePaths = (failedTask.recommendedPaths ?? []).filter(p => !isEvidenceOrRigPath(p));
      const repairRecommendedPaths = upstreamImplPaths.length > 0
        ? [...new Set(upstreamImplPaths)].slice(0, 12)
        : (fallbackNonEvidencePaths.length > 0 ? fallbackNonEvidencePaths : ['src']);

      const repairTask: TaskNode = {
        id: repairId,
        planId,
        title: `Targeted repair for: ${failedTask.title}`,
        description: `Fix root-cause defect(s) reported by failed verification: ${defectSummary}. Failed evidence IDs: ${failedEvidenceIds.join(', ') || 'none'}. Do not broaden scope.`,
        ownerRole: targetDomain === 'threejs' ? 'threejs-developer' : targetDomain === 'backend' ? 'backend-developer' : 'frontend-developer',
        skillIds: profile.skillIds,
        primarySkill: profile.primarySkill,
        executionMode: 'subagent',
        modelTier: profile.modelTier,
        moduleIds: [15, 18, 25, 61],
        domains: [targetDomain],
        dependsOn: [],
        ownedPaths: [],
        recommendedPaths: repairRecommendedPaths,
        status: 'pending',
        parallelGroup: 'targeted-repair',
        requiredEvidence: true,
        evidenceIds: [],
        claimedBy: null,
        phaseId: failedTask.phaseId ?? null,
        phaseName: failedTask.phaseName ?? null,
        phaseOrder: failedTask.phaseOrder ?? null,
        requirementIds: failedTask.requirementIds ?? [],
        repairForTaskId: failedTask.id,
        failedEvidenceIds: [...failedEvidenceIds],
        createdAt: timestamp,
        updatedAt: timestamp,
        completedAt: null,
        failureReason: null
      };

      releaseLocksForTasks(state, new Set([failedTaskId]));
      const reopenedTask: TaskNode = {
        ...failedTask,
        status: 'pending',
        claimedBy: null,
        leaseExpiresAt: null,
        ownedPaths: [],
        dependsOn: [...new Set([...failedTask.dependsOn, repairId])],
        failureReason: `Awaiting targeted repair (${repairId}): ${defectSummary}`,
        updatedAt: timestamp
      };

      state.tasks[repairId] = repairTask;
      state.tasks[failedTaskId] = reopenedTask;

      const updatedPhases = (plan.phases ?? []).map(p =>
        p.id === failedTask.phaseId ? { ...p, taskIds: [...p.taskIds, repairId] } : p
      );
      const telemetry = plan.telemetry
        ? {
            ...plan.telemetry,
            skillsUsed: [...new Set([...plan.telemetry.skillsUsed, ...profile.skillIds])].sort()
          }
        : undefined;

      state.plans[planId] = {
        ...plan,
        taskIds: [...plan.taskIds, repairId],
        repairIterations: plan.repairIterations + 1,
        ...(plan.phases ? { phases: updatedPhases } : {}),
        ...(telemetry ? { telemetry } : {}),
        updatedAt: timestamp
      };

      return { repairTask, reopenedTask };
    });
  }

  async getRequirementTraceability(planId: string): Promise<RequirementTraceabilityEntry[]> {
    const { tasks, blueprint } = await this.loadPlanSlice(planId);
    return computeRequirementTraceabilityFromSlice(tasks, blueprint);
  }

  async getProtectedEvidencePaths(): Promise<Set<string>> {
    const state = await this.repository.read();
    const protectedIds = new Set<string>();
    for (const cp of Object.values(state.checkpoints)) {
      if (cp.status === 'pass') {
        for (const id of cp.evidenceIds) protectedIds.add(id);
      }
    }
    for (const task of Object.values(state.tasks)) {
      if (task.status === 'in_progress') {
        for (const id of task.evidenceIds) protectedIds.add(id);
      }
    }
    const paths = new Set<string>();
    for (const evId of protectedIds) {
      const ev = state.evidence[evId];
      if (ev?.path) paths.add(ev.path);
    }
    return paths;
  }

  async purgeArchivedPlan(planId: string): Promise<{ removedTasks: number; removedCheckpoints: number; removedEvidence: number }> {
    return this.repository.transact(state => {
      const plan = state.plans[planId];
      if (!plan) throw new NotFoundError('Plan', planId);
      releaseLocksForTasks(state, new Set(plan.taskIds));
      let removedTasks = 0;
      for (const taskId of plan.taskIds) {
        if (state.tasks[taskId]) { delete state.tasks[taskId]; removedTasks++; }
      }
      let removedCheckpoints = 0;
      for (const cpDim of plan.checkpointIds) {
        const key = `${planId}:${cpDim}`;
        if (state.checkpoints[key]) { delete state.checkpoints[key]; removedCheckpoints++; }
      }
      let removedEvidence = 0;
      for (const [evId, ev] of Object.entries(state.evidence)) {
        if (ev.planId === planId) { delete state.evidence[evId]; removedEvidence++; }
      }
      delete state.plans[planId];
      return { removedTasks, removedCheckpoints, removedEvidence };
    });
  }

  async getStorageStats() {
    return this.repository.getStorageStats ? this.repository.getStorageStats() : null;
  }

  async vacuumStorage(pages = 100): Promise<void> {
    if (this.repository.vacuumIncremental) {
      await this.repository.vacuumIncremental(pages);
    }
  }
}
