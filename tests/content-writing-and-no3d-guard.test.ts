import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { auditContentCopy } from '../src/domain/content-copy-auditor.js';
import { parseMarkdownBlueprint } from '../src/application/blueprint-parser.js';
import { routeSkillsForBlueprint } from '../src/application/skill-router.js';
import { TaskPlanner } from '../src/application/task-planner.js';
import { TaskService } from '../src/application/task-service.js';
import { AutopilotService } from '../src/application/autopilot-service.js';
import { FileSkillRegistry } from '../src/infrastructure/skills/file-skill-registry.js';
import { PlaywrightInspector } from '../src/infrastructure/browser/playwright-inspector.js';
import { SqliteStateRepository } from '../src/infrastructure/persistence/sqlite-state-repository.js';

test('content-writing-id and content-writing-en skills follow agentskills.io progressive disclosure and concise line budgets', async () => {
  const skillsRoot = path.join(process.cwd(), '.agent', 'skills');
  const registry = new FileSkillRegistry(skillsRoot);
  const listed = await registry.list();
  const names = listed.map(s => s.name);

  assert.ok(names.includes('content-writing-id'), 'content-writing-id skill must be registered');
  assert.ok(names.includes('content-writing-en'), 'content-writing-en skill must be registered');

  const idSkill = await registry.readSkill('content-writing-id');
  const enSkill = await registry.readSkill('content-writing-en');
  assert.ok(idSkill && enSkill);

  const idMeta = listed.find(s => s.name === 'content-writing-id');
  const enMeta = listed.find(s => s.name === 'content-writing-en');
  assert.ok(idMeta && enMeta);
  assert.match(idMeta.description, /^Use when /);
  assert.match(enMeta.description, /^Use when /);
  assert.ok(idSkill.content.split(/\r?\n/).length < 200, 'content-writing-id SKILL.md must stay under 200 lines');
  assert.ok(enSkill.content.split(/\r?\n/).length < 200, 'content-writing-en SKILL.md must stay under 200 lines');

  assert.ok(existsSync(path.join(skillsRoot, 'content-writing-id', 'references', 'eyd-v-and-microcopy-bank.md')));
  assert.ok(existsSync(path.join(skillsRoot, 'content-writing-en', 'references', 'ux-microcopy-and-anti-slop-bank.md')));
});

test('auditContentCopy hard-flags 3D/WebGL/placeholder copy, avoids false positives on valid text, and warns on AI clichés & generic CTAs', () => {
  const dirty = auditContentCopy([
    { selector: 'h1.hero', tag: 'h1', text: 'Pengalaman 3D Imersif untuk Produk Anda' },
    { selector: 'p.sub', tag: 'p', text: 'Jelajahi dunia tiga dimensi dan three-dimensional showcase bertenaga WebGL.' },
    { selector: 'span.badge', tag: 'span', text: 'Powered by Three.js 3-D Engine' },
    { selector: 'p.draft', tag: 'p', text: 'Lorem ipsum dolor sit amet TBD' },
    { selector: 'p.cliche-id', tag: 'p', text: 'Di era digital yang serba cepat, kami membawa pengalaman belanja Anda ke tingkat selanjutnya.' },
    { selector: 'p.cliche-en', tag: 'p', text: 'Delve into our platform and supercharge your workflow.' },
    { selector: 'a.cta', tag: 'a', text: 'Klik di sini' },
    { selector: 'button.submit', tag: 'button', text: 'Click here' }
  ]);

  assert.ok(dirty.errorCount >= 4, `Expected >= 4 blocking errors, got ${dirty.errorCount}`);
  assert.ok(dirty.forbidden3DCount >= 3, `Expected >= 3 forbidden 3D hits, got ${dirty.forbidden3DCount}`);
  assert.ok(dirty.placeholderCount >= 1);
  assert.ok(dirty.clicheCount >= 2);
  assert.ok(dirty.issues.some(i => i.category === 'generic-cta' && i.severity === 'warning'));
  assert.ok(dirty.issues.filter(i => i.category === 'ai-cliche-copy').every(i => i.severity === 'warning'));

  const clean = auditContentCopy([
    { selector: 'h1', tag: 'h1', text: 'Pantau pesanan dan stok dalam satu layar' },
    { selector: 'p', tag: 'p', text: 'Gratis ongkir 3 hari kerja untuk transaksi minimal Rp149.000. Ukuran jarak 30px rapi.' },
    { selector: 'p.en', tag: 'p', text: 'Free 3 days delivery on orders over $49. Inspect fabric weaves up close.' },
    { selector: 'button.save', tag: 'button', text: 'Simpan perubahan' },
    { selector: 'a.docs', tag: 'a', text: 'Read the shipping policy' }
  ]);

  assert.equal(clean.errorCount, 0, `Clean copy must have 0 errors, got: ${JSON.stringify(clean.issues)}`);
  assert.equal(clean.warningCount, 0, `Clean copy must have 0 warnings, got: ${JSON.stringify(clean.issues)}`);
});

test('PlaywrightInspector.auditVisualA11y blocks visible "3D" UI copy while passing clean copy and ignoring <code>/<pre> blocks', async () => {
  const bad3dHtml = `<!doctype html>
  <html lang="id">
    <head>
      <meta charset="utf-8" />
      <title>Katalog Produk</title>
      <style>
        body { margin: 0; font-family: sans-serif; background: #ffffff; color: #0f172a; padding: 32px; }
        button { padding: 12px 20px; background: #0f172a; color: #ffffff; border: none; font-size: 16px; }
        button:focus-visible { outline: 3px solid #2563eb; outline-offset: 2px; }
      </style>
    </head>
    <body>
      <main>
        <h1>Pengalaman 3D Interaktif Terbaik</h1>
        <p>Jelajahi showroom tiga dimensi untuk melihat koleksi terbaru kami.</p>
        <button type="button">Lihat koleksi</button>
      </main>
    </body>
  </html>`;

  const cleanHtml = `<!doctype html>
  <html lang="id">
    <head>
      <meta charset="utf-8" />
      <title>Katalog Produk Atelier</title>
      <style>
        body { margin: 0; font-family: sans-serif; background: #ffffff; color: #0f172a; padding: 32px; }
        button { padding: 12px 20px; background: #0f172a; color: #ffffff; border: none; font-size: 16px; }
        button:focus-visible { outline: 3px solid #2563eb; outline-offset: 2px; }
      </style>
    </head>
    <body>
      <main>
        <h1>Detail Bahan dari Setiap Sudut</h1>
        <p>Periksa jahitan katun 320 gsm dengan pengiriman 3 hari kerja. Harga mulai Rp149.000.</p>
        <pre><code>const technicalNote = "3D WebGL Three.js shader code example";</code></pre>
        <button type="button">Lihat detail koleksi</button>
      </main>
    </body>
  </html>`;

  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(req.url === '/clean' ? cleanHtml : bad3dHtml);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const baseUrl = `http://127.0.0.1:${address.port}`;

  const tempDir = await mkdtemp(path.join(tmpdir(), 'craftrig-no3d-dom-'));
  try {
    const evidenceDirectory = await realpath(tempDir);
    const inspector = new PlaywrightInspector();
    const viewport = [{ name: 'desktop', width: 1280, height: 800, isMobile: false, hasTouch: false, deviceScaleFactor: 1 }];

    const badReport = await inspector.auditVisualA11y({
      baseUrl,
      routes: ['/bad'],
      colorSchemes: ['light'],
      viewports: viewport,
      testReducedMotion: false,
      evidenceDirectory,
      timeoutMs: 15000
    });
    assert.equal(badReport.overallStatus, 'fail', 'Visible "3D" / "tiga dimensi" UI copy MUST fail auditVisualA11y');
    assert.ok((badReport.totalContentCopyErrors ?? 0) >= 2);
    assert.ok(badReport.results[0]!.contentCopyIssues?.some(i => i.category === 'forbidden-3d-copy'));

    const cleanReport = await inspector.auditVisualA11y({
      baseUrl,
      routes: ['/clean'],
      colorSchemes: ['light'],
      viewports: viewport,
      testReducedMotion: false,
      evidenceDirectory,
      timeoutMs: 15000
    });
    assert.equal(
      cleanReport.overallStatus,
      'pass',
      `Clean UI copy (with 3D inside <pre><code> only) must PASS; issues: ${cleanReport.results[0]!.issues.join('; ')}`
    );
    assert.equal(cleanReport.totalContentCopyErrors, 0);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('Quality gate rejects typography-color and accessibility PASS when visual-a11y evidence has totalContentCopyErrors > 0', async () => {
  const repo = new SqliteStateRepository(':memory:');
  const taskService = new TaskService(repo);
  try {
    const bp = parseMarkdownBlueprint({ title: 'Copy Gate App', markdown: '# Copy Gate App\n\n## Phase 1: UI\n- Hero on /' });
    const { plan } = await taskService.createPlanFromBlueprint(bp);

    const badEv = await taskService.recordEvidence({
      planId: plan.id,
      taskId: null,
      kind: 'browser-report',
      title: 'Visual audit with forbidden 3D copy',
      description: 'Found 3D copy in heading',
      path: null,
      uri: 'https://internal.test/bad-copy',
      metadata: {
        source: 'deterministic-tool',
        auditType: 'visual-a11y',
        overallStatus: 'pass',
        totalContrastViolations: 0,
        totalAxeViolations: 0,
        totalContentCopyErrors: 1,
        testedColorSchemes: ['light', 'dark'],
        expectedColorSchemes: ['light', 'dark']
      },
      createdBy: 'accessibility-qa-agent'
    });

    await assert.rejects(
      () => taskService.updateCheckpoint(plan.id, 'typography-color', 'pass', [badEv.id], null),
      /contentCopyErrors=1/i
    );
    await assert.rejects(
      () => taskService.updateCheckpoint(plan.id, 'accessibility', 'pass', [badEv.id], null),
      /contentCopyErrors=1/i
    );
  } finally {
    repo.close();
  }
});

test('Language-aware skill router loads only matching language skill (ID vs EN vs Bilingual) while keeping <= 2 skills per task and forbid3DCopy in packet', async () => {
  const idBp = parseMarkdownBlueprint({
    markdown: '# Toko Kopi Nusantara\n\n## Phase 1: Katalog Produk\n- Halaman beranda dan katalog produk untuk pelanggan dengan keranjang belanja'
  });
  assert.equal(idBp.contentPolicy?.language, 'id');
  assert.equal(idBp.contentPolicy?.forbid3DCopy, true);
  const idRouted = routeSkillsForBlueprint(idBp);
  assert.ok(idRouted.activeSkills.includes('content-writing-id'));
  assert.ok(idRouted.skippedSkills.some(s => s.skill === 'content-writing-en'));

  const enBp = parseMarkdownBlueprint({
    markdown: '# Cloud Metrics Console\n\n## Phase 1: Overview\n- Dashboard overview and alerting routes on /dashboard'
  });
  assert.equal(enBp.contentPolicy?.language, 'en');
  assert.equal(enBp.contentPolicy?.forbid3DCopy, true);
  const enRouted = routeSkillsForBlueprint(enBp);
  assert.ok(enRouted.activeSkills.includes('content-writing-en'));
  assert.ok(enRouted.skippedSkills.some(s => s.skill === 'content-writing-id'));

  const biBp = parseMarkdownBlueprint({
    markdown: '# Bilingual Storefront\n\nSupports bilingual Indonesia + Inggris with language switcher.\n\n## Phase 1: Catalog\n- Product listing on /products'
  });
  assert.equal(biBp.contentPolicy?.language, 'bilingual');
  const biRouted = routeSkillsForBlueprint(biBp);
  assert.ok(biRouted.activeSkills.includes('content-writing-id'));
  assert.ok(biRouted.activeSkills.includes('content-writing-en'));

  const repo = new SqliteStateRepository(':memory:');
  const taskService = new TaskService(repo, new TaskPlanner());
  const autopilot = new AutopilotService(taskService, 4);
  try {
    const { plan, tasks } = await taskService.createPlanFromBlueprint(biBp);
    for (const t of tasks) {
      assert.ok(t.skillIds.length <= 2, `Task "${t.title}" exceeded 2-skill cap: ${t.skillIds.join(', ')}`);
    }
    const feTask = tasks.find(t => t.ownerRole === 'frontend-developer')!;
    const packet = await autopilot.buildCompactPacket(plan.id, feTask.id);
    assert.equal(packet.contentPolicy?.language, 'bilingual');
    assert.equal(packet.contentPolicy?.forbid3DCopy, true);
    assert.deepEqual(packet.contentPolicy?.recommendedSkillUris, [
      'craftrig://skills/content-writing-id',
      'craftrig://skills/content-writing-en'
    ]);
    assert.ok(packet.groundingRules.some(r => /NEVER contain "3D"/i.test(r)));
  } finally {
    repo.close();
  }
});

test('General UI skills reference content-writing-id/en and avoid promoting 3D copy jargon', async () => {
  const skillsRoot = path.join(process.cwd(), '.agent', 'skills');
  for (const skill of ['design-direction', 'frontend-implementation', 'typography-engineering']) {
    const text = await readFile(path.join(skillsRoot, skill, 'SKILL.md'), 'utf8');
    assert.ok(text.includes('content-writing-id') && text.includes('content-writing-en'), `${skill} must cross-reference content-writing-id & content-writing-en`);
    assert.ok(!/telemetry\/3D canvases/i.test(text), `${skill} must not promote 3D canvas copy tropes`);
  }
});
