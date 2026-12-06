import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { isSensitiveSecretFilePath, scanTextForSecrets } from '../src/domain/secret-scanner.js';
import { computeBrowserRegressionDiff } from '../src/application/regression-diff.js';
import { TaskPlanner } from '../src/application/task-planner.js';
import { TaskService } from '../src/application/task-service.js';
import { SqliteStateRepository } from '../src/infrastructure/persistence/sqlite-state-repository.js';
import { WorkspaceGuard } from '../src/infrastructure/security/workspace-guard.js';
import { WorkspaceFileFingerprinter } from '../src/infrastructure/persistence/file-fingerprinter.js';
import { ChecklistDocumentWriter } from '../src/infrastructure/persistence/checklist-document-writer.js';
import { FileSkillRegistry } from '../src/infrastructure/skills/file-skill-registry.js';
import { ModuleRegistry } from '../src/infrastructure/catalog/module-registry.js';
import { PlaywrightInspector } from '../src/infrastructure/browser/playwright-inspector.js';
import {
  CRAFTRIG_SERVER_INSTRUCTIONS,
  CRAFTRIG_SERVER_VERSION,
  createMcpServer
} from '../src/interfaces/mcp/server.js';
import type { BrowserInspectorPort, DevServerPort, GitChangesReaderPort } from '../src/domain/ports.js';
import type { EvidenceRecord } from '../src/domain/models.js';

test('MCP SDK v2 metadata sets server instructions, openWorldHint=false, titles on all 39 tools, and syncs package.json version', async () => {
  const pkg = JSON.parse(await readFile(path.join(process.cwd(), 'package.json'), 'utf8')) as { version: string };
  assert.equal(pkg.version, CRAFTRIG_SERVER_VERSION);
  assert.match(CRAFTRIG_SERVER_INSTRUCTIONS, /craftrig_autopilot_next/);
  assert.match(CRAFTRIG_SERVER_INSTRUCTIONS, /git push/i);

  const dir = await mkdtemp(path.join(tmpdir(), 'craftrig-meta-'));
  const repo = new SqliteStateRepository(':memory:');
  try {
    const root = await realpath(dir);
    const guard = new WorkspaceGuard(root);
    const taskService = new TaskService(repo, new TaskPlanner());
    const server = createMcpServer({
      workspaceRoot: root,
      harnessRoot: process.cwd(),
      guard,
      taskService,
      inspector: {} as BrowserInspectorPort,
      devServer: {} as DevServerPort,
      skillRegistry: new FileSkillRegistry(path.join(process.cwd(), '.agent', 'skills'), process.cwd()),
      moduleRegistry: new ModuleRegistry(path.join(process.cwd(), 'catalogs', 'modules.json')),
      checklistWriter: new ChecklistDocumentWriter(taskService, guard),
      maxParallelTasks: 4,
      browserTimeoutMs: 5000
    });

    const lowLevel = (server as unknown as { server: { _instructions?: string } }).server;
    assert.equal(lowLevel._instructions, CRAFTRIG_SERVER_INSTRUCTIONS);

    const registeredTools = (server as unknown as {
      _registeredTools: Record<string, { title?: string; annotations?: { title?: string; openWorldHint?: boolean } }>;
    })._registeredTools;
    const entries = Object.entries(registeredTools);
    assert.equal(entries.length, 39);
    for (const [name, tool] of entries) {
      assert.equal(tool.annotations?.openWorldHint, false, `${name} must declare openWorldHint: false`);
      assert.ok(tool.title && tool.title.length >= 3, `${name} must declare a human-readable title`);
    }
  } finally {
    repo.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('PlaywrightInspector captures real LCP/CLS via PerformanceObserver and blocks CLS > 0.1 while passing stable pages', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'craftrig-cwv-'));
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    if (req.url === '/shifty') {
      res.end(`<!doctype html>
        <html lang="en"><head><title>Shifty</title>
        <style>body{margin:0;background:#fff;color:#111;font-family:sans-serif} main{padding:24px}</style>
        </head><body>
          <div id="banner" style="height:0;background:#ddd"></div>
          <main><h1>Large Hero Headline For LCP Measurement</h1><p>Stable body text content.</p></main>
          <script>
            requestAnimationFrame(() => {
              requestAnimationFrame(() => {
                document.getElementById('banner').style.height = '320px';
              });
            });
          </script>
        </body></html>`);
    } else {
      res.end(`<!doctype html>
        <html lang="en"><head><title>Stable</title>
        <style>body{margin:0;background:#fff;color:#111;font-family:sans-serif} main{padding:24px}</style>
        </head><body>
          <main><h1>Stable Hero Heading</h1><p>Zero layout shift page.</p></main>
        </body></html>`);
    }
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');

  try {
    const inspector = new PlaywrightInspector();
    const vp = [{ name: 'laptop-1280', width: 1280, height: 800, isMobile: false, hasTouch: false, deviceScaleFactor: 1 }];

    const stableReport = await inspector.auditVisualA11y({
      baseUrl: `http://127.0.0.1:${address.port}`,
      routes: ['/'],
      colorSchemes: ['light'],
      viewports: vp,
      testReducedMotion: false,
      evidenceDirectory: dir,
      timeoutMs: 10_000,
      captureScreenshots: 'failures-only'
    });
    assert.equal(stableReport.overallStatus, 'pass');
    assert.equal(stableReport.results[0]?.clsScore, 0);
    assert.ok((stableReport.maxLcpMs ?? 0) >= 0 && stableReport.maxLcpMs !== null, 'LCP must be measured on HTTP navigation');

    const shiftyReport = await inspector.auditVisualA11y({
      baseUrl: `http://127.0.0.1:${address.port}`,
      routes: ['/shifty'],
      colorSchemes: ['light'],
      viewports: vp,
      testReducedMotion: false,
      evidenceDirectory: dir,
      timeoutMs: 10_000,
      captureScreenshots: 'failures-only'
    });
    assert.equal(shiftyReport.overallStatus, 'fail');
    assert.ok((shiftyReport.maxClsScore ?? 0) > 0.1, `Expected CLS > 0.1, got ${shiftyReport.maxClsScore}`);
    assert.ok(shiftyReport.results[0]?.issues.some(i => i.includes('CLS')));
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});

test('PlaywrightInspector catches missing focus ring, keyboard trap, and hydration warnings while passing accessible focus rings', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'craftrig-kb-hyd-'));
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    if (req.url === '/no-ring') {
      res.end(`<!doctype html>
        <html lang="en"><head><title>No Ring</title>
        <style>
          body{background:#fff;color:#111;font-family:sans-serif;padding:24px}
          button{padding:12px 16px;background:#111;color:#fff;border:1px solid #111}
          button:focus, button:focus-visible{outline:none !important; box-shadow:none !important;}
        </style></head>
        <body><main><h1>Focus Ring Test</h1><button id="bad-btn" type="button">Action</button></main></body></html>`);
    } else if (req.url === '/trap') {
      res.end(`<!doctype html>
        <html lang="en"><head><title>Trap</title>
        <style>body{background:#fff;color:#111;font-family:sans-serif;padding:24px} button{padding:12px 16px;background:#111;color:#fff;}</style>
        </head><body><main><h1>Trap Test</h1>
          <button id="b1" type="button">First</button>
          <button id="b2" type="button">Second</button>
          <script>
            document.getElementById('b1').addEventListener('keydown', e => {
              if (e.key === 'Tab') { e.preventDefault(); document.getElementById('b1').focus(); }
            });
          </script>
        </main></body></html>`);
    } else if (req.url === '/hydration') {
      res.end(`<!doctype html>
        <html lang="en"><head><title>Hydration</title>
        <style>body{background:#fff;color:#111;font-family:sans-serif;padding:24px}</style></head>
        <body><main><h1>Hydration Test</h1></main>
        <script>console.warn('Hydration failed because the server rendered HTML did not match the client.');</script>
        </body></html>`);
    } else {
      res.end(`<!doctype html>
        <html lang="en"><head><title>Good Focus</title>
        <style>
          body{background:#fff;color:#111;font-family:sans-serif;padding:24px}
          button{padding:12px 16px;background:#111;color:#fff;border:1px solid #111}
          button:focus-visible{outline:none; box-shadow: 0 0 0 3px #2563eb;}
        </style></head>
        <body><main><h1>Good Focus</h1><button id="ok-btn" type="button">Save</button></main></body></html>`);
    }
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');

  try {
    const inspector = new PlaywrightInspector();
    const vp = [{ name: 'laptop-1280', width: 1280, height: 800, isMobile: false, hasTouch: false, deviceScaleFactor: 1 }];

    const good = await inspector.auditVisualA11y({
      baseUrl: `http://127.0.0.1:${address.port}`,
      routes: ['/'],
      colorSchemes: ['light'],
      viewports: vp,
      testReducedMotion: false,
      evidenceDirectory: dir,
      timeoutMs: 10_000,
      captureScreenshots: 'failures-only'
    });
    assert.equal(good.overallStatus, 'pass');
    assert.equal(good.totalKeyboardFocusIssues, 0);

    const noRing = await inspector.auditVisualA11y({
      baseUrl: `http://127.0.0.1:${address.port}`,
      routes: ['/no-ring'],
      colorSchemes: ['light'],
      viewports: vp,
      testReducedMotion: false,
      evidenceDirectory: dir,
      timeoutMs: 10_000,
      captureScreenshots: 'failures-only'
    });
    assert.equal(noRing.overallStatus, 'fail');
    assert.ok(noRing.results[0]?.keyboardFocusIssues?.some(i => i.kind === 'missing-focus-ring'));

    const trap = await inspector.auditVisualA11y({
      baseUrl: `http://127.0.0.1:${address.port}`,
      routes: ['/trap'],
      colorSchemes: ['light'],
      viewports: vp,
      testReducedMotion: false,
      evidenceDirectory: dir,
      timeoutMs: 10_000,
      captureScreenshots: 'failures-only'
    });
    assert.equal(trap.overallStatus, 'fail');
    assert.ok(trap.results[0]?.keyboardFocusIssues?.some(i => i.kind === 'keyboard-trap'));

    const hydration = await inspector.auditVisualA11y({
      baseUrl: `http://127.0.0.1:${address.port}`,
      routes: ['/hydration'],
      colorSchemes: ['light'],
      viewports: vp,
      testReducedMotion: false,
      evidenceDirectory: dir,
      timeoutMs: 10_000,
      captureScreenshots: 'failures-only'
    });
    assert.equal(hydration.overallStatus, 'fail');
    assert.equal(hydration.totalHydrationWarnings, 1);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});

test('computeBrowserRegressionDiff tracks fixedIssues, newRegressions, persistingIssues, and CWV deltas', () => {
  const baselineEv: EvidenceRecord = {
    id: 'ev-1',
    planId: 'plan-1',
    taskId: null,
    kind: 'browser-report',
    title: 'Baseline',
    description: 'run 1',
    path: 'report-1.json',
    uri: null,
    metadata: {
      auditType: 'visual-a11y',
      runId: 'run-1',
      maxLcpMs: 2800,
      maxClsScore: 0.18,
      results: [
        { route: '/', colorScheme: 'light', viewport: 'laptop-1280', issues: ['[light] contrast defect', '[light] CLS defect'] }
      ]
    },
    createdBy: 'qa',
    createdAt: '2026-01-01T00:00:00.000Z'
  };

  const diff = computeBrowserRegressionDiff(
    [baselineEv],
    'visual-a11y',
    ['/[light]@laptop-1280: [light] contrast defect', '/pricing[dark]@mobile-390: [dark] missing focus ring'],
    { maxLcpMs: 1400, maxClsScore: 0.02 }
  );
  assert.equal(diff.baselineRunId, 'run-1');
  assert.equal(diff.trend, 'regressed');
  assert.deepEqual(diff.fixedIssues, ['/[light]@laptop-1280: [light] CLS defect']);
  assert.deepEqual(diff.persistingIssues, ['/[light]@laptop-1280: [light] contrast defect']);
  assert.deepEqual(diff.newRegressions, ['/pricing[dark]@mobile-390: [dark] missing focus ring']);
  assert.deepEqual(diff.cwvDelta, { lcpDeltaMs: -1400, clsDelta: -0.16 });
});

test('Secret scanner flags leaked credentials and tracked .env files with redacted matches while ignoring placeholders and .env.example', () => {
  assert.equal(isSensitiveSecretFilePath('.env'), true);
  assert.equal(isSensitiveSecretFilePath('apps/web/.env.production'), true);
  assert.equal(isSensitiveSecretFilePath('certs/server.pem'), true);
  assert.equal(isSensitiveSecretFilePath('.env.example'), false);
  assert.equal(isSensitiveSecretFilePath('.env.template'), false);

  const fakeAws = 'AKIA' + '1234567890ABCDEF';
  const fakeGh = 'ghp_' + 'a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6q7r8';
  const findings = scanTextForSecrets(
    'src/config.ts',
    `const a = "${fakeAws}";\nconst b = "${fakeGh}";\nconst safe = "YOUR_API_KEY";\n`
  );
  assert.equal(findings.length, 2);
  assert.equal(findings[0]?.ruleId, 'aws-access-key');
  assert.ok(!findings[0]!.redactedMatch.includes(fakeAws), 'Raw secret must be redacted');
  assert.equal(findings[1]?.ruleId, 'github-pat');
  assert.ok(!findings[1]!.redactedMatch.includes(fakeGh), 'Raw secret must be redacted');
});

test('Quality Gate hard-blocks CWV/focus/hydration violations, secret leaks, and tampered evidence SHA-256', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'craftrig-hard-gate-'));
  const repo = new SqliteStateRepository(':memory:');
  try {
    const root = await realpath(dir);
    const evidenceFile = path.join(root, 'report.json');
    await writeFile(evidenceFile, '{"status":"pass"}', 'utf8');
    const sourceFile = path.join(root, 'config.ts');
    await writeFile(sourceFile, 'export const apiUrl = "http://localhost:3000";\n', 'utf8');

    const spyGit: GitChangesReaderPort = {
      async readWorkingTreeChanges() {
        return {
          isGitRepo: true,
          changedFiles: ['config.ts'],
          entries: [{ path: 'config.ts', indexStatus: ' ', workingTreeStatus: 'M', rawStatus: ' M', isUnmergedConflict: false }]
        };
      }
    };

    const guard = new WorkspaceGuard(root);
    const fingerprinter = new WorkspaceFileFingerprinter(guard);
    const taskService = new TaskService(repo, new TaskPlanner(), spyGit, fingerprinter);

    const created = await taskService.createPlan({
      title: 'Hard gate test',
      request: 'Build responsive frontend landing page'
    });

    // 1. Performance checkpoint blocks LCP > 2500ms or CLS > 0.1
    const slowEv = await taskService.recordEvidence({
      planId: created.plan.id,
      taskId: null,
      kind: 'browser-report',
      title: 'Slow report',
      description: 'High LCP',
      path: 'report.json',
      uri: null,
      metadata: { auditType: 'visual-a11y', overallStatus: 'pass', maxLcpMs: 3200, maxClsScore: 0.02 },
      createdBy: 'qa'
    });
    assert.ok(slowEv.artifactSha256, 'recordEvidence must store artifactSha256');
    await assert.rejects(
      () => taskService.updateCheckpoint(created.plan.id, 'performance', 'pass', [slowEv.id], null),
      /LCP.*exceeds/i
    );

    // 2. Accessibility checkpoint blocks keyboardFocusIssues > 0
    const badFocusEv = await taskService.recordEvidence({
      planId: created.plan.id,
      taskId: null,
      kind: 'browser-report',
      title: 'Bad focus report',
      description: 'Missing focus ring',
      path: 'report.json',
      uri: null,
      metadata: {
        auditType: 'visual-a11y',
        overallStatus: 'pass',
        totalContrastViolations: 0,
        totalAxeViolations: 0,
        totalKeyboardFocusIssues: 1,
        totalHydrationWarnings: 0
      },
      createdBy: 'qa'
    });
    await assert.rejects(
      () => taskService.updateCheckpoint(created.plan.id, 'accessibility', 'pass', [badFocusEv.id], null),
      /keyboardFocusIssues=1/i
    );

    // 3. Complete all tasks & mark all required checkpoints PASS with clean evidence
    const cleanEv = await taskService.recordEvidence({
      planId: created.plan.id,
      taskId: null,
      kind: 'browser-report',
      title: 'Clean visual & perf report',
      description: 'All green',
      path: 'report.json',
      uri: null,
      metadata: {
        auditType: 'visual-a11y',
        overallStatus: 'pass',
        testedColorSchemes: ['light', 'dark'],
        expectedColorSchemes: ['light', 'dark'],
        totalContrastViolations: 0,
        totalAxeViolations: 0,
        totalKeyboardFocusIssues: 0,
        totalHydrationWarnings: 0,
        maxLcpMs: 900,
        maxClsScore: 0.01
      },
      createdBy: 'qa'
    });

    await repo.transact(state => {
      for (const task of created.tasks) {
        state.tasks[task.id]!.status = 'completed';
      }
    });
    for (const cp of created.checkpoints) {
      if (cp.required) {
        await taskService.updateCheckpoint(created.plan.id, cp.id.split(':')[1]!, 'pass', [cleanEv.id], null);
      }
    }

    const passingGate = await taskService.evaluateGate(created.plan.id);
    assert.equal(passingGate.status, 'pass');

    // 4. Introducing a secret in changed config.ts must BLOCK evaluateGate
    const leakedKey = 'sk_live_' + '9876543210abcdefghijklmnop';
    await writeFile(sourceFile, `export const stripe = "${leakedKey}";\n`, 'utf8');
    const secretBlockedGate = await taskService.evaluateGate(created.plan.id);
    assert.equal(secretBlockedGate.status, 'blocked');
    assert.ok(secretBlockedGate.failed.some(m => m.includes('stripe-live-key')));
    assert.ok(!secretBlockedGate.failed.some(m => m.includes(leakedKey)), 'Leaked key must be redacted in gate error');

    // Restore clean config.ts, then tamper with evidence file to trigger SHA-256 tamper block
    await writeFile(sourceFile, 'export const apiUrl = "http://localhost:3000";\n', 'utf8');
    await new Promise(resolve => setTimeout(resolve, 25));
    await writeFile(evidenceFile, '{"status":"tampered-after-recording"}', 'utf8');
    const tamperedGate = await taskService.evaluateGate(created.plan.id);
    assert.equal(tamperedGate.status, 'blocked');
    assert.ok(tamperedGate.failed.some(m => /SHA-256 integrity/i.test(m)));
  } finally {
    repo.close();
    await rm(dir, { recursive: true, force: true });
  }
});
