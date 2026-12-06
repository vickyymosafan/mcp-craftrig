import { createHash } from 'node:crypto';
import { open, readFile, stat } from 'node:fs/promises';
import type { FileFingerprint } from '../../domain/models.js';
import type { FileFingerprinterPort } from '../../domain/ports.js';
import type { WorkspaceGuard } from '../security/workspace-guard.js';

interface CachedHashEntry {
  mtimeMs: number;
  size: number;
  sha256: string;
}

const MAX_CACHE_ENTRIES = 512;

export class WorkspaceFileFingerprinter implements FileFingerprinterPort {
  private readonly cache = new Map<string, CachedHashEntry>();
  private cacheHits = 0;
  private cacheMisses = 0;

  constructor(private readonly guard: WorkspaceGuard) {}

  getCacheStats(): { hits: number; misses: number; size: number } {
    return { hits: this.cacheHits, misses: this.cacheMisses, size: this.cache.size };
  }

  private setCache(key: string, entry: CachedHashEntry): void {
    if (this.cache.has(key)) {
      this.cache.delete(key);
    } else if (this.cache.size >= MAX_CACHE_ENTRIES) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey !== undefined) this.cache.delete(oldestKey);
    }
    this.cache.set(key, entry);
  }

  async capture(relativePath: string): Promise<FileFingerprint> {
    const capturedAt = new Date().toISOString();
    const resolved = this.guard.resolveInsideWorkspace(relativePath);
    const cacheKey = resolved.toLowerCase();

    try {
      const info = await stat(resolved);
      if (info.isDirectory()) {
        this.cache.delete(cacheKey);
        return {
          exists: true,
          sha256: null,
          size: 0,
          mtimeMs: Math.round(info.mtimeMs),
          capturedAt
        };
      }
      if (!info.isFile()) {
        this.cache.delete(cacheKey);
        return { exists: false, sha256: null, size: 0, mtimeMs: null, capturedAt };
      }

      const cached = this.cache.get(cacheKey);
      if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
        this.cacheHits += 1;
        // Refresh LRU position
        this.cache.delete(cacheKey);
        this.cache.set(cacheKey, cached);
        return {
          exists: true,
          sha256: cached.sha256,
          size: cached.size,
          mtimeMs: Math.round(info.mtimeMs),
          capturedAt
        };
      }

      this.cacheMisses += 1;
      const data = await readFile(resolved);
      const sha256 = createHash('sha256').update(data).digest('hex');
      this.setCache(cacheKey, { mtimeMs: info.mtimeMs, size: data.length, sha256 });
      return {
        exists: true,
        sha256,
        size: data.length,
        mtimeMs: Math.round(info.mtimeMs),
        capturedAt
      };
    } catch (error) {
      this.cache.delete(cacheKey);
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return { exists: false, sha256: null, size: 0, mtimeMs: null, capturedAt };
      }
      throw error;
    }
  }

  async readTextForSecretScan(relativePath: string, maxBytes = 262_144): Promise<string | null> {
    const resolved = this.guard.resolveInsideWorkspace(relativePath);
    try {
      const info = await stat(resolved);
      if (!info.isFile() || info.size === 0) return null;
      const bytesToRead = Math.min(info.size, maxBytes);
      const handle = await open(resolved, 'r');
      try {
        const buffer = Buffer.allocUnsafe(bytesToRead);
        const { bytesRead } = await handle.read(buffer, 0, bytesToRead, 0);
        const slice = buffer.subarray(0, bytesRead);
        // Skip binary files containing null bytes
        if (slice.includes(0)) return null;
        return slice.toString('utf8');
      } finally {
        await handle.close();
      }
    } catch {
      return null;
    }
  }
}
