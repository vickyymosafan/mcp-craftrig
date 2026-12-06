import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { LocalDevServerManager } from '../src/infrastructure/runtime/local-dev-server.js';
import { waitForLocalUrl } from '../src/infrastructure/runtime/localhost-readiness.js';
import { createStateRepository } from '../src/infrastructure/persistence/state-repository-factory.js';
import {
  getActivePathMutexCount,
  writeFileAtomicIfChanged
} from '../src/infrastructure/persistence/atomic-file-writer.js';
import { SqliteStateRepository } from '../src/infrastructure/persistence/sqlite-state-repository.js';
import { WorkspaceRepoScanner } from '../src/infrastructure/discovery/repo-scanner.js';
import { FileSkillRegistry } from '../src/infrastructure/skills/file-skill-registry.js';
import { ModuleRegistry } from '../src/infrastructure/catalog/module-registry.js';
import { WorkspaceGuard } from '../src/infrastructure/security/workspace-guard.js';
import { ChecklistDocumentWriter } from '../src/infrastructure/persistence/checklist-document-writer.js';
import { FileBlueprintArtifactWriter } from '../src/infrastructure/persistence/blueprint-artifact-writer.js';
import { WorkspaceFileFingerprinter } from '../src/infrastructure/persistence/file-fingerprinter.js';
import { TaskPlanner } from '../src/application/task-planner.js';
import { TaskService } from '../src/application/task-service.js';
import { BlueprintArchitectService } from '../src/application/blueprint-architect.js';
import { buildPlanConventionalCommit } from '../src/application/commit-message-builder.js';
import { createMcpServer } from '../src/interfaces/mcp/server.js';
import type { BrowserInspectorPort, DevServerPort, GitChangesReaderPort } from '../src/domain/ports.js';

test('LocalDevServerManager reuses active process, awaits stop, and cleans up all maps on exit and stop', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'craftrig-devserver-'));
  const repo = new SqliteStateRepository(':memory:');
  const taskService = new TaskService(repo);
  const manager = new LocalDevServerManager(dir, taskService);

  try {
    await writeFile(
      path.join(dir, 'package.json'),
      JSON.stringify({
        name: 'fixture-dev',
        scripts: {
          dev: 'node -e "console.log(\'server-started\'); setTimeout(() => {}, 20000)"',
          preview: 'node -e "console.log(\'quick-exit-log\')"'
        }
      }),
      'utf8'
    );

    const started = await manager.ensure('npm', 'dev');
    assert.equal(started.reused, false);
    const reused = await manager.ensure('npm', 'dev');
    assert.equal(reused.reused, true);
    assert.equal(reused.id, started.id);

    const stopped = await manager.stop(started.id);
    assert.equal(stopped.status, 'stopped');
    assert.deepEqual(manager.getTrackedCounts(), { children: 0, childMeta: 0, logBuffers: 0 });

    // Self-exiting process must also clean up children, childMeta, and logBuffers without leaking
    const preview = await manager.start('npm', 'preview');
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      const counts = manager.getTrackedCounts();
      if (counts.children === 0 && counts.childMeta === 0 && counts.logBuffers === 0) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.deepEqual(manager.getTrackedCounts(), { children: 0, childMeta: 0, logBuffers: 0 });
    const record = await manager.status(preview.id);
    assert.ok(['stopped', 'exited'].includes(record.status));
  } finally {
    await manager.stopAll();
    repo.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('waitForLocalUrl succeeds on loopback HTTP server, times out cleanly, and blocks non-loopback hosts', async () => {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('ok');
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');

  try {
    const ready = await waitForLocalUrl(`http://127.0.0.1:${address.port}/`, 4000);
    assert.equal(ready.ready, true);
    assert.equal(ready.status, 200);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }

  const timedOut = await waitForLocalUrl(`http://127.0.0.1:${address.port}/`, 600);
  assert.equal(timedOut.ready, false);

  await assert.rejects(
    () => waitForLocalUrl('https://example.com/', 500),
    /localhost|loopback/i
  );
});

test('createStateRepository falls back to JSON in auto mode when node:sqlite probe fails and throws in sqlite mode', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'craftrig-factory-'));
  try {
    const autoFallback = createStateRepository({
      stateDirectory: dir,
      backend: 'auto',
      maxParallelTasks: 4,
      sqliteIdleCloseMs: 5000,
      isSqliteAvailable: () => false
    });
    assert.equal(autoFallback.selectedBackend, 'json');
    assert.ok(autoFallback.statePath.endsWith('state.json'));

    assert.throws(
      () =>
        createStateRepository({
          stateDirectory: dir,
          backend: 'sqlite',
          maxParallelTasks: 4,
          sqliteIdleCloseMs: 5000,
          isSqliteAvailable: () => false
        }),
      /node:sqlite could not be initialized/i
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('writeFileAtomicIfChanged releases per-path mutexes after writes settle (no unbounded Map growth)', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'craftrig-mutex-leak-'));
  try {
    await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        writeFileAtomicIfChanged(path.join(dir, `file-${i}.txt`), `payload-${i}`)
      )
    );
    assert.equal(getActivePathMutexCount(), 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('TaskPlanner omits nonexistent requirements-evidence skill, scopes threejs-shaders to 3D plans, and detects Indonesian domains', () => {
  const planner = new TaskPlanner();

  const non3d = planner.create({
    title: 'Toko katalog',
    request: 'Bangun halaman katalog toko dengan tema gelap dan stok database'
  });
  assert.ok(non3d.plan.domains.includes('frontend'));
  assert.ok(non3d.plan.domains.includes('design'));
  assert.ok(non3d.plan.domains.includes('data'));
  assert.ok(!non3d.plan.domains.includes('threejs'));

  const allSkills = non3d.tasks.flatMap(t => t.skillIds);
  assert.ok(!allSkills.includes('requirements-evidence'), 'must not reference nonexistent skill');
  assert.ok(!allSkills.includes('threejs-shaders'), 'non-3D plan must not attach threejs-shaders');

  const with3d = planner.create({
    title: '3D showroom',
    request: 'Interactive Three.js WebGL 3D showroom with PBR materials'
  });
  const perfTask = with3d.tasks.find(t => t.ownerRole === 'performance-qa-agent');
  assert.ok(perfTask?.skillIds.includes('threejs-shaders'));
});

test('WorkspaceRepoScanner detects nested pages/ routes and skips pages/api/', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'craftrig-scanner-'));
  try {
    await mkdir(path.join(dir, 'pages', 'blog'), { recursive: true });
    await mkdir(path.join(dir, 'pages', 'api'), { recursive: true });
    await writeFile(path.join(dir, 'pages', 'index.tsx'), 'export default function Home() {}', 'utf8');
    await writeFile(path.join(dir, 'pages', 'about.tsx'), 'export default function About() {}', 'utf8');
    await writeFile(path.join(dir, 'pages', 'blog', 'post.tsx'), 'export default function Post() {}', 'utf8');
    await writeFile(path.join(dir, 'pages', 'api', 'health.ts'), 'export default function handler() {}', 'utf8');

    const scanner = new WorkspaceRepoScanner(dir);
    const context = await scanner.scan();
    assert.ok(context.existingRoutes.includes('/'));
    assert.ok(context.existingRoutes.includes('/about'));
    assert.ok(context.existingRoutes.includes('/blog/post'));
    assert.ok(!context.existingRoutes.some(r => r.startsWith('/api')));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('FileSkillRegistry returns portable paths and reads skill content independent of process.cwd()', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'craftrig-skills-'));
  try {
    const skillsRoot = path.join(dir, '.agent', 'skills');
    await mkdir(path.join(skillsRoot, 'sample-skill'), { recursive: true });
    await writeFile(
      path.join(skillsRoot, 'sample-skill', 'SKILL.md'),
      '---\nname: sample-skill\ndescription: Sample test skill\n---\n# Guide\n',
      'utf8'
    );

    const registry = new FileSkillRegistry(skillsRoot, dir);
    const listed = await registry.list();
    assert.equal(listed.length, 1);
    assert.equal(listed[0]?.path, '.agent/skills/sample-skill/SKILL.md');

    const content = await registry.readSkill('sample-skill');
    assert.ok(content);
    assert.match(content.content, /# Guide/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('BlueprintArchitectService respects negative motion answers ("tanpa animasi", "no motion")', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'craftrig-bp-motion-'));
  const repo = new SqliteStateRepository(':memory:');
  try {
    const root = await realpath(dir);
    const guard = new WorkspaceGuard(root);
    const scanner = new WorkspaceRepoScanner(root);
    const writer = new FileBlueprintArtifactWriter(guard, root);
    const architect = new BlueprintArchitectService(repo, scanner, writer);

    const started = await architect.startInterview({
      initialIdea: 'Build clean corporate website',
      mode: 'quick'
    });
    const answered = await architect.answerQuestions({
      sessionId: started.sessionId,
      answers: {
        'goal.audience': 'Klien B2B',
        'scope.features': 'Company profile pages',
        'pages.routes': '/, /about, /contact',
        'data_backend.architecture': 'Frontend saja / statis',
        'design.theme': 'Light mode saja',
        'threejs_motion.need': 'Tanpa 3D dan tanpa animasi / no motion',
        'autonomy.mode': 'Full-Auto'
      },
      finalizeNow: true
    });

    assert.equal(answered.status, 'completed');
    assert.ok(answered.blueprint);
    assert.ok(!answered.blueprint.domains.includes('motion'), 'negated motion must not enable motion domain');
    assert.ok(!answered.blueprint.domains.includes('threejs'), 'negated 3d must not enable threejs domain');
  } finally {
    repo.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('buildPlanConventionalCommit reuses preloadedWorkingTree without spawning git again', async () => {
  const repo = new SqliteStateRepository(':memory:');
  try {
    let gitCalls = 0;
    const spyGit: GitChangesReaderPort = {
      async readWorkingTreeChanges() {
        gitCalls += 1;
        return { isGitRepo: true, changedFiles: ['src/other.ts'], entries: [] };
      }
    };
    const taskService = new TaskService(repo, new TaskPlanner(), spyGit);
    const created = await taskService.createPlan({ title: 'Refactor auth', request: 'Refactor backend auth module' });
    const commit = await buildPlanConventionalCommit(created, [], spyGit, {
      preloadedWorkingTree: {
        isGitRepo: true,
        changedFiles: ['src/auth/login.ts'],
        entries: [{ path: 'src/auth/login.ts', indexStatus: 'M', workingTreeStatus: ' ', rawStatus: 'M ', isUnmergedConflict: false }]
      }
    });

    assert.equal(gitCalls, 0, 'preloadedWorkingTree must prevent redundant git status spawn');
    assert.equal(commit.noPush, true);
    assert.ok(commit.changedFiles.includes('src/auth/login.ts'));
  } finally {
    repo.close();
  }
});

test('craftrig_doctor tracks 39 unique tools without private SDK access and calls git status only once', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'craftrig-doctor-audit-'));
  const repo = new SqliteStateRepository(':memory:');
  try {
    const root = await realpath(dir);
    await writeFile(path.join(root, 'index.ts'), 'export const ok = true;\n', 'utf8');

    let gitCalls = 0;
    const spyGit: GitChangesReaderPort = {
      async readWorkingTreeChanges() {
        gitCalls += 1;
        return {
          isGitRepo: true,
          changedFiles: ['index.ts'],
          entries: [{ path: 'index.ts', indexStatus: ' ', workingTreeStatus: 'M', rawStatus: ' M', isUnmergedConflict: false }]
        };
      }
    };

    const guard = new WorkspaceGuard(root);
    const fingerprinter = new WorkspaceFileFingerprinter(guard);
    const taskService = new TaskService(repo, new TaskPlanner(), spyGit, fingerprinter);
    const checklistWriter = new ChecklistDocumentWriter(taskService, guard);
    const stubInspector = {} as BrowserInspectorPort;
    const stubDevServer = {} as DevServerPort;

    const server = createMcpServer({
      workspaceRoot: root,
      harnessRoot: process.cwd(),
      guard,
      taskService,
      inspector: stubInspector,
      devServer: stubDevServer,
      skillRegistry: new FileSkillRegistry(path.join(process.cwd(), '.agent', 'skills'), process.cwd()),
      moduleRegistry: new ModuleRegistry(path.join(process.cwd(), 'catalogs', 'modules.json')),
      checklistWriter,
      maxParallelTasks: 4,
      browserTimeoutMs: 5000,
      gitChangesReader: spyGit,
      fileFingerprinter: fingerprinter
    });

    const registeredTools = (server as unknown as { _registeredTools: Record<string, { handler: (args: Record<string, unknown>) => Promise<{ isError?: boolean; content: Array<{ type: string; text: string }> }> }> })._registeredTools;
    const toolNames = Object.keys(registeredTools);
    assert.equal(toolNames.length, 39);
    assert.ok(!toolNames.includes('craftrig_ensure_dev_server'), 'duplicate tool must be removed');
    assert.ok(toolNames.includes('localhost_ensure_dev_server'));

    const doctorRes = await registeredTools['craftrig_doctor']!.handler({});
    assert.ok(!doctorRes.isError);
    const payload = JSON.parse(doctorRes.content[0]!.text);
    assert.equal(payload.tools.totalRegistered, 39);
    assert.deepEqual(payload.tools.invalidToolNames, []);
    assert.equal(gitCalls, 1, 'craftrig_doctor must invoke git status only once');
  } finally {
    repo.close();
    await rm(dir, { recursive: true, force: true });
  }
});
