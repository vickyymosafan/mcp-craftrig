import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseMarkdownBlueprint } from '../src/application/blueprint-parser.js';
import { BlueprintArchitectService } from '../src/application/blueprint-architect.js';
import { TaskPlanner } from '../src/application/task-planner.js';
import { TaskService } from '../src/application/task-service.js';
import { AutopilotService } from '../src/application/autopilot-service.js';
import { SqliteStateRepository } from '../src/infrastructure/persistence/sqlite-state-repository.js';
import { WorkspaceGuard } from '../src/infrastructure/security/workspace-guard.js';
import { WorkspaceFileFingerprinter } from '../src/infrastructure/persistence/file-fingerprinter.js';
import { WorkspaceRepoScanner } from '../src/infrastructure/discovery/repo-scanner.js';
import { FileBlueprintArtifactWriter } from '../src/infrastructure/persistence/blueprint-artifact-writer.js';
import { ChecklistDocumentWriter } from '../src/infrastructure/persistence/checklist-document-writer.js';
import { FileSkillRegistry } from '../src/infrastructure/skills/file-skill-registry.js';
import { ModuleRegistry } from '../src/infrastructure/catalog/module-registry.js';
import { createMcpServer } from '../src/interfaces/mcp/server.js';
import type { BrowserInspectorPort, DevServerPort } from '../src/domain/ports.js';

const noopInspector: BrowserInspectorPort = {
  discoverRoutes: async () => ({ baseUrl: 'http://127.0.0.1:3000/', routes: ['/'], discoveredAt: new Date().toISOString() }),
  inspectResponsive: async () => { throw new Error('Not used'); },
  runInteractionScenario: async () => { throw new Error('Not used'); },
  auditVisualA11y: async () => { throw new Error('Not used'); }
};

const noopDevServer: DevServerPort = {
  start: async () => ({ id: 'd1', pid: 1, status: 'running' }),
  ensure: async () => ({ id: 'd1', pid: 1, status: 'running', reused: true }),
  status: async () => ({ id: 'd1', status: 'running' }),
  stop: async () => ({ id: 'd1', status: 'stopped' }),
  stopAll: async () => undefined
};

test('Barrier-aware upstream handoffs traverse phase-verify barriers and attach disk-verified exports & Phase 0 sharedContracts ledger', async () => {
  const tempDir = await mkdtemp(path.join(tmpdir(), 'craftrig-teamwork-barrier-'));
  try {
    const canonicalRoot = await realpath(tempDir);
    await mkdir(path.join(canonicalRoot, 'src', 'domain'), { recursive: true });
    await mkdir(path.join(canonicalRoot, 'src', 'styles'), { recursive: true });
    await mkdir(path.join(canonicalRoot, 'src', 'features'), { recursive: true });

    await writeFile(
      path.join(canonicalRoot, 'src', 'domain', 'types.ts'),
      [
        'export interface Product { id: string; price: number; }',
        'export type CurrencyCode = "IDR" | "USD";',
        'export function formatPrice(amount: number): string { return String(amount); }'
      ].join('\n'),
      'utf8'
    );
    await writeFile(
      path.join(canonicalRoot, 'src', 'styles', 'tokens.css'),
      ':root {\n  --surface-card: #ffffff;\n  --text-primary: #0f172a;\n}\n',
      'utf8'
    );
    await writeFile(
      path.join(canonicalRoot, 'src', 'features', 'catalog.tsx'),
      'export function CatalogGrid() { return null; }\n',
      'utf8'
    );

    const guard = new WorkspaceGuard(canonicalRoot);
    const fingerprinter = new WorkspaceFileFingerprinter(guard);
    const repo = new SqliteStateRepository(':memory:');
    const taskService = new TaskService(repo, new TaskPlanner(), undefined, fingerprinter);
    const autopilot = new AutopilotService(taskService, 4);

    try {
      const bp = parseMarkdownBlueprint({
        title: 'Storefront',
        markdown: [
          '# Storefront',
          '',
          '## Phase 1: Catalog',
          '- Product listing on /products',
          '',
          '## Phase 2: Checkout',
          'Depends on: Phase 1',
          '- Cart and /checkout'
        ].join('\n')
      });
      const { plan } = await taskService.createPlanFromBlueprint(bp);

      // Complete Phase 0 (arch + design) with real disk files
      const wave0 = await autopilot.next(plan.id);
      assert.equal(wave0.state, 'dispatch');
      assert.equal(wave0.dispatchWave.length, 2);

      for (const item of wave0.dispatchWave) {
        const isArch = item.ownerRole === 'architecture-lead';
        const file = isArch ? 'src/domain/types.ts' : 'src/styles/tokens.css';
        await taskService.claimTask(item.taskId, `agent-${item.ownerRole}`, [file]);
        const ev = await taskService.recordEvidence({
          planId: plan.id,
          taskId: item.taskId,
          kind: 'build-log',
          title: 'Phase 0 built',
          description: 'Compiled',
          path: file,
          uri: null,
          metadata: {},
          createdBy: `agent-${item.ownerRole}`
        });
        await taskService.completeTask(item.taskId, 'completed', [ev.id], null, {
          summary: isArch ? 'Created Product domain contract' : 'Created semantic CSS tokens',
          changedFiles: [file],
          contracts: [isArch ? 'Product interface & formatPrice()' : 'Semantic tokens --surface-card / --text-primary'],
          decisions: [isArch ? 'Pure domain models' : 'CSS custom properties in :root'],
          testsRun: ['npm run typecheck']
        });
      }

      // Complete Phase 0 deterministic verify barrier WITH NO handoff contracts
      const verify0 = await autopilot.next(plan.id);
      assert.equal(verify0.state, 'verify');
      for (const check of verify0.deterministicChecks) {
        await taskService.claimTask(check.taskId, 'det-runner', ['evidence/verify']);
        const ev = await taskService.recordEvidence({
          planId: plan.id,
          taskId: check.taskId,
          kind: 'test-report',
          title: 'Phase 0 verified',
          description: 'OK',
          path: null,
          uri: 'https://internal.test/p0-ok',
          metadata: { source: 'deterministic-tool' },
          createdBy: 'det-runner'
        });
        await taskService.completeTask(check.taskId, 'completed', [ev.id]);
      }

      // Phase 1 dispatch: MUST receive Phase 0 upstream handoffs & disk-verified exports THROUGH phase-0-verify!
      const wave1 = await autopilot.next(plan.id);
      assert.equal(wave1.state, 'dispatch');
      const p1Task = wave1.dispatchWave[0]!;
      const p1Packet = await autopilot.buildCompactPacket(plan.id, p1Task.taskId);
      assert.ok(p1Packet.estimatedTokens <= 2500);
      assert.ok(p1Packet.groundingRules.length >= 3);
      assert.ok(
        p1Packet.upstreamHandoffs.some(h => h.contracts.some(c => c.includes('Product interface'))),
        'Phase 1 must receive Phase 0 architecture contracts through phase-0-verify barrier'
      );
      const archHandoff = p1Packet.upstreamHandoffs.find(h => h.verifiedExports?.['src/domain/types.ts']);
      assert.ok(archHandoff, 'Phase 1 upstream handoff must include disk-verified exports for types.ts');
      assert.ok(archHandoff.verifiedExports!['src/domain/types.ts']!.includes('interface Product'));
      assert.ok(archHandoff.verifiedExports!['src/domain/types.ts']!.includes('fn formatPrice'));

      const designHandoff = p1Packet.upstreamHandoffs.find(h => h.verifiedExports?.['src/styles/tokens.css']);
      assert.ok(designHandoff?.verifiedExports!['src/styles/tokens.css']!.includes('--surface-card'));

      // Complete Phase 1 & Phase 1 verify -> verify Phase 2 still receives Phase 0 sharedContracts ledger!
      await taskService.claimTask(p1Task.taskId, 'agent-fe-1', ['src/features/catalog.tsx']);
      const ev1 = await taskService.recordEvidence({
        planId: plan.id,
        taskId: p1Task.taskId,
        kind: 'build-log',
        title: 'Catalog done',
        description: 'OK',
        path: 'src/features/catalog.tsx',
        uri: null,
        metadata: {},
        createdBy: 'agent-fe-1'
      });
      await taskService.completeTask(p1Task.taskId, 'completed', [ev1.id], null, {
        summary: 'Implemented CatalogGrid',
        changedFiles: ['src/features/catalog.tsx'],
        contracts: ['CatalogGrid component'],
        decisions: ['Server component grid'],
        testsRun: ['npm run build']
      });

      const verify1 = await autopilot.next(plan.id);
      assert.equal(verify1.state, 'verify');
      for (const check of verify1.deterministicChecks) {
        await taskService.claimTask(check.taskId, 'det-runner', ['evidence/verify']);
        const ev = await taskService.recordEvidence({
          planId: plan.id,
          taskId: check.taskId,
          kind: 'test-report',
          title: 'Phase 1 verified',
          description: 'OK',
          path: null,
          uri: 'https://internal.test/p1-ok',
          metadata: { source: 'deterministic-tool' },
          createdBy: 'det-runner'
        });
        await taskService.completeTask(check.taskId, 'completed', [ev.id]);
      }

      const wave2 = await autopilot.next(plan.id);
      assert.equal(wave2.state, 'dispatch');
      const p2Packet = await autopilot.buildCompactPacket(plan.id, wave2.dispatchWave[0]!.taskId);
      assert.ok(
        p2Packet.upstreamHandoffs.some(h => h.verifiedExports?.['src/features/catalog.tsx']?.includes('fn CatalogGrid')),
        'Phase 2 must receive Phase 1 CatalogGrid export through phase-1-verify barrier'
      );
      assert.ok(p2Packet.sharedContracts, 'Phase 2 must retain Phase 0 sharedContracts ledger');
      assert.ok(p2Packet.sharedContracts.contracts.some(c => c.includes('Product interface')));
      assert.ok(p2Packet.sharedContracts.verifiedExports['src/styles/tokens.css']?.includes('--surface-card'));
    } finally {
      repo.close();
    }
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('Zero-token handoff grounder rejects phantom files, 0-byte files, and peer lock scope-escape while extracting verifiedExports', async () => {
  const tempDir = await mkdtemp(path.join(tmpdir(), 'craftrig-teamwork-grounder-'));
  try {
    const canonicalRoot = await realpath(tempDir);
    await mkdir(path.join(canonicalRoot, 'src'), { recursive: true });
    await writeFile(path.join(canonicalRoot, 'src', 'real.ts'), 'export class CartEngine {}\nexport const MAX_ITEMS = 20;\n', 'utf8');
    await writeFile(path.join(canonicalRoot, 'src', 'peer.ts'), 'export const PEER = true;\n', 'utf8');
    await writeFile(path.join(canonicalRoot, 'src', 'empty.ts'), '', 'utf8');

    const guard = new WorkspaceGuard(canonicalRoot);
    const fingerprinter = new WorkspaceFileFingerprinter(guard);
    const repo = new SqliteStateRepository(':memory:');
    const taskService = new TaskService(repo, new TaskPlanner(), undefined, fingerprinter);

    try {
      const bp = parseMarkdownBlueprint({ title: 'Grounder App', markdown: '# Grounder App\n\n## Phase 1: Core\n- Build /' });
      const { plan } = await taskService.createPlanFromBlueprint(bp);
      const ready = await taskService.getReadyTasks(plan.id);
      assert.equal(ready.length, 2);

      const [taskA, taskB] = ready as [typeof ready[0], typeof ready[1]];
      await taskService.claimTask(taskA.id, 'agent-a', ['src/real.ts']);
      await taskService.claimTask(taskB.id, 'agent-b', ['src/peer.ts']);

      const evA = await taskService.recordEvidence({
        planId: plan.id,
        taskId: taskA.id,
        kind: 'build-log',
        title: 'Build log',
        description: 'OK',
        path: 'src/real.ts',
        uri: null,
        metadata: {},
        createdBy: 'agent-a'
      });

      // 1. Phantom file rejected
      await assert.rejects(
        () => taskService.completeTask(taskA.id, 'completed', [evA.id], null, {
          summary: 'Claimed ghost file',
          changedFiles: ['src/ghost-file.ts'],
          contracts: [],
          decisions: [],
          testsRun: []
        }),
        /Handoff grounding failed.*non-existent/i
      );

      // 2. Empty 0-byte file rejected
      await assert.rejects(
        () => taskService.completeTask(taskA.id, 'completed', [evA.id], null, {
          summary: 'Claimed empty file',
          changedFiles: ['src/empty.ts'],
          contracts: [],
          decisions: [],
          testsRun: []
        }),
        /Handoff grounding failed.*empty \(0-byte\)/i
      );

      // 3. Scope-escape against active lock held by taskB rejected
      await assert.rejects(
        () => taskService.completeTask(taskA.id, 'completed', [evA.id], null, {
          summary: 'Touched peer locked file',
          changedFiles: ['src/peer.ts'],
          contracts: [],
          decisions: [],
          testsRun: []
        }),
        /Scope-escape detected.*src\/peer\.ts/i
      );

      // 4. Real verified file passes and extracts exported symbols
      const completedA = await taskService.completeTask(taskA.id, 'completed', [evA.id], null, {
        summary: 'Implemented CartEngine',
        changedFiles: ['src/real.ts'],
        contracts: ['CartEngine'],
        decisions: [],
        testsRun: ['tsc']
      });
      assert.equal(completedA.status, 'completed');
      assert.ok(completedA.handoff?.groundedAt);
      assert.deepEqual(completedA.handoff?.verifiedExports?.['src/real.ts'], ['class CartEngine', 'const MAX_ITEMS']);
    } finally {
      repo.close();
    }
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('Targeted repair packets carry grounded failureContext, implementation targetFiles (not evidence/*), and anti-thrashing priorRepairAttempts', async () => {
  const repo = new SqliteStateRepository(':memory:');
  const taskService = new TaskService(repo);
  const autopilot = new AutopilotService(taskService, 4);

  try {
    const bp = parseMarkdownBlueprint({ title: 'Repair Context App', markdown: '# Repair Context App\n\n## Phase 1: Hero\n- Hero on /' });
    const { plan } = await taskService.createPlanFromBlueprint(bp);

    // Complete Phase 0 tasks with real implementation paths
    const wave0 = await autopilot.next(plan.id);
    for (const item of wave0.dispatchWave) {
      const implFile = item.ownerRole === 'architecture-lead' ? 'src/domain/layout.ts' : 'src/styles/hero.css';
      await taskService.claimTask(item.taskId, `dev-${item.ownerRole}`, [implFile]);
      const ev = await taskService.recordEvidence({
        planId: plan.id,
        taskId: item.taskId,
        kind: 'build-log',
        title: 'ok',
        description: 'ok',
        path: null,
        uri: 'https://internal.test/ok',
        metadata: {},
        createdBy: `dev-${item.ownerRole}`
      });
      await taskService.completeTask(item.taskId, 'completed', [ev.id], null, {
        summary: `Wrote ${implFile}`,
        changedFiles: [implFile],
        contracts: [`Contract in ${implFile}`],
        decisions: [],
        testsRun: []
      });
    }

    // Fail Phase 0 verify with rich browser-report defect metadata
    const verify1 = await autopilot.next(plan.id);
    assert.equal(verify1.state, 'verify');
    const verifyTask = verify1.deterministicChecks[0]!;
    await taskService.claimTask(verifyTask.taskId, 'det-qa', ['evidence/verify']);
    const failEv = await taskService.recordEvidence({
      planId: plan.id,
      taskId: verifyTask.taskId,
      kind: 'browser-report',
      title: 'Visual-a11y failure on /',
      description: '2 contrast violations and LCP 3100ms',
      path: null,
      uri: 'https://internal.test/fail-1',
      metadata: {
        source: 'deterministic-tool',
        auditType: 'visual-a11y',
        overallStatus: 'fail',
        failedRoutes: ['/'],
        totalContrastViolations: 2,
        maxLcpMs: 3100
      },
      createdBy: 'det-qa'
    });
    await taskService.completeTask(verifyTask.taskId, 'failed', [failEv.id], 'Contrast violation on hero badge & LCP 3100ms');

    // Attempt 1 repair
    const repairWave1 = await autopilot.next(plan.id);
    assert.equal(repairWave1.state, 'repair');
    const repairItem1 = repairWave1.dispatchWave[0]!;
    assert.ok(!repairItem1.ownedPaths.some(p => p.startsWith('evidence/')), 'Repair ownedPaths must target implementation files, not evidence/*');
    assert.ok(repairItem1.ownedPaths.includes('src/styles/hero.css'));

    const repairPacket1 = await autopilot.buildCompactPacket(plan.id, repairItem1.taskId);
    assert.ok(repairPacket1.failureContext, 'Repair packet must include failureContext');
    assert.equal(repairPacket1.failureContext.failedTaskId, verifyTask.taskId);
    assert.equal(repairPacket1.failureContext.failedEvidence.length, 1);
    assert.equal(repairPacket1.failureContext.failedEvidence[0]!.details.totalContrastViolations, 2);
    assert.equal(repairPacket1.failureContext.failedEvidence[0]!.details.maxLcpMs, 3100);
    assert.equal(repairPacket1.failureContext.priorRepairAttempts.length, 0);
    assert.equal(repairPacket1.failureContext.thrashingWarning, null);
    assert.ok(repairPacket1.upstreamHandoffs.length >= 1, 'Repair packet must also include upstream implementation handoffs');

    // Complete repair #1, then fail verify a 2nd time to verify anti-thrashing history!
    await taskService.claimTask(repairItem1.taskId, 'repair-agent-1', repairItem1.ownedPaths);
    const repEv1 = await taskService.recordEvidence({
      planId: plan.id,
      taskId: repairItem1.taskId,
      kind: 'build-log',
      title: 'Repair 1',
      description: 'Tweaked badge color',
      path: null,
      uri: 'https://internal.test/rep-1',
      metadata: {},
      createdBy: 'repair-agent-1'
    });
    await taskService.completeTask(repairItem1.taskId, 'completed', [repEv1.id], null, {
      summary: 'Darkened badge text to #333',
      changedFiles: ['src/styles/hero.css'],
      contracts: [],
      decisions: ['Changed badge foreground color'],
      testsRun: ['npm run build']
    });

    const verify2 = await autopilot.next(plan.id);
    assert.equal(verify2.state, 'verify');
    await taskService.claimTask(verifyTask.taskId, 'det-qa', ['evidence/verify']);
    await taskService.completeTask(verifyTask.taskId, 'failed', [failEv.id], 'Still failing contrast on dark mode');

    const repairWave2 = await autopilot.next(plan.id);
    assert.equal(repairWave2.state, 'repair');
    const repairPacket2 = await autopilot.buildCompactPacket(plan.id, repairWave2.dispatchWave[0]!.taskId);
    assert.equal(repairPacket2.failureContext?.priorRepairAttempts.length, 1);
    assert.match(repairPacket2.failureContext?.priorRepairAttempts[0]!.summary ?? '', /Darkened badge text/);
    assert.match(repairPacket2.failureContext?.thrashingWarning ?? '', /do NOT repeat failed changes/i);
  } finally {
    repo.close();
  }
});

test('Blocked tasks (INSUFFICIENT_CONTEXT) escalate cleanly to needs_human with 0 repair iterations spent', async () => {
  const repo = new SqliteStateRepository(':memory:');
  const taskService = new TaskService(repo);
  const autopilot = new AutopilotService(taskService, 4);

  try {
    const bp = parseMarkdownBlueprint({ title: 'Blocked Escalation', markdown: '# Blocked Escalation\n\n## Phase 1: Billing\n- Stripe webhook' });
    const { plan } = await taskService.createPlanFromBlueprint(bp);

    const wave0 = await autopilot.next(plan.id);
    const task = wave0.dispatchWave[0]!;
    await taskService.claimTask(task.taskId, 'backend-dev-1', task.ownedPaths);
    await taskService.completeTask(
      task.taskId,
      'blocked',
      [],
      'INSUFFICIENT_CONTEXT: Missing Stripe webhook event list and idempotency policy',
      {
        summary: 'Paused to avoid guessing billing webhook behavior',
        changedFiles: [],
        contracts: [],
        decisions: [],
        testsRun: [],
        insufficientContext: ['Which Stripe webhook events must be handled?', 'Should duplicate webhook deliveries return 200 OK?']
      }
    );

    const nextStep = await autopilot.next(plan.id);
    assert.equal(nextStep.state, 'needs_human', 'Blocked task must NOT enter repair state');
    assert.equal(nextStep.dispatchWave.length, 0);
    assert.equal(nextStep.blockedTasks?.length, 1);
    assert.equal(nextStep.blockedTasks![0]!.insufficientContext.length, 2);
    assert.match(nextStep.humanPrompt ?? '', /0 repair iterations consumed/i);

    const updatedPlan = (await taskService.getPlan(plan.id)).plan;
    assert.equal(updatedPlan.repairIterations, 0, 'Repair budget must NOT be consumed for blocked/INSUFFICIENT_CONTEXT');
  } finally {
    repo.close();
  }
});

test('Independent verification guard blocks implementation author self-approval on manual-review while allowing deterministic tools and independent reviewers', async () => {
  const repo = new SqliteStateRepository(':memory:');
  const taskService = new TaskService(repo);

  try {
    const bp = parseMarkdownBlueprint({ title: 'Independence Test', markdown: '# Independence Test\n\n## Phase 1: UI\n- Landing on /' });
    const { plan } = await taskService.createPlanFromBlueprint(bp);
    const ready = await taskService.getReadyTasks(plan.id);
    const archTask = ready[0]!;

    await taskService.claimTask(archTask.id, 'frontend-dev-1', archTask.recommendedPaths);
    const implEv = await taskService.recordEvidence({
      planId: plan.id,
      taskId: archTask.id,
      kind: 'build-log',
      title: 'Build OK',
      description: 'Built cleanly',
      path: null,
      uri: 'https://internal.test/build',
      metadata: {},
      createdBy: 'frontend-dev-1'
    });
    await taskService.completeTask(archTask.id, 'completed', [implEv.id]);

    // 1. Self-approval with manual-review MUST be rejected
    const selfManualEv = await taskService.recordEvidence({
      planId: plan.id,
      taskId: null,
      kind: 'manual-review',
      title: 'Self review looks good',
      description: 'I checked my own code',
      path: null,
      uri: 'https://internal.test/self-review',
      metadata: {},
      createdBy: 'frontend-dev-1'
    });
    await assert.rejects(
      () => taskService.updateCheckpoint(plan.id, 'layout', 'pass', [selfManualEv.id], null),
      /Independent verification violation/i
    );

    // 2. Independent reviewer agent manual-review MUST pass
    const independentEv = await taskService.recordEvidence({
      planId: plan.id,
      taskId: null,
      kind: 'manual-review',
      title: 'Independent layout QA review',
      description: 'Verified by independent reviewer',
      path: null,
      uri: 'https://internal.test/indep-review',
      metadata: {},
      createdBy: 'visual-qa-agent-2'
    });
    const cpIndep = await taskService.updateCheckpoint(plan.id, 'layout', 'pass', [independentEv.id], null);
    assert.equal(cpIndep.status, 'pass');

    // 3. Deterministic tool evidence MUST pass even if triggered by same agent
    const deterministicEv = await taskService.recordEvidence({
      planId: plan.id,
      taskId: null,
      kind: 'browser-report',
      title: 'Responsive Playwright audit',
      description: '13/13 viewports passed',
      path: null,
      uri: 'https://internal.test/resp-pass',
      metadata: { source: 'deterministic-tool', auditType: 'responsive', overallStatus: 'pass' },
      createdBy: 'frontend-dev-1'
    });
    const cpDet = await taskService.updateCheckpoint(plan.id, 'responsive', 'pass', [deterministicEv.id], null);
    assert.equal(cpDet.status, 'pass');

    // 4. Documented singleAgentFallback manual-review MUST pass
    const fallbackEv = await taskService.recordEvidence({
      planId: plan.id,
      taskId: null,
      kind: 'manual-review',
      title: 'Single-agent fallback review',
      description: 'Host cannot spawn separate subagent',
      path: null,
      uri: 'https://internal.test/fallback',
      metadata: { singleAgentFallback: true },
      createdBy: 'frontend-dev-1'
    });
    const cpFallback = await taskService.updateCheckpoint(plan.id, 'security', 'pass', [fallbackEv.id], null);
    assert.equal(cpFallback.status, 'pass');
  } finally {
    repo.close();
  }
});

test('Token-diet autopilot_next shrinks wave payloads, emits native MCP v2 resource_link blocks and subagentBrief, and keeps tools/list free of outputSchema bloat', async () => {
  const tempDir = await mkdtemp(path.join(tmpdir(), 'craftrig-teamwork-mcp-'));
  try {
    const canonicalRoot = await realpath(tempDir);
    const guard = new WorkspaceGuard(canonicalRoot);
    const repo = new SqliteStateRepository(path.join(canonicalRoot, 'state.sqlite'), { idleCloseMs: 0 });
    const taskService = new TaskService(repo);
    const checklistWriter = new ChecklistDocumentWriter(taskService, guard);

    const server = createMcpServer({
      workspaceRoot: canonicalRoot,
      harnessRoot: process.cwd(),
      guard,
      taskService,
      inspector: noopInspector,
      devServer: noopDevServer,
      skillRegistry: new FileSkillRegistry(path.join(process.cwd(), '.agent', 'skills')),
      moduleRegistry: new ModuleRegistry(path.join(process.cwd(), 'catalogs', 'modules.json')),
      checklistWriter,
      maxParallelTasks: 4,
      browserTimeoutMs: 5000
    });

    try {
      const tools = (server as any)._registeredTools;

      // Confirm zero outputSchema bloat on tools/list
      for (const toolName of Object.keys(tools)) {
        assert.equal(tools[toolName].outputSchema, undefined, `Tool ${toolName} should omit outputSchema to avoid tools/list token bloat`);
      }

      const largeMarkdown = [
        '# Enterprise SaaS Suite',
        '## Phase 1: Auth & Tenants',
        '- Login /login',
        '- Organization switcher',
        '- RBAC roles & permissions',
        '- Audit log trail',
        '## Phase 2: Analytics & Reports',
        '- KPI dashboard /dashboard',
        '- Custom report builder /reports',
        '- CSV/PDF export pipeline',
        '- Scheduled email digests',
        '## Phase 3: Billing & Webhooks',
        '- Subscription plans /billing',
        '- Invoice history /invoices',
        '- Webhook delivery dashboard /webhooks'
      ].join('\n');

      const ingestRes = await tools['craftrig_ingest_blueprint'].handler({ markdown: largeMarkdown });
      const ingested = JSON.parse(ingestRes.content[0].text);
      const planId = ingested.plan.id as string;

      // Ingest result should emit native resource_link blocks for firstWave
      const ingestLinks = ingestRes.content.filter((block: { type: string }) => block.type === 'resource_link');
      assert.ok(ingestLinks.length >= 2, 'ingest_blueprint should emit MCP v2 resource_link blocks for wave packet & skill');

      // Compare default compact autopilot_next vs includeTraceability=true
      const compactRes = await tools['craftrig_autopilot_next'].handler({ planId, includeTraceability: false });
      const fullRes = await tools['craftrig_autopilot_next'].handler({ planId, includeTraceability: true });

      const compactText = compactRes.content[0].text as string;
      const fullText = fullRes.content[0].text as string;
      const compactJson = JSON.parse(compactText);
      const fullJson = JSON.parse(fullText);

      assert.equal(compactJson.traceability, undefined, 'Intermediate wave should omit full traceability array by default');
      assert.equal(compactJson.telemetry, undefined, 'Intermediate wave should omit full telemetry.skillsSkipped array by default');
      assert.ok(compactJson.traceabilitySummary.total >= 10);
      assert.ok(compactJson.telemetrySummary);
      assert.ok(Array.isArray(fullJson.traceability) && fullJson.traceability.length >= 10);
      assert.ok(
        compactText.length < fullText.length * 0.7,
        `Compact autopilot_next (${compactText.length}B) should save >=30% vs full (${fullText.length}B)`
      );

      // Verify pre-compiled subagentBrief & native resource_link on autopilot_next
      const firstWaveItem = compactJson.dispatchWave[0];
      assert.ok(firstWaveItem.subagentBrief.includes('INSUFFICIENT_CONTEXT'));
      assert.ok(firstWaveItem.subagentBrief.includes(firstWaveItem.packetUri));
      assert.ok(firstWaveItem.skillUri?.startsWith('craftrig://skills/'));
      const nextLinks = compactRes.content.filter((block: { type: string }) => block.type === 'resource_link');
      assert.ok(nextLinks.some((l: { uri: string }) => l.uri === firstWaveItem.packetUri));
      assert.ok(nextLinks.some((l: { uri: string }) => l.uri === firstWaveItem.skillUri));

      // Verify claim_ready_batch also emits native resource_link blocks
      const batchRes = await tools['craftrig_claim_ready_batch'].handler({
        planId,
        claims: compactJson.dispatchWave.map((item: { taskId: string; ownedPaths: string[] }, idx: number) => ({
          taskId: item.taskId,
          agentId: `worker-${idx}`,
          ownedPaths: item.ownedPaths
        }))
      });
      const batchLinks = batchRes.content.filter((block: { type: string }) => block.type === 'resource_link');
      assert.ok(batchLinks.some((l: { uri: string }) => l.uri === firstWaveItem.packetUri));
    } finally {
      repo.close();
    }
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('WorkspaceRepoScanner and TaskPlanner ground recommendedPaths to real Next.js App Router layout (app/, components/, styles/, app/api/)', async () => {
  const tempDir = await mkdtemp(path.join(tmpdir(), 'craftrig-teamwork-layout-'));
  try {
    const canonicalRoot = await realpath(tempDir);
    await mkdir(path.join(canonicalRoot, 'app', 'api', 'health'), { recursive: true });
    await mkdir(path.join(canonicalRoot, 'components'), { recursive: true });
    await mkdir(path.join(canonicalRoot, 'styles'), { recursive: true });
    await writeFile(
      path.join(canonicalRoot, 'package.json'),
      JSON.stringify({ dependencies: { next: '15.0.0', react: '19.0.0', tailwindcss: '4.0.0', prisma: '6.0.0' } }),
      'utf8'
    );
    await writeFile(path.join(canonicalRoot, 'app', 'page.tsx'), 'export default function Home() { return null; }\n', 'utf8');
    await writeFile(path.join(canonicalRoot, 'styles', 'globals.css'), ':root { --bg: #fff; }\n', 'utf8');

    const scanner = new WorkspaceRepoScanner(canonicalRoot);
    const scanned = await scanner.scan();
    assert.deepEqual(scanned.repoLayout, {
      srcRoot: '.',
      appOrPagesDir: 'app',
      componentsDir: 'components',
      stylesDir: 'styles',
      apiDir: 'app/api'
    });

    const guard = new WorkspaceGuard(canonicalRoot);
    const repo = new SqliteStateRepository(':memory:');
    const architect = new BlueprintArchitectService(repo, scanner, new FileBlueprintArtifactWriter(guard, canonicalRoot));
    try {
      const r1 = await architect.startInterview({ initialIdea: 'Build a fullstack SaaS dashboard with auth and billing' });
      const done = await architect.answerQuestions({
        sessionId: r1.sessionId,
        answers: {
          'goal.audience': 'SaaS teams',
          'scope.features': 'Dashboard, billing, auth',
          'pages.routes': '/, /dashboard, /billing',
          'data_backend.architecture': 'Fullstack dengan REST API + database + autentikasi',
          'design.theme': 'Light + Dark fleksibel mengikuti sistem',
          'design.direction': 'Precision SaaS',
          'threejs_motion.need': 'Tidak perlu 3D atau animasi khusus',
          'acceptance.dod': 'Semua lulus build dan QA',
          'autonomy.mode': 'Full-Auto'
        },
        finalizeNow: true
      });
      assert.ok(done.blueprint?.repoLayout);
      const { tasks } = new TaskPlanner().createFromBlueprint(done.blueprint!);
      const feTask = tasks.find(t => t.ownerRole === 'frontend-developer');
      const beTask = tasks.find(t => t.ownerRole === 'backend-developer');
      const designTask = tasks.find(t => t.ownerRole === 'design-lead');

      assert.ok(feTask?.recommendedPaths?.some(p => p.startsWith('app/')), `Frontend task should target app/, got: ${feTask?.recommendedPaths?.join(', ')}`);
      assert.ok(feTask?.recommendedPaths?.some(p => p.startsWith('components/')), `Frontend task should target components/, got: ${feTask?.recommendedPaths?.join(', ')}`);
      assert.ok(beTask?.recommendedPaths?.some(p => p.startsWith('app/api/')), `Backend task should target app/api/, got: ${beTask?.recommendedPaths?.join(', ')}`);
      assert.ok(designTask?.recommendedPaths?.includes('styles'), `Design task should target styles/, got: ${designTask?.recommendedPaths?.join(', ')}`);
    } finally {
      repo.close();
    }
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});
