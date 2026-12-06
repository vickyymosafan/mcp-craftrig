import type {
  FileFingerprint,
  FileLockRecord,
  HarnessState,
  TaskNode
} from '../domain/models.js';
import type { FileFingerprinterPort } from '../domain/ports.js';
import { ConflictError } from '../domain/errors.js';
import { findLockConflict, normalizeOwnedPaths, pathsOverlap } from '../domain/file-ownership.js';

export interface ListFileLocksFilter {
  planId?: string;
  taskId?: string;
  path?: string;
}

export interface FileSyncEntry {
  path: string;
  status: 'clean' | 'drifted_on_disk' | 'deleted_on_disk' | 'locked_by_other_agent' | 'untracked_new';
  safeToWrite: boolean;
  recoveryAction: 'proceed' | 'reload_file_before_edit' | 'wait_for_lock_owner';
  lockOwner: { taskId: string; agentId: string; lockPath: string } | null;
  baselineFingerprint: FileFingerprint | null;
  currentFingerprint: FileFingerprint | null;
  detail: string;
}

export interface FileSyncCheckResult {
  allSafeToWrite: boolean;
  conflictsCount: number;
  files: FileSyncEntry[];
  guidance: string;
}

const FINGERPRINT_CONCURRENCY = 8;

async function mapBounded<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (nextIndex < items.length) {
      const idx = nextIndex++;
      results[idx] = await fn(items[idx]!);
    }
  });
  await Promise.all(workers);
  return results;
}

export function ensureFileLocks(state: HarnessState): Record<string, FileLockRecord> {
  return (state.fileLocks ??= {});
}

export function autoRecoverExpiredLeases(state: HarnessState, nowMs = Date.now()): number {
  let recoveredCount = 0;
  const fileLocks = ensureFileLocks(state);
  for (const task of Object.values(state.tasks)) {
    if (task.status === 'in_progress' && task.leaseExpiresAt) {
      const expires = Date.parse(task.leaseExpiresAt);
      if (Number.isFinite(expires) && nowMs > expires) {
        task.status = 'pending';
        task.claimedBy = null;
        task.leaseExpiresAt = null;
        task.updatedAt = new Date(nowMs).toISOString();
        task.failureReason = `Auto-recovered: agent lease expired at ${new Date(expires).toISOString()}`;
        for (const [lockPath, lock] of Object.entries(fileLocks)) {
          if (lock.taskId === task.id) {
            delete fileLocks[lockPath];
          }
        }
        recoveredCount++;
      }
    }
  }
  return recoveredCount;
}

export function acquireTaskLocks(
  state: HarnessState,
  task: TaskNode,
  agentId: string,
  pathsToLock: readonly string[],
  timestamp: string,
  expiresAt?: string | null,
  fingerprints?: ReadonlyMap<string, FileFingerprint>
): string[] {
  const normalized = normalizeOwnedPaths(pathsToLock);
  const fileLocks = ensureFileLocks(state);
  const activeLocks = Object.values(fileLocks);

  const sortedCandidates = [...normalized].sort();
  for (const candidate of sortedCandidates) {
    const conflict = findLockConflict(candidate, activeLocks, task.id);
    if (conflict) {
      throw new ConflictError(
        `File ownership conflict: "${candidate}" overlaps with active lock "${conflict.path}" held by agent "${conflict.agentId}" on task "${conflict.taskId}". Hint: wait for task "${conflict.taskId}" to complete or claim disjoint subpaths.`
      );
    }
  }

  for (const candidate of normalized) {
    const lowerCandidate = candidate.toLowerCase();
    for (const [existingKey, existingLock] of Object.entries(fileLocks)) {
      if (existingLock.taskId === task.id && existingKey.toLowerCase() === lowerCandidate && existingKey !== candidate) {
        delete fileLocks[existingKey];
      }
    }
    const existingRecord = fileLocks[candidate];
    const baselineFingerprint = fingerprints?.get(lowerCandidate) ?? existingRecord?.baselineFingerprint ?? null;
    fileLocks[candidate] = {
      path: candidate,
      planId: task.planId,
      taskId: task.id,
      agentId,
      acquiredAt: timestamp,
      expiresAt: expiresAt ?? null,
      baselineFingerprint
    };
  }
  return normalized;
}

export function releaseLocksForTasks(state: HarnessState, taskIds: ReadonlySet<string>): void {
  const fileLocks = ensureFileLocks(state);
  for (const [lockPath, lock] of Object.entries(fileLocks)) {
    if (taskIds.has(lock.taskId)) {
      delete fileLocks[lockPath];
    }
  }
}

export async function capturePathFingerprints(
  paths: readonly string[],
  fileFingerprinter?: FileFingerprinterPort
): Promise<Map<string, FileFingerprint>> {
  const map = new Map<string, FileFingerprint>();
  if (!fileFingerprinter || paths.length === 0) return map;
  const normalized = normalizeOwnedPaths(paths);
  await mapBounded(normalized, FINGERPRINT_CONCURRENCY, async p => {
    try {
      const fp = await fileFingerprinter.capture(p);
      map.set(p.toLowerCase(), fp);
    } catch {
      // Non-fatal: lock acquisition proceeds even if file cannot be stat'd
    }
  });
  return map;
}

export async function evaluateFileSyncEntries(options: {
  paths: readonly string[];
  activeLocks: readonly FileLockRecord[];
  taskId?: string;
  agentId?: string;
  fileFingerprinter?: FileFingerprinterPort;
}): Promise<FileSyncCheckResult> {
  const normalized = normalizeOwnedPaths(options.paths);
  const currentFingerprints = options.fileFingerprinter
    ? await mapBounded(normalized, FINGERPRINT_CONCURRENCY, candidate =>
        options.fileFingerprinter!.capture(candidate).catch(() => null)
      )
    : normalized.map(() => null);

  const files: FileSyncEntry[] = [];
  for (let i = 0; i < normalized.length; i++) {
    const candidate = normalized[i]!;
    const currentFingerprint = currentFingerprints[i] ?? null;
    const matchingLocks = options.activeLocks.filter(lock => pathsOverlap(candidate, lock.path));
    const conflictingLock = matchingLocks.find(lock => {
      if (options.taskId && lock.taskId === options.taskId) return false;
      if (!options.taskId && options.agentId && lock.agentId === options.agentId) return false;
      return true;
    });
    const ownLock = matchingLocks.find(lock =>
      (options.taskId && lock.taskId === options.taskId) ||
      (!options.taskId && options.agentId && lock.agentId === options.agentId)
    );
    const baselineFingerprint = ownLock?.baselineFingerprint ?? null;
    const ownLockOwner = ownLock
      ? { taskId: ownLock.taskId, agentId: ownLock.agentId, lockPath: ownLock.path }
      : null;

    if (conflictingLock) {
      files.push({
        path: candidate,
        status: 'locked_by_other_agent',
        safeToWrite: false,
        recoveryAction: 'wait_for_lock_owner',
        lockOwner: { taskId: conflictingLock.taskId, agentId: conflictingLock.agentId, lockPath: conflictingLock.path },
        baselineFingerprint,
        currentFingerprint,
        detail: `Locked by agent "${conflictingLock.agentId}" on task "${conflictingLock.taskId}" via "${conflictingLock.path}". Do not overwrite concurrently.`
      });
      continue;
    }

    if (baselineFingerprint && currentFingerprint) {
      if (baselineFingerprint.exists && !currentFingerprint.exists) {
        files.push({
          path: candidate,
          status: 'deleted_on_disk',
          safeToWrite: false,
          recoveryAction: 'reload_file_before_edit',
          lockOwner: ownLockOwner,
          baselineFingerprint,
          currentFingerprint,
          detail: 'File existed when lock was acquired but has been deleted on disk.'
        });
        continue;
      }
      if (baselineFingerprint.sha256 && currentFingerprint.sha256 && baselineFingerprint.sha256 !== currentFingerprint.sha256) {
        files.push({
          path: candidate,
          status: 'drifted_on_disk',
          safeToWrite: false,
          recoveryAction: 'reload_file_before_edit',
          lockOwner: ownLockOwner,
          baselineFingerprint,
          currentFingerprint,
          detail: 'File content on disk changed since the lock baseline was captured (external editor/formatter/agent edit). Re-read the latest file before editing to prevent Compare/Overwrite conflicts.'
        });
        continue;
      }
    }

    if (currentFingerprint && !currentFingerprint.exists) {
      files.push({
        path: candidate,
        status: 'untracked_new',
        safeToWrite: true,
        recoveryAction: 'proceed',
        lockOwner: ownLockOwner,
        baselineFingerprint,
        currentFingerprint,
        detail: 'New file path with no active lock conflicts; safe to create.'
      });
      continue;
    }

    files.push({
      path: candidate,
      status: 'clean',
      safeToWrite: true,
      recoveryAction: 'proceed',
      lockOwner: ownLockOwner,
      baselineFingerprint,
      currentFingerprint,
      detail: 'No conflicting locks or external on-disk drift detected; safe to edit.'
    });
  }

  const conflictsCount = files.filter(f => !f.safeToWrite).length;
  return {
    allSafeToWrite: conflictsCount === 0,
    conflictsCount,
    files,
    guidance: conflictsCount === 0
      ? 'All checked files are synchronized and safe to edit without Compare/Overwrite conflicts.'
      : `${conflictsCount} file(s) have active lock conflicts or on-disk drift. Reload drifted files or wait for lock owners before saving.`
  };
}

export async function inspectLocksDrift(
  locks: readonly FileLockRecord[],
  fileFingerprinter?: FileFingerprinterPort
): Promise<Array<{ path: string; status: 'drifted_on_disk' | 'deleted_on_disk'; detail: string }>> {
  if (!fileFingerprinter || locks.length === 0) return [];
  const locksWithBaseline = locks.filter(lock => Boolean(lock.baselineFingerprint));
  const currentFingerprints = await mapBounded(locksWithBaseline, FINGERPRINT_CONCURRENCY, lock =>
    fileFingerprinter.capture(lock.path).catch(() => null)
  );
  const drifted: Array<{ path: string; status: 'drifted_on_disk' | 'deleted_on_disk'; detail: string }> = [];
  for (let i = 0; i < locksWithBaseline.length; i++) {
    const lock = locksWithBaseline[i]!;
    const baseline = lock.baselineFingerprint!;
    const current = currentFingerprints[i];
    if (!current) continue;
    if (baseline.exists && !current.exists) {
      drifted.push({
        path: lock.path,
        status: 'deleted_on_disk',
        detail: 'File existed when lock was acquired but has been deleted on disk.'
      });
    } else if (baseline.sha256 && current.sha256 && baseline.sha256 !== current.sha256) {
      drifted.push({
        path: lock.path,
        status: 'drifted_on_disk',
        detail: 'File content on disk changed since the lock baseline was captured (external editor/formatter/agent edit). Re-read the latest file before editing to prevent Compare/Overwrite conflicts.'
      });
    }
  }
  return drifted;
}
