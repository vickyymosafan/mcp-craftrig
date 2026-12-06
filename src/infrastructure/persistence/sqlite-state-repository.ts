import type { DatabaseSync as DatabaseSyncInstance, StatementSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import { mkdir, stat } from 'node:fs/promises';
import path from 'node:path';
import type { ProjectBlueprint } from '../../domain/blueprint.js';
import { ConflictError, NotFoundError, ValidationError } from '../../domain/errors.js';
import {
  EMPTY_STATE,
  type EvidenceRecord,
  type ExecutionPlan,
  type FileLockRecord,
  type HarnessState,
  type QualityCheckpoint,
  type TaskNode
} from '../../domain/models.js';
import type { PlanStateSlice, StateRepository, StorageStats } from '../../domain/ports.js';
import { AsyncMutex } from './async-mutex.js';

type DatabaseSyncCtor = new (location: string) => DatabaseSyncInstance;

export function loadSqliteDatabaseSync(): DatabaseSyncCtor | null {
  try {
    const mod = process.getBuiltinModule?.('node:sqlite') as { DatabaseSync?: DatabaseSyncCtor } | undefined;
    return typeof mod?.DatabaseSync === 'function' ? mod.DatabaseSync : null;
  } catch {
    return null;
  }
}

interface EntityTableConfig {
  table: string;
  keyColumn: string;
  stateKey: 'plans' | 'tasks' | 'checkpoints' | 'evidence' | 'fileLocks' | 'serverProcesses' | 'blueprints' | 'interviews';
  upsertSql: string;
}

const ENTITY_TABLES: readonly EntityTableConfig[] = [
  {
    table: 'plans',
    keyColumn: 'id',
    stateKey: 'plans',
    upsertSql: 'INSERT INTO plans (id, updated_at, data) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET updated_at = excluded.updated_at, data = excluded.data'
  },
  {
    table: 'tasks',
    keyColumn: 'id',
    stateKey: 'tasks',
    upsertSql: 'INSERT INTO tasks (id, plan_id, status, phase_id, updated_at, data) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET plan_id = excluded.plan_id, status = excluded.status, phase_id = excluded.phase_id, updated_at = excluded.updated_at, data = excluded.data'
  },
  {
    table: 'checkpoints',
    keyColumn: 'id',
    stateKey: 'checkpoints',
    upsertSql: 'INSERT INTO checkpoints (id, plan_id, status, data) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET plan_id = excluded.plan_id, status = excluded.status, data = excluded.data'
  },
  {
    table: 'evidence',
    keyColumn: 'id',
    stateKey: 'evidence',
    upsertSql: 'INSERT INTO evidence (id, plan_id, task_id, kind, data) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET plan_id = excluded.plan_id, task_id = excluded.task_id, kind = excluded.kind, data = excluded.data'
  },
  {
    table: 'file_locks',
    keyColumn: 'path',
    stateKey: 'fileLocks',
    upsertSql: 'INSERT INTO file_locks (path, plan_id, task_id, data) VALUES (?, ?, ?, ?) ON CONFLICT(path) DO UPDATE SET plan_id = excluded.plan_id, task_id = excluded.task_id, data = excluded.data'
  },
  {
    table: 'server_processes',
    keyColumn: 'id',
    stateKey: 'serverProcesses',
    upsertSql: 'INSERT INTO server_processes (id, status, data) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET status = excluded.status, data = excluded.data'
  },
  {
    table: 'blueprints',
    keyColumn: 'id',
    stateKey: 'blueprints',
    upsertSql: 'INSERT INTO blueprints (id, updated_at, data) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET updated_at = excluded.updated_at, data = excluded.data'
  },
  {
    table: 'interviews',
    keyColumn: 'id',
    stateKey: 'interviews',
    upsertSql: 'INSERT INTO interviews (id, status, updated_at, data) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET status = excluded.status, updated_at = excluded.updated_at, data = excluded.data'
  }
] as const;

const TABLE_BY_NAME = new Map<string, EntityTableConfig>(ENTITY_TABLES.map(cfg => [cfg.table, cfg]));

interface PreparedTableStatements {
  selectAll: StatementSync;
  deleteByKey: StatementSync;
  upsert: StatementSync;
  count: StatementSync;
}

interface PreparedTargetedStatements {
  selectPlanById: StatementSync;
  selectTaskById: StatementSync;
  selectTasksByPlan: StatementSync;
  selectCheckpointsByPlan: StatementSync;
  selectEvidenceByPlan: StatementSync;
  selectFileLocksByPlan: StatementSync;
  selectFileLocksByTask: StatementSync;
  selectBlueprintById: StatementSync;
}

export interface SqliteStateRepositoryOptions {
  idleCloseMs?: number;
}

export class SqliteStateRepository implements StateRepository {
  private readonly mutex = new AsyncMutex();
  private readonly idleCloseMs: number;
  private db: DatabaseSyncInstance | null = null;
  private statements: Map<string, PreparedTableStatements> | null = null;
  private targeted: PreparedTargetedStatements | null = null;
  private idleTimer: NodeJS.Timeout | null = null;

  constructor(private readonly dbPath: string, options: SqliteStateRepositoryOptions = {}) {
    this.idleCloseMs = options.idleCloseMs ?? 30_000;
  }

  private scheduleIdleClose(): void {
    if (this.dbPath === ':memory:' || this.idleCloseMs <= 0) return;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      void this.mutex.run(() => {
        this.closeInternal(true);
      });
    }, this.idleCloseMs);
    this.idleTimer.unref?.();
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private prepareStatements(db: DatabaseSyncInstance): {
    tables: Map<string, PreparedTableStatements>;
    targeted: PreparedTargetedStatements;
  } {
    const tables = new Map<string, PreparedTableStatements>();
    for (const cfg of ENTITY_TABLES) {
      tables.set(cfg.table, {
        selectAll: db.prepare(`SELECT ${cfg.keyColumn} AS k, data FROM ${cfg.table}`),
        deleteByKey: db.prepare(`DELETE FROM ${cfg.table} WHERE ${cfg.keyColumn} = ?`),
        upsert: db.prepare(cfg.upsertSql),
        count: db.prepare(`SELECT COUNT(*) AS cnt FROM ${cfg.table}`)
      });
    }
    const targeted: PreparedTargetedStatements = {
      selectPlanById: db.prepare('SELECT data FROM plans WHERE id = ?'),
      selectTaskById: db.prepare('SELECT data FROM tasks WHERE id = ?'),
      selectTasksByPlan: db.prepare('SELECT id AS k, data FROM tasks WHERE plan_id = ?'),
      selectCheckpointsByPlan: db.prepare('SELECT id AS k, data FROM checkpoints WHERE plan_id = ?'),
      selectEvidenceByPlan: db.prepare('SELECT data FROM evidence WHERE plan_id = ?'),
      selectFileLocksByPlan: db.prepare('SELECT data FROM file_locks WHERE plan_id = ?'),
      selectFileLocksByTask: db.prepare('SELECT path AS k, data FROM file_locks WHERE task_id = ?'),
      selectBlueprintById: db.prepare('SELECT data FROM blueprints WHERE id = ?')
    };
    return { tables, targeted };
  }

  private async getDb(): Promise<{
    db: DatabaseSyncInstance;
    statements: Map<string, PreparedTableStatements>;
    targeted: PreparedTargetedStatements;
  }> {
    this.clearIdleTimer();
    if (this.db && this.statements && this.targeted) {
      return { db: this.db, statements: this.statements, targeted: this.targeted };
    }
    const DatabaseSync = loadSqliteDatabaseSync();
    if (!DatabaseSync) {
      throw new Error('node:sqlite DatabaseSync is unavailable in this Node.js runtime.');
    }
    const isFreshFile = this.dbPath !== ':memory:' && !existsSync(this.dbPath);
    if (this.dbPath !== ':memory:') {
      await mkdir(path.dirname(this.dbPath), { recursive: true });
    }
    const db = new DatabaseSync(this.dbPath);
    if (isFreshFile || this.dbPath === ':memory:') {
      db.exec('PRAGMA auto_vacuum = INCREMENTAL;');
    }
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('PRAGMA synchronous = NORMAL;');
    db.exec('PRAGMA busy_timeout = 5000;');
    db.exec('PRAGMA cache_size = -512;');
    db.exec('PRAGMA temp_store = MEMORY;');
    db.exec('PRAGMA journal_size_limit = 1048576;');
    db.exec('PRAGMA wal_autocheckpoint = 200;');
    if (this.dbPath !== ':memory:') {
      db.exec('PRAGMA mmap_size = 8388608;');
    }

    db.exec(`
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS plans (
        id TEXT PRIMARY KEY,
        updated_at TEXT NOT NULL,
        data TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        plan_id TEXT NOT NULL,
        status TEXT NOT NULL,
        phase_id TEXT,
        updated_at TEXT NOT NULL,
        data TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS idx_tasks_plan_status ON tasks(plan_id, status);
      CREATE TABLE IF NOT EXISTS checkpoints (
        id TEXT PRIMARY KEY,
        plan_id TEXT NOT NULL,
        status TEXT NOT NULL,
        data TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS idx_checkpoints_plan ON checkpoints(plan_id);
      CREATE TABLE IF NOT EXISTS evidence (
        id TEXT PRIMARY KEY,
        plan_id TEXT,
        task_id TEXT,
        kind TEXT NOT NULL,
        data TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS idx_evidence_plan ON evidence(plan_id);
      CREATE TABLE IF NOT EXISTS file_locks (
        path TEXT PRIMARY KEY,
        plan_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        data TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS idx_file_locks_plan ON file_locks(plan_id);
      CREATE INDEX IF NOT EXISTS idx_file_locks_task ON file_locks(task_id);
      CREATE TABLE IF NOT EXISTS server_processes (
        id TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        data TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS blueprints (
        id TEXT PRIMARY KEY,
        updated_at TEXT NOT NULL,
        data TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS interviews (
        id TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        data TEXT NOT NULL
      ) STRICT;
    `);

    const prepared = this.prepareStatements(db);
    this.migrateLegacyBlobIfPresent(db, prepared.tables);
    this.db = db;
    this.statements = prepared.tables;
    this.targeted = prepared.targeted;
    return { db, statements: prepared.tables, targeted: prepared.targeted };
  }

  private migrateLegacyBlobIfPresent(
    db: DatabaseSyncInstance,
    statements: Map<string, PreparedTableStatements>
  ): void {
    const legacyTable = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'craftrig_state'")
      .get() as { name: string } | undefined;
    if (!legacyTable) return;
    const row = db.prepare("SELECT value FROM craftrig_state WHERE key = 'state'").get() as { value: string } | undefined;
    if (row) {
      try {
        const parsed = JSON.parse(row.value) as Partial<HarnessState>;
        const state = this.normalizeState(parsed);
        const emptyBefore: Record<string, Map<string, string>> = {};
        for (const cfg of ENTITY_TABLES) emptyBefore[cfg.stateKey] = new Map<string, string>();
        db.exec('BEGIN IMMEDIATE;');
        try {
          this.writeDiff(statements, emptyBefore, state);
          db.exec('DROP TABLE craftrig_state;');
          db.exec('COMMIT;');
        } catch (err) {
          try { db.exec('ROLLBACK;'); } catch { /* ignore */ }
          throw err;
        }
      } catch {
        // Leave legacy table untouched if unreadable
      }
    } else {
      db.exec('DROP TABLE IF EXISTS craftrig_state;');
    }
  }

  private normalizeState(parsed: Partial<HarnessState>): HarnessState {
    const tasks = Object.fromEntries(
      Object.entries(parsed.tasks ?? {}).map(([id, task]) => [id, { ...task, ownedPaths: task.ownedPaths ?? [] }])
    );
    return {
      ...structuredClone(EMPTY_STATE),
      ...parsed,
      tasks,
      fileLocks: parsed.fileLocks ?? {},
      blueprints: parsed.blueprints ?? {},
      interviews: parsed.interviews ?? {}
    };
  }

  private loadStateWithSnapshotsSync(
    statements: Map<string, PreparedTableStatements>,
    captureSnapshots: boolean
  ): { state: HarnessState; rawSnapshots: Record<string, Map<string, string>> } {
    const state = structuredClone(EMPTY_STATE);
    const rawSnapshots: Record<string, Map<string, string>> = {};

    for (const cfg of ENTITY_TABLES) {
      const stmt = statements.get(cfg.table)!;
      const rows = stmt.selectAll.all() as Array<{ k: string; data: string }>;
      const target = (state[cfg.stateKey] ??= {}) as Record<string, unknown>;
      const snap = captureSnapshots ? new Map<string, string>() : null;

      for (const row of rows) {
        try {
          const parsed = JSON.parse(row.data) as Record<string, unknown>;
          let mutated = false;
          if (cfg.stateKey === 'tasks' && !Array.isArray(parsed.ownedPaths)) {
            parsed.ownedPaths = [];
            mutated = true;
          }
          target[row.k] = parsed;
          if (snap) {
            snap.set(row.k, mutated ? '' : row.data);
          }
        } catch {
          // Skip corrupted row
        }
      }
      if (snap) {
        rawSnapshots[cfg.stateKey] = snap;
      }
    }

    return { state, rawSnapshots };
  }

  private upsertEntity(
    stmt: StatementSync,
    cfg: EntityTableConfig,
    key: string,
    raw: Record<string, unknown>,
    serialized: string
  ): void {
    switch (cfg.table) {
      case 'plans':
        stmt.run(key, String(raw.updatedAt ?? ''), serialized);
        break;
      case 'tasks':
        stmt.run(
          key,
          String(raw.planId ?? ''),
          String(raw.status ?? 'pending'),
          raw.phaseId ? String(raw.phaseId) : null,
          String(raw.updatedAt ?? ''),
          serialized
        );
        break;
      case 'checkpoints': {
        const planId = key.includes(':') ? key.slice(0, key.indexOf(':')) : '';
        stmt.run(key, planId, String(raw.status ?? 'pending'), serialized);
        break;
      }
      case 'evidence':
        stmt.run(
          key,
          raw.planId ? String(raw.planId) : null,
          raw.taskId ? String(raw.taskId) : null,
          String(raw.kind ?? 'other'),
          serialized
        );
        break;
      case 'file_locks':
        stmt.run(key, String(raw.planId ?? ''), String(raw.taskId ?? ''), serialized);
        break;
      case 'server_processes':
        stmt.run(key, String(raw.status ?? 'starting'), serialized);
        break;
      case 'blueprints':
        stmt.run(key, String(raw.updatedAt ?? ''), serialized);
        break;
      case 'interviews':
        stmt.run(key, String(raw.status ?? 'in_progress'), String(raw.updatedAt ?? ''), serialized);
        break;
    }
  }

  private writeDiff(
    statements: Map<string, PreparedTableStatements>,
    before: Record<string, Map<string, string>>,
    afterState: HarnessState
  ): void {
    for (const cfg of ENTITY_TABLES) {
      const stmt = statements.get(cfg.table)!;
      const prevMap = before[cfg.stateKey] ?? new Map<string, string>();
      const nextCollection = ((afterState[cfg.stateKey] ?? {}) as unknown) as Record<string, Record<string, unknown>>;
      const nextKeys = new Set(Object.keys(nextCollection));

      for (const oldKey of prevMap.keys()) {
        if (!nextKeys.has(oldKey)) {
          stmt.deleteByKey.run(oldKey);
        }
      }

      for (const [key, value] of Object.entries(nextCollection)) {
        const serialized = JSON.stringify(value);
        if (prevMap.get(key) !== serialized) {
          this.upsertEntity(stmt.upsert, cfg, key, value, serialized);
        }
      }
    }
  }

  async readPlanSlice(planId: string): Promise<PlanStateSlice> {
    return this.mutex.run(async () => {
      const { targeted } = await this.getDb();
      try {
        const planRow = targeted.selectPlanById.get(planId) as { data: string } | undefined;
        if (!planRow) {
          return { plan: null, tasks: [], checkpoints: [], evidence: [], fileLocks: [], blueprint: null };
        }
        const plan = JSON.parse(planRow.data) as ExecutionPlan;

        const taskRows = targeted.selectTasksByPlan.all(planId) as Array<{ k: string; data: string }>;
        const taskById = new Map<string, TaskNode>();
        for (const row of taskRows) {
          try {
            const parsed = JSON.parse(row.data) as TaskNode;
            if (!Array.isArray(parsed.ownedPaths)) parsed.ownedPaths = [];
            taskById.set(row.k, parsed);
          } catch {
            // Skip corrupted row
          }
        }
        const tasks = plan.taskIds.map(id => taskById.get(id)).filter((t): t is TaskNode => Boolean(t));

        const cpRows = targeted.selectCheckpointsByPlan.all(planId) as Array<{ k: string; data: string }>;
        const cpById = new Map<string, QualityCheckpoint>();
        for (const row of cpRows) {
          try {
            cpById.set(row.k, JSON.parse(row.data) as QualityCheckpoint);
          } catch {
            // Skip corrupted row
          }
        }
        const checkpoints = plan.checkpointIds
          .map(dim => cpById.get(`${plan.id}:${dim}`))
          .filter((c): c is QualityCheckpoint => Boolean(c));

        const evidenceRows = targeted.selectEvidenceByPlan.all(planId) as Array<{ data: string }>;
        const evidence: EvidenceRecord[] = [];
        for (const row of evidenceRows) {
          try {
            evidence.push(JSON.parse(row.data) as EvidenceRecord);
          } catch {
            // Skip corrupted row
          }
        }
        evidence.sort((a, b) => a.createdAt.localeCompare(b.createdAt));

        const lockRows = targeted.selectFileLocksByPlan.all(planId) as Array<{ data: string }>;
        const fileLocks: FileLockRecord[] = [];
        for (const row of lockRows) {
          try {
            fileLocks.push(JSON.parse(row.data) as FileLockRecord);
          } catch {
            // Skip corrupted row
          }
        }
        fileLocks.sort((a, b) => a.path.localeCompare(b.path));

        let blueprint: ProjectBlueprint | null = null;
        if (plan.blueprintId) {
          const bpRow = targeted.selectBlueprintById.get(plan.blueprintId) as { data: string } | undefined;
          if (bpRow) {
            try {
              blueprint = JSON.parse(bpRow.data) as ProjectBlueprint;
            } catch {
              blueprint = null;
            }
          }
        }

        return { plan, tasks, checkpoints, evidence, fileLocks, blueprint };
      } finally {
        this.scheduleIdleClose();
      }
    });
  }

  async updateTaskLeaseDirect(
    taskId: string,
    agentId: string,
    timestamp: string,
    leaseExpiresAt: string,
    extendMs: number
  ): Promise<TaskNode> {
    return this.mutex.run(async () => {
      const { db, statements, targeted } = await this.getDb();
      db.exec('BEGIN IMMEDIATE;');
      try {
        const taskRow = targeted.selectTaskById.get(taskId) as { data: string } | undefined;
        if (!taskRow) throw new NotFoundError('Task', taskId);
        const task = JSON.parse(taskRow.data) as TaskNode;
        if (!Array.isArray(task.ownedPaths)) task.ownedPaths = [];
        if (task.status !== 'in_progress') {
          throw new ConflictError(`Task must be in_progress to heartbeat. Current: ${task.status}`);
        }
        if (task.claimedBy !== agentId) {
          throw new ConflictError(`Task is claimed by "${task.claimedBy ?? 'unassigned'}", not "${agentId}".`);
        }

        const updated: TaskNode = { ...task, updatedAt: timestamp, leaseExpiresAt, leaseTimeoutMs: extendMs };
        this.upsertEntity(
          statements.get('tasks')!.upsert,
          TABLE_BY_NAME.get('tasks')!,
          taskId,
          updated as unknown as Record<string, unknown>,
          JSON.stringify(updated)
        );

        const lockRows = targeted.selectFileLocksByTask.all(taskId) as Array<{ k: string; data: string }>;
        const lockStmt = statements.get('file_locks')!.upsert;
        const lockCfg = TABLE_BY_NAME.get('file_locks')!;
        for (const row of lockRows) {
          const lock = JSON.parse(row.data) as FileLockRecord;
          const nextLock: FileLockRecord = { ...lock, expiresAt: leaseExpiresAt };
          this.upsertEntity(
            lockStmt,
            lockCfg,
            row.k,
            nextLock as unknown as Record<string, unknown>,
            JSON.stringify(nextLock)
          );
        }

        const planRow = targeted.selectPlanById.get(task.planId) as { data: string } | undefined;
        if (planRow) {
          const plan = JSON.parse(planRow.data) as ExecutionPlan;
          const nextPlan: ExecutionPlan = { ...plan, updatedAt: timestamp };
          this.upsertEntity(
            statements.get('plans')!.upsert,
            TABLE_BY_NAME.get('plans')!,
            task.planId,
            nextPlan as unknown as Record<string, unknown>,
            JSON.stringify(nextPlan)
          );
        }

        db.exec('COMMIT;');
        return updated;
      } catch (error) {
        try { db.exec('ROLLBACK;'); } catch { /* ignore */ }
        throw error;
      } finally {
        this.scheduleIdleClose();
      }
    });
  }

  async insertEvidenceDirect(
    input: Omit<EvidenceRecord, 'id' | 'createdAt'>,
    id: string,
    createdAt: string
  ): Promise<EvidenceRecord> {
    return this.mutex.run(async () => {
      const { db, statements, targeted } = await this.getDb();
      db.exec('BEGIN IMMEDIATE;');
      try {
        let planId = input.planId;
        if (planId) {
          const planRow = targeted.selectPlanById.get(planId) as { data: string } | undefined;
          if (!planRow) throw new NotFoundError('Plan', planId);
        }
        if (input.taskId) {
          const taskRow = targeted.selectTaskById.get(input.taskId) as { data: string } | undefined;
          if (!taskRow) throw new NotFoundError('Task', input.taskId);
          const task = JSON.parse(taskRow.data) as TaskNode;
          if (planId && planId !== task.planId) {
            throw new ValidationError('Evidence planId does not match the task plan.');
          }
          planId = task.planId;
        }
        const record: EvidenceRecord = { ...input, planId, id, createdAt };
        this.upsertEntity(
          statements.get('evidence')!.upsert,
          TABLE_BY_NAME.get('evidence')!,
          record.id,
          record as unknown as Record<string, unknown>,
          JSON.stringify(record)
        );
        db.exec('COMMIT;');
        return record;
      } catch (error) {
        try { db.exec('ROLLBACK;'); } catch { /* ignore */ }
        throw error;
      } finally {
        this.scheduleIdleClose();
      }
    });
  }

  async read(): Promise<HarnessState> {
    return this.mutex.run(async () => {
      const { statements } = await this.getDb();
      try {
        return this.loadStateWithSnapshotsSync(statements, false).state;
      } finally {
        this.scheduleIdleClose();
      }
    });
  }

  async transact<T>(operation: (state: HarnessState) => T | Promise<T>): Promise<T> {
    return this.mutex.run(async () => {
      const { db, statements } = await this.getDb();
      db.exec('BEGIN IMMEDIATE;');
      try {
        const { state, rawSnapshots } = this.loadStateWithSnapshotsSync(statements, true);
        const result = await operation(state);
        this.writeDiff(statements, rawSnapshots, state);
        db.exec('COMMIT;');
        return result;
      } catch (error) {
        try {
          db.exec('ROLLBACK;');
        } catch {
          // Ignore rollback failure if transaction was not started
        }
        throw error;
      } finally {
        this.scheduleIdleClose();
      }
    });
  }

  async vacuumIncremental(pages = 100): Promise<void> {
    await this.mutex.run(async () => {
      const { db } = await this.getDb();
      try {
        db.exec(`PRAGMA incremental_vacuum(${Math.max(1, Math.floor(pages))});`);
        db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
      } finally {
        this.scheduleIdleClose();
      }
    });
  }

  async getStorageStats(): Promise<StorageStats> {
    return this.mutex.run(async () => {
      const wasOpen = this.db !== null;
      const { statements } = await this.getDb();
      const countOf = (table: string) => {
        const row = statements.get(table)!.count.get() as { cnt: number };
        return Number(row?.cnt ?? 0);
      };
      const counts = {
        plans: countOf('plans'),
        tasks: countOf('tasks'),
        checkpoints: countOf('checkpoints'),
        evidence: countOf('evidence'),
        fileLocks: countOf('file_locks'),
        blueprints: countOf('blueprints'),
        interviews: countOf('interviews')
      };
      let dbBytes = 0;
      let walBytes = 0;
      if (this.dbPath !== ':memory:') {
        dbBytes = await stat(this.dbPath).then(s => s.size).catch(() => 0);
        walBytes = await stat(`${this.dbPath}-wal`).then(s => s.size).catch(() => 0);
      }
      this.scheduleIdleClose();
      return {
        backend: 'sqlite',
        dbBytes,
        walBytes,
        isOpen: wasOpen,
        counts
      };
    });
  }

  isOpen(): boolean {
    return this.db !== null;
  }

  private closeInternal(truncateWal: boolean): void {
    this.clearIdleTimer();
    if (!this.db) return;
    try {
      if (truncateWal && this.dbPath !== ':memory:') {
        try { this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);'); } catch { /* ignore */ }
        try { this.db.exec('PRAGMA optimize;'); } catch { /* ignore */ }
      }
      this.db.close();
    } finally {
      this.db = null;
      this.statements = null;
      this.targeted = null;
    }
  }

  close(): void {
    this.closeInternal(true);
  }
}
