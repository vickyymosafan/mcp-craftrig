import type { TaskHandoff } from '../domain/blueprint.js';
import type { FileLockRecord } from '../domain/models.js';
import type { FileFingerprinterPort, GitChangesReaderPort } from '../domain/ports.js';
import { ConflictError, ValidationError } from '../domain/errors.js';
import { normalizeOwnedPaths, pathsOverlap } from '../domain/file-ownership.js';
import { extractExportedSymbols } from '../domain/code-symbol-extractor.js';

const MAX_GROUNDED_FILES = 40;
const MAX_SYMBOL_EXTRACT_FILES = 8;
const MAX_SYMBOL_BYTES = 65_536;
const CONCURRENCY_LIMIT = 8;

async function mapBounded<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>
): Promise<R[]> {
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

export interface GroundHandoffOptions {
  taskId: string;
  handoff: TaskHandoff;
  peerActiveLocks?: readonly FileLockRecord[];
  fileFingerprinter?: FileFingerprinterPort;
  gitChangesReader?: GitChangesReaderPort;
}

/**
 * Deterministic, zero-token handoff grounder:
 * 1. Prevents scope-escape collisions against active locks owned by OTHER tasks.
 * 2. When a FileFingerprinterPort is attached, rejects phantom (missing) or 0-byte changedFiles.
 * 3. Extracts real exported symbols (TS/JS/CSS/Python) directly from disk so downstream subagents
 *    never guess upstream contracts.
 */
export async function groundTaskHandoff(options: GroundHandoffOptions): Promise<TaskHandoff> {
  const { taskId, handoff, peerActiveLocks = [], fileFingerprinter, gitChangesReader } = options;
  const rawChanged = handoff.changedFiles ?? [];
  const normalizedChanged = rawChanged.length > 0 ? normalizeOwnedPaths(rawChanged) : [];

  // 1. Cross-task scope-escape guard (works even in-memory without filesystem)
  for (const changedPath of normalizedChanged) {
    const conflictingLock = peerActiveLocks.find(
      lock => lock.taskId !== taskId && pathsOverlap(changedPath, lock.path)
    );
    if (conflictingLock) {
      throw new ConflictError(
        `Scope-escape detected: handoff changedFiles path "${changedPath}" overlaps active lock "${conflictingLock.path}" held by task ${conflictingLock.taskId} (agent "${conflictingLock.agentId}").`
      );
    }
  }

  if (!fileFingerprinter || normalizedChanged.length === 0) {
    return normalizedChanged.length > 0
      ? { ...handoff, changedFiles: normalizedChanged }
      : handoff;
  }

  // 2. Verify existence & non-emptiness on disk + extract public symbols from regular source files
  const toInspect = normalizedChanged.slice(0, MAX_GROUNDED_FILES);
  const inspected = await mapBounded(toInspect, CONCURRENCY_LIMIT, async relPath => {
    try {
      const fp = await fileFingerprinter.capture(relPath);
      return { path: relPath, fp, error: null as string | null };
    } catch (err) {
      return { path: relPath, fp: null, error: err instanceof Error ? err.message : String(err) };
    }
  });

  const missingCandidates: string[] = [];
  const emptyFiles: string[] = [];
  const regularFilesForSymbols: string[] = [];

  for (const item of inspected) {
    if (item.error) {
      missingCandidates.push(item.path);
      continue;
    }
    const fp = item.fp;
    if (!fp || !fp.exists) {
      missingCandidates.push(item.path);
      continue;
    }
    // Directories report exists=true, sha256=null, size=0; regular files always have sha256 !== null
    if (fp.sha256 !== null && fp.size === 0) {
      emptyFiles.push(item.path);
      continue;
    }
    if (fp.sha256 !== null && regularFilesForSymbols.length < MAX_SYMBOL_EXTRACT_FILES) {
      regularFilesForSymbols.push(item.path);
    }
  }

  // Only invoke git status when at least one path is missing on disk (to allow legitimately deleted files)
  let missingFiles = missingCandidates;
  if (missingCandidates.length > 0 && gitChangesReader) {
    const workingTree = await gitChangesReader.readWorkingTreeChanges().catch(() => null);
    if (workingTree?.isGitRepo && workingTree.entries?.length) {
      const deletedSet = new Set(
        workingTree.entries
          .filter(entry => entry.indexStatus === 'D' || entry.workingTreeStatus === 'D')
          .map(entry => entry.path.replace(/\\/g, '/').toLowerCase())
      );
      missingFiles = missingCandidates.filter(p => !deletedSet.has(p.toLowerCase()));
    }
  }

  if (missingFiles.length > 0) {
    throw new ValidationError(
      `Handoff grounding failed: changedFiles listed non-existent path(s) on disk: ${missingFiles.join(', ')}. Report only files actually written and verified on disk.`
    );
  }
  if (emptyFiles.length > 0) {
    throw new ValidationError(
      `Handoff grounding failed: changedFiles listed empty (0-byte) file(s) on disk: ${emptyFiles.join(', ')}.`
    );
  }

  const verifiedExports: Record<string, string[]> = {};
  if (fileFingerprinter.readTextForSecretScan && regularFilesForSymbols.length > 0) {
    const extracted = await mapBounded(regularFilesForSymbols, CONCURRENCY_LIMIT, async relPath => {
      const text = await fileFingerprinter.readTextForSecretScan!(relPath, MAX_SYMBOL_BYTES).catch(() => null);
      if (!text) return { path: relPath, symbols: [] as string[] };
      return { path: relPath, symbols: extractExportedSymbols(text, relPath, 15) };
    });
    for (const item of extracted) {
      if (item.symbols.length > 0) {
        verifiedExports[item.path] = item.symbols;
      }
    }
  }

  return {
    ...handoff,
    changedFiles: normalizedChanged,
    ...(Object.keys(verifiedExports).length > 0 ? { verifiedExports } : {}),
    groundedAt: new Date().toISOString()
  };
}
