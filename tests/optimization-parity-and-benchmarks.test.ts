import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { SqliteStateRepository } from '../src/infrastructure/persistence/sqlite-state-repository.js';
import { JsonStateRepository } from '../src/infrastructure/persistence/json-state-repository.js';
import { WorkspaceFileFingerprinter } from '../src/infrastructure/persistence/file-fingerprinter.js';
import { WorkspaceGuard } from '../src/infrastructure/security/workspace-guard.js';
import { ChecklistDocumentWriter } from '../src/infrastructure/persistence/checklist-document-writer.js';
import {
  archivePlanSnapshot,
  readArchivedPlanSnapshot,
  resetPeriodicQuotaCooldown,
  shouldRunPeriodicQuota
} from '../src/infrastructure/persistence/evidence-store.js';
import { ModuleRegistry } from '../src/infrastructure/catalog/module-registry.js';
import { FileSkillRegistry } from '../src/infrastructure/skills/file-skill-registry.js';
import { PlaywrightInspector } from '../src/infrastructure/browser/playwright-inspector.js';
import { TaskPlanner } from '../src/application/task-planner.js';
import { TaskService } from '../src/application/task-service.js';
import { createMcpServer } from '../src/interfaces/mcp/server.js';
import {
  formatResponsiveReportForWire,
  formatVisualA11yReportForWire
} from '../src/interfaces/mcp/mcp-context.js';
import type {
  BrowserInspectorPort,
  DevServerPort,
  GitChangesReaderPort,
  ResponsiveInspectionReport,
  VisualA11yAuditReport
} from '../src/domain/ports.js';

test('SQLite fast-path (readPlanSlice, updateTaskLeaseDirect, insertEvidenceDirect) matches JsonStateRepository semantics exactly', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'craftrig-parity-'));
  const sqliteRepo = new SqliteStateRepository(':memory:');
  const jsonRepo = new JsonStateRepository(path.join(dir, 'state.json'));

  try {
    const sqliteSvc = new TaskService(sqliteRepo, new TaskPlanner());
    const jsonSvc = new TaskService(jsonRepo, new TaskPlanner());

    // Create multiple plans to ensure readPlanSlice isolates target plan cleanly
    const extraSqlite = await sqliteSvc.createPlan({ title: 'Other plan', request: 'Build backend API service' });
    await jsonSvc.createPlan({ title: 'Other plan', request: 'Build backend API service' });

    const sPlan = await sqliteSvc.createPlan({ title: 'Target plan', request: 'Build frontend dashboard with auth' });
    const jPlan = await jsonSvc.createPlan({ title: 'Target plan', request: 'Build frontend dashboard with auth' });

    const sTask = sPlan.tasks[0]!;
    const jTask = jPlan.tasks[0]!;
    await sqliteSvc.claimTask(sTask.id, 'agent-1', ['src/a.ts']);
    await jsonSvc.claimTask(jTask.id, 'agent-1', ['src/a.ts']);

    // Direct heartbeat must extend task lease AND lock expiresAt, and reject wrong agent
    await assert.rejects(() => sqliteSvc.heartbeatTask(sTask.id, 'wrong-agent'), /claimed by/i);
    await assert.rejects(() => jsonSvc.heartbeatTask(jTask.id, 'wrong-agent'), /claimed by/i);

    const sHb = await sqliteSvc.heartbeatTask(sTask.id, 'agent-1', 600_000);
    const jHb = await jsonSvc.heartbeatTask(jTask.id, 'agent-1', 600_000);
    assert.equal(sHb.leaseTimeoutMs, jHb.leaseTimeoutMs);

    const sLocks = await sqliteSvc.listFileLocks({ taskId: sTask.id });
    assert.equal(sLocks[0]?.expiresAt, sHb.leaseExpiresAt);

    // Direct evidence insert must validate plan/task mismatch and scope cleanly
    await assert.rejects(
      () => sqliteSvc.recordEvidence({
        planId: extraSqlite.plan.id,
        taskId: sTask.id,
        kind: 'test-report',
        title: 'Mismatch',
        description: 'Wrong plan',
        path: 'README.md',
        uri: null,
        metadata: {},
        createdBy: 'qa'
      }),
      /does not match/i
    );

    const sEv = await sqliteSvc.recordEvidence({
      planId: sPlan.plan.id,
      taskId: sTask.id,
      kind: 'test-report',
      title: 'Parity evidence',
      description: 'Valid',
      path: 'README.md',
      uri: null,
      metadata: { ok: true },
      createdBy: 'qa'
    });
    const jEv = await jsonSvc.recordEvidence({
      planId: jPlan.plan.id,
      taskId: jTask.id,
      kind: 'test-report',
      title: 'Parity evidence',
      description: 'Valid',
      path: 'README.md',
      uri: null,
      metadata: { ok: true },
      createdBy: 'qa'
    });
    assert.equal(sEv.kind, jEv.kind);

    const sBundle = await sqliteSvc.getPlanChecklistBundle(sPlan.plan.id);
    const jBundle = await jsonSvc.getPlanChecklistBundle(jPlan.plan.id);
    assert.equal(sBundle.tasks.length, jBundle.tasks.length);
    assert.equal(sBundle.checkpoints.length, jBundle.checkpoints.length);
    assert.equal(sBundle.evidence.length, 1);
    assert.equal(jBundle.evidence.length, 1);
    assert.equal(sBundle.fileLocks.length, 1);

    const sInsights = await sqliteSvc.getPlanInsights(sPlan.plan.id);
    const jInsights = await jsonSvc.getPlanInsights(jPlan.plan.id);
    assert.equal(sInsights.totalTasks, jInsights.totalTasks);
    assert.equal(sInsights.inProgressTasks, jInsights.inProgressTasks);
    assert.equal(sInsights.criticalPath.length, jInsights.criticalPath.length);
  } finally {
    sqliteRepo.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('WorkspaceFileFingerprinter caches SHA-256 on identical (mtimeMs, size) and immediately invalidates on disk edits', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'craftrig-fp-cache-'));
  try {
    const root = await realpath(dir);
    const file = path.join(root, 'sample.txt');
    await writeFile(file, 'version-1', 'utf8');

    const fp = new WorkspaceFileFingerprinter(new WorkspaceGuard(root));
    const first = await fp.capture('sample.txt');
    const second = await fp.capture('sample.txt');
    assert.equal(first.sha256, second.sha256);
    assert.equal(fp.getCacheStats().misses, 1);
    assert.equal(fp.getCacheStats().hits, 1);

    await new Promise(resolve => setTimeout(resolve, 25));
    await writeFile(file, 'version-2-updated', 'utf8');
    const third = await fp.capture('sample.txt');
    assert.notEqual(third.sha256, first.sha256);
    assert.equal(fp.getCacheStats().misses, 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('ModuleRegistry and FileSkillRegistry use mtime caches and reflect live edits immediately', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'craftrig-reg-cache-'));
  try {
    const catalogPath = path.join(dir, 'modules.json');
    await writeFile(
      catalogPath,
      JSON.stringify({ modules: [{ id: 1, name: 'ModA', cluster: 'Core', function: 'FnA', capabilities: ['a'] }] }),
      'utf8'
    );
    const modReg = new ModuleRegistry(catalogPath);
    assert.equal((await modReg.list()).length, 1);
    assert.equal((await modReg.list('ModA')).length, 1);

    await new Promise(resolve => setTimeout(resolve, 25));
    await writeFile(
      catalogPath,
      JSON.stringify({
        modules: [
          { id: 1, name: 'ModA', cluster: 'Core', function: 'FnA', capabilities: ['a'] },
          { id: 2, name: 'ModB', cluster: 'Core', function: 'FnB', capabilities: ['b'] }
        ]
      }),
      'utf8'
    );
    assert.equal((await modReg.list()).length, 2);

    const skillDir = path.join(dir, 'skills', 'demo');
    await mkdir(skillDir, { recursive: true });
    await writeFile(path.join(skillDir, 'SKILL.md'), '---\nname: demo\ndescription: v1\n---\n# v1\n', 'utf8');
    const skillReg = new FileSkillRegistry(path.join(dir, 'skills'), dir);
    assert.equal((await skillReg.list())[0]?.description, 'v1');

    await new Promise(resolve => setTimeout(resolve, 25));
    await writeFile(path.join(skillDir, 'SKILL.md'), '---\nname: demo\ndescription: v2-live\n---\n# v2\n', 'utf8');
    assert.equal((await skillReg.list())[0]?.description, 'v2-live');
    assert.match((await skillReg.readSkill('demo'))?.content ?? '', /# v2/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('Final craftrig_complete_task runs git status only ONCE total (shared with ChecklistDocumentWriter) and omits list_skills inputSchema', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'craftrig-single-git-'));
  const repo = new SqliteStateRepository(':memory:');
  try {
    const root = await realpath(dir);
    await writeFile(path.join(root, 'app.ts'), 'export const v = 1;\n', 'utf8');

    let gitCalls = 0;
    const spyGit: GitChangesReaderPort = {
      async readWorkingTreeChanges() {
        gitCalls += 1;
        return {
          isGitRepo: true,
          changedFiles: ['app.ts'],
          entries: [{ path: 'app.ts', indexStatus: ' ', workingTreeStatus: 'M', rawStatus: ' M', isUnmergedConflict: false }]
        };
      }
    };

    const guard = new WorkspaceGuard(root);
    const fingerprinter = new WorkspaceFileFingerprinter(guard);
    const taskService = new TaskService(repo, new TaskPlanner(), spyGit, fingerprinter);
    const checklistWriter = new ChecklistDocumentWriter(taskService, guard);
    const server = createMcpServer({
      workspaceRoot: root,
      harnessRoot: process.cwd(),
      guard,
      taskService,
      inspector: {} as BrowserInspectorPort,
      devServer: {} as DevServerPort,
      skillRegistry: new FileSkillRegistry(path.join(process.cwd(), '.agent', 'skills'), process.cwd()),
      moduleRegistry: new ModuleRegistry(path.join(process.cwd(), 'catalogs', 'modules.json')),
      checklistWriter,
      maxParallelTasks: 4,
      browserTimeoutMs: 5000,
      gitChangesReader: spyGit,
      fileFingerprinter: fingerprinter
    });

    const tools = (server as unknown as {
      _registeredTools: Record<string, { inputSchema?: unknown; handler: (args?: Record<string, unknown>) => Promise<{ isError?: boolean; content: Array<{ type: string; text: string }> }> }>;
    })._registeredTools;

    // Zero-arg craftrig_list_skills omits inputSchema per MCP SDK v2 guidance
    assert.equal(tools['craftrig_list_skills']?.inputSchema, undefined);
    const skillsRes = await tools['craftrig_list_skills']!.handler();
    assert.ok(!skillsRes.isError);
    assert.ok(JSON.parse(skillsRes.content[0]!.text).length >= 21);

    // Compact vs full ingest_blueprint response size
    const compactIngestRes = await tools['craftrig_ingest_blueprint']!.handler({
      markdown: '# Compact Test\n\n## Phase 1: Core\n- Build /dashboard\n\n## Phase 2: Polish\n- Add /settings'
    });
    const fullIngestRes = await tools['craftrig_ingest_blueprint']!.handler({
      markdown: '# Compact Test\n\n## Phase 1: Core\n- Build /dashboard\n\n## Phase 2: Polish\n- Add /settings',
      includeFullPlan: true
    });
    assert.ok(
      compactIngestRes.content[0]!.text.length < fullIngestRes.content[0]!.text.length * 0.7,
      'compact ingest_blueprint should significantly shrink wire payload'
    );

    // Create 1-task plan directly in repo to test final complete_task git call count
    const created = await taskService.createPlan({ title: 'Single task', request: 'Build backend health endpoint' });
    const onlyTask = created.tasks[0]!;
    await repo.transact(state => {
      for (const t of created.tasks.slice(1)) {
        state.tasks[t.id]!.status = 'completed';
      }
    });
    await taskService.claimTask(onlyTask.id, 'agent-final');
    const ev = await taskService.recordEvidence({
      planId: created.plan.id,
      taskId: onlyTask.id,
      kind: 'test-report',
      title: 'Tests pass',
      description: 'ok',
      path: 'app.ts',
      uri: null,
      metadata: {},
      createdBy: 'agent-final'
    });

    gitCalls = 0;
    const completeRes = await tools['craftrig_complete_task']!.handler({
      taskId: onlyTask.id,
      status: 'completed',
      evidenceIds: [ev.id]
    });
    assert.ok(!completeRes.isError);
    assert.equal(gitCalls, 1, 'Final complete_task + ChecklistDocumentWriter must invoke git status only once');

    const payload = JSON.parse(completeRes.content[0]!.text);
    const checklistContent = await readFile(path.join(root, payload.checklistPath), 'utf8');
    assert.match(checklistContent, /Conventional Commit \(No Push\)/);
    assert.match(checklistContent, /Verified Disk Files/);
  } finally {
    repo.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('formatResponsiveReportForWire and formatVisualA11yReportForWire shrink PASS payloads dramatically while preserving full FAIL details', () => {
  const responsiveReport: ResponsiveInspectionReport = {
    runId: 'run-1',
    baseUrl: 'http://127.0.0.1:3000/',
    startedAt: '2026-01-01T00:00:00.000Z',
    finishedAt: '2026-01-01T00:00:02.000Z',
    routeCount: 1,
    viewportCount: 13,
    totalCases: 13,
    passedCases: 12,
    failedCases: 1,
    overallStatus: 'fail',
    reportPath: '/tmp/responsive-report.json',
    results: Array.from({ length: 13 }, (_, i) => ({
      route: '/',
      viewport: { name: `vp-${i}`, width: 320 + i * 100, height: 800, isMobile: i < 6, hasTouch: i < 8, deviceScaleFactor: i < 8 ? 2 : 1 },
      finalUrl: 'http://127.0.0.1:3000/',
      documentWidth: i === 0 ? 500 : 320 + i * 100,
      viewportWidth: 320 + i * 100,
      horizontalOverflow: i === 0 ? 180 : 0,
      overflowElements: [],
      outOfBoundsElements: i === 0 ? [{ selector: 'div.wide', left: 0, right: 500, width: 500 }] : [],
      consoleErrors: [],
      pageErrors: [],
      failedRequests: [],
      httpErrors: [],
      screenshotPath: null,
      screenshotBytes: 0,
      metricsHash: `hash-${i}`,
      tracePath: i === 0 ? '/tmp/trace.zip' : null,
      cdpMetrics: { jsHeapUsedSize: 1000, jsHeapTotalSize: 2000, nodes: 100, layoutCount: 2, recalcStyleCount: 3 },
      passed: i !== 0,
      issues: i === 0 ? ['Document has 180px horizontal overflow.'] : []
    }))
  };

  const fullLen = JSON.stringify(formatResponsiveReportForWire(responsiveReport, 'full')).length;
  const compact = formatResponsiveReportForWire(responsiveReport, 'compact');
  const compactLen = JSON.stringify(compact).length;
  assert.ok(compactLen < fullLen * 0.4, `Expected compact (${compactLen}) < 40% of full (${fullLen})`);
  assert.equal((compact as { passedCasesSummary: string[] }).passedCasesSummary.length, 12);
  assert.equal((compact as { failedResults: unknown[] }).failedResults.length, 1);

  const visualReport: VisualA11yAuditReport = {
    runId: 'va-1',
    baseUrl: 'http://127.0.0.1:3000/',
    startedAt: '2026-01-01T00:00:00.000Z',
    finishedAt: '2026-01-01T00:00:02.000Z',
    testedColorSchemes: ['light', 'dark'],
    totalCases: 4,
    passedCases: 4,
    failedCases: 0,
    totalContrastViolations: 0,
    totalAxeViolations: 0,
    totalIncompleteContrast: 1,
    themeToggleCheck: null,
    overallStatus: 'pass',
    reportPath: '/tmp/visual-a11y-report.json',
    results: [
      {
        route: '/', colorScheme: 'light', viewport: { name: 'laptop-1280', width: 1280, height: 800, isMobile: false, hasTouch: false, deviceScaleFactor: 1 },
        finalUrl: 'http://127.0.0.1:3000/', axeViolations: [], contrastIssues: [],
        incompleteContrast: [{ selector: '.hero', textSample: 'Hello', reason: 'bgImage' }],
        typographyIssues: [], targetSizeIssues: [], occlusionIssues: [], polarityIssues: [],
        reducedMotionHiddenCount: 0, fontErrors: [], clsScore: 0, ariaSnapshotPath: '/tmp/a.yml',
        screenshotPath: null, screenshotBytes: 0, metricsHash: 'h1', tracePath: null, cdpMetrics: null,
        consoleErrors: [], pageErrors: [], passed: true, issues: []
      }
    ]
  };
  const compactVisual = formatVisualA11yReportForWire(visualReport, 'compact') as {
    passedCasesSummary: string[];
    incompleteContrastCases?: unknown[];
  };
  assert.deepEqual(compactVisual.passedCasesSummary, ['/[light]@laptop-1280']);
  assert.equal(compactVisual.incompleteContrastCases?.length, 1);
});

test('PlaywrightInspector device-group context reuse preserves per-viewport overflow & trace isolation', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'craftrig-pw-reuse-'));
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html>
      <html>
        <head>
          <meta name="viewport" content="width=device-width, initial-scale=1" />
          <style>
            body { margin: 0; font-family: sans-serif; }
            .box { width: 100%; height: 80px; background: #eee; }
            @media (max-width: 400px) { .box { width: 520px; } }
          </style>
        </head>
        <body><div class="box">Responsive test</div></body>
      </html>`);
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');

  try {
    const inspector = new PlaywrightInspector();
    const report = await inspector.inspectResponsive({
      baseUrl: `http://127.0.0.1:${address.port}`,
      routes: ['/'],
      viewports: [
        { name: 'mobile-360', width: 360, height: 800, isMobile: true, hasTouch: true, deviceScaleFactor: 2 },
        { name: 'mobile-430', width: 430, height: 932, isMobile: true, hasTouch: true, deviceScaleFactor: 2 },
        { name: 'tablet-768', width: 768, height: 1024, isMobile: false, hasTouch: true, deviceScaleFactor: 2 },
        { name: 'desktop-1280', width: 1280, height: 800, isMobile: false, hasTouch: false, deviceScaleFactor: 1 }
      ],
      evidenceDirectory: dir,
      timeoutMs: 10_000,
      allowedOverflowSelectors: [],
      captureScreenshots: 'failures-only'
    });

    assert.equal(report.totalCases, 4);
    assert.equal(report.passedCases, 3);
    assert.equal(report.failedCases, 1);
    assert.equal(report.results[0]?.viewport.name, 'mobile-360');
    assert.equal(report.results[0]?.passed, false);
    assert.ok(report.results[0]?.tracePath, 'failed viewport must save trace chunk');
    // Same mobile device-group context (mobile-430) must pass cleanly without trace contamination
    assert.equal(report.results[1]?.viewport.name, 'mobile-430');
    assert.equal(report.results[1]?.passed, true);
    assert.equal(report.results[1]?.tracePath, null);
    assert.equal(report.results[2]?.passed, true);
    assert.equal(report.results[3]?.passed, true);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});

test('Async Brotli archive round-trips losslessly and periodic quota cooldown throttles back-to-back scans', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'craftrig-brotli-async-'));
  try {
    const payload = { planId: 'p-1', unicode: 'Halo Craftrig — optimasi ✨', rows: Array.from({ length: 50 }, (_, i) => ({ i, text: 'sample-data' })) };
    const archived = await archivePlanSnapshot(dir, 'p-1', payload);
    assert.ok(archived.compressedBytes < archived.rawBytes);
    const restored = await readArchivedPlanSnapshot<typeof payload>(archived.archivePath);
    assert.deepEqual(restored, payload);

    resetPeriodicQuotaCooldown();
    assert.equal(shouldRunPeriodicQuota(dir, 30_000, 100_000), true);
    assert.equal(shouldRunPeriodicQuota(dir, 30_000, 105_000), false);
    assert.equal(shouldRunPeriodicQuota(dir, 30_000, 131_000), true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
