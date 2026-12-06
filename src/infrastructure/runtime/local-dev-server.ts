import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { TaskService } from '../../application/task-service.js';
import { ValidationError } from '../../domain/errors.js';
import type { ServerProcessRecord } from '../../domain/models.js';

const ALLOWED_MANAGERS = new Set(['npm', 'pnpm', 'yarn', 'bun']);
const ALLOWED_SCRIPTS = new Set(['dev', 'start', 'preview']);

function runTaskkill(pid: number): Promise<boolean> {
  return new Promise(resolve => {
    try {
      const killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore'
      });
      killer.once('error', () => resolve(false));
      killer.once('close', code => resolve(code === 0));
    } catch {
      resolve(false);
    }
  });
}

export class LocalDevServerManager {
  private readonly children = new Map<string, ChildProcess>();
  private readonly childMeta = new Map<string, { packageManager: string; script: string }>();
  private readonly logBuffers = new Map<string, string[]>();

  constructor(private readonly workspaceRoot: string, private readonly tasks: TaskService) {}

  getTrackedCounts(): { children: number; childMeta: number; logBuffers: number } {
    return {
      children: this.children.size,
      childMeta: this.childMeta.size,
      logBuffers: this.logBuffers.size
    };
  }

  async start(packageManager: 'npm' | 'pnpm' | 'yarn' | 'bun', script: 'dev' | 'start' | 'preview') {
    if (!ALLOWED_MANAGERS.has(packageManager) || !ALLOWED_SCRIPTS.has(script)) {
      throw new ValidationError('Only allowlisted package managers and dev/start/preview scripts are permitted.');
    }
    const pkgPath = path.join(this.workspaceRoot, 'package.json');
    const pkg = JSON.parse(await readFile(pkgPath, 'utf8')) as { scripts?: Record<string, string> };
    if (!pkg.scripts?.[script]) throw new ValidationError(`package.json does not define script "${script}".`);

    const id = randomUUID();
    const startedAt = new Date().toISOString();
    const record: ServerProcessRecord = {
      id,
      pid: null,
      packageManager,
      script,
      status: 'starting',
      startedAt,
      stoppedAt: null,
      exitCode: null,
      logs: []
    };
    await this.tasks.registerServerProcess(record);

    const command = process.platform === 'win32' ? (process.env.ComSpec ?? 'cmd.exe') : packageManager;
    const args = process.platform === 'win32' ? ['/d', '/s', '/c', `${packageManager} run ${script}`] : ['run', script];
    const child = spawn(command, args, {
      cwd: this.workspaceRoot,
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, BROWSER: 'none' }
    });

    this.children.set(id, child);
    this.childMeta.set(id, { packageManager, script });
    this.logBuffers.set(id, []);

    const append = (chunk: Buffer) => {
      const current = this.logBuffers.get(id);
      if (!current) return;
      const incoming = chunk.toString('utf8').split(/\r?\n/).filter(Boolean);
      this.logBuffers.set(id, current.concat(incoming).slice(-200));
    };
    child.stdout?.on('data', append);
    child.stderr?.on('data', append);

    const releaseBuffersAfterPersist = (persistPromise: Promise<unknown>) => {
      void persistPromise
        .catch(() => undefined)
        .finally(() => {
          if (!this.children.has(id)) {
            this.logBuffers.delete(id);
          }
        });
    };

    child.once('spawn', () => {
      void this.tasks
        .updateServerProcess(id, { pid: child.pid ?? null, status: 'running', logs: this.logBuffers.get(id) ?? [] })
        .catch(() => undefined);
    });

    child.once('error', error => {
      const finalLogs = [...(this.logBuffers.get(id) ?? []), error.message].slice(-200);
      this.children.delete(id);
      this.childMeta.delete(id);
      releaseBuffersAfterPersist(
        this.tasks.updateServerProcess(id, {
          status: 'failed',
          stoppedAt: new Date().toISOString(),
          logs: finalLogs
        })
      );
    });

    child.once('exit', code => {
      const finalLogs = [...(this.logBuffers.get(id) ?? [])];
      this.children.delete(id);
      this.childMeta.delete(id);
      releaseBuffersAfterPersist(
        this.tasks.updateServerProcess(id, {
          status: code === 0 || code === null ? 'stopped' : 'exited',
          stoppedAt: new Date().toISOString(),
          exitCode: code,
          logs: finalLogs
        })
      );
    });

    return { id, pid: child.pid ?? null, status: 'starting' };
  }

  async ensure(packageManager: 'npm' | 'pnpm' | 'yarn' | 'bun', script: 'dev' | 'start' | 'preview') {
    for (const [id, meta] of this.childMeta.entries()) {
      if (meta.packageManager === packageManager && meta.script === script) {
        const child = this.children.get(id);
        if (child && child.exitCode === null && !child.killed) {
          return { id, pid: child.pid ?? null, status: 'running', reused: true };
        }
      }
    }
    const started = await this.start(packageManager, script);
    return { ...started, reused: false };
  }

  async status(id: string) {
    const record = await this.tasks.getServerProcess(id);
    return { ...record, logs: this.logBuffers.get(id) ?? record.logs };
  }

  async stop(id: string) {
    const child = this.children.get(id);
    if (!child) throw new ValidationError(`Process was not started by this MCP server: ${id}`);

    const finalLogs = [...(this.logBuffers.get(id) ?? [])];
    this.children.delete(id);
    this.childMeta.delete(id);

    if (process.platform === 'win32' && child.pid) {
      const killed = await runTaskkill(child.pid);
      if (!killed && child.exitCode === null) {
        try {
          child.kill('SIGKILL');
        } catch {
          // Process already exited
        }
      }
    } else if (child.exitCode === null) {
      child.kill('SIGTERM');
    }

    await this.tasks
      .updateServerProcess(id, {
        status: 'stopped',
        stoppedAt: new Date().toISOString(),
        logs: finalLogs
      })
      .catch(() => undefined);
    this.logBuffers.delete(id);
    return { id, status: 'stopped' };
  }

  async stopAll() {
    await Promise.all([...this.children.keys()].map(id => this.stop(id).catch(() => undefined)));
  }
}
