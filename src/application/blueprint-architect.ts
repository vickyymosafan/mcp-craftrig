import { randomUUID } from 'node:crypto';
import type {
  AutonomyMode,
  BlueprintDimension,
  BlueprintLintIssue,
  BlueprintPhase,
  BlueprintPresetId,
  BlueprintRequirement,
  DetectedRepoContext,
  InterviewMode,
  InterviewQuestion,
  InterviewSession,
  ProjectBlueprint
} from '../domain/blueprint.js';
import type { WorkDomain } from '../domain/models.js';
import type { BlueprintArtifactWriterPort, RepoScannerPort, StateRepository } from '../domain/ports.js';
import { NotFoundError, ValidationError } from '../domain/errors.js';
import { detectDomainsFromText, inferContentPolicyFromText } from './blueprint-parser.js';
import {
  COMPLETENESS_THRESHOLD,
  hasYesSignal,
  MODE_RANK,
  PRESET_SIGNALS,
  QUESTION_BANK,
  type QuestionSpec
} from './blueprint-question-bank.js';

const now = () => new Date().toISOString();

function detectPreset(idea: string, explicit?: BlueprintPresetId): BlueprintPresetId | null {
  if (explicit) return explicit;
  return PRESET_SIGNALS.find(p => p.pattern.test(idea))?.id ?? null;
}

function asString(value: string | string[] | undefined): string {
  if (Array.isArray(value)) return value.join(', ');
  return typeof value === 'string' ? value : '';
}

function getApplicableQuestions(session: InterviewSession): QuestionSpec[] {
  const rank = MODE_RANK[session.mode];
  const answerText = (id: string) => asString(session.answers[id]);
  return QUESTION_BANK.filter(q => {
    if (MODE_RANK[q.minMode] > rank) return false;
    if (q.condition && !q.condition({ session, answerText })) return false;
    return true;
  });
}

function computeCompleteness(session: InterviewSession): {
  score: number;
  dimensionScores: Record<string, number>;
  unanswered: QuestionSpec[];
} {
  const applicable = getApplicableQuestions(session);
  const byDimension = new Map<BlueprintDimension, { totalWeight: number; answeredWeight: number }>();
  const unanswered: QuestionSpec[] = [];

  for (const q of applicable) {
    const weight = q.required ? 2 : 1;
    const entry = byDimension.get(q.dimension) ?? { totalWeight: 0, answeredWeight: 0 };
    entry.totalWeight += weight;
    const val = session.answers[q.id];
    const isAnswered = Array.isArray(val) ? val.length > 0 : typeof val === 'string' && val.trim().length > 0;
    if (isAnswered) {
      entry.answeredWeight += weight;
    } else {
      unanswered.push(q);
    }
    byDimension.set(q.dimension, entry);
  }

  let totalW = 0;
  let answeredW = 0;
  const dimensionScores: Record<string, number> = {};
  for (const [dim, stats] of byDimension.entries()) {
    totalW += stats.totalWeight;
    answeredW += stats.answeredWeight;
    dimensionScores[dim] = stats.totalWeight > 0 ? Math.round((stats.answeredWeight / stats.totalWeight) * 100) : 100;
  }

  const score = totalW > 0 ? Math.round((answeredW / totalW) * 100) : 100;
  return { score, dimensionScores, unanswered };
}

export function lintBlueprint(blueprint: ProjectBlueprint, answers: Record<string, string | string[]>): BlueprintLintIssue[] {
  const issues: BlueprintLintIssue[] = [];
  const archAnswer = asString(answers['data_backend.architecture']);
  const ecomAnswer = asString(answers['integrations.ecommerce']);
  const perfAnswer = asString(answers['performance.budget']);
  const corpus = `${blueprint.summary} ${Object.values(answers).map(v => asString(v)).join(' ')}`;

  // Contradiction 1: Static site + Auth/DB requested
  if (/statis|frontend saja|tanpa backend/i.test(archAnswer) && /\b(login|auth|database|prisma|postgres|mysql|rbac)\b/i.test(blueprint.summary)) {
    issues.push({
      severity: 'error',
      code: 'CONTRADICTION_STATIC_WITH_AUTH',
      dimension: 'data_backend',
      message: 'Kontradiksi terdeteksi: arsitektur dipilih "Frontend saja / statis", tetapi deskripsi proyek menyebut autentikasi atau database.',
      suggestedFix: 'Ubah `data_backend.architecture` ke Fullstack dengan API + Database + Auth, atau hapus kebutuhan login/DB ke Non-Goals.',
      followUpQuestion: QUESTION_BANK.find(q => q.id === 'data_backend.architecture')!
    });
  }

  // Contradiction 2: Light-only/Dark-only + theme toggle mentioned
  if ((blueprint.themePolicy.mode === 'light' || blueprint.themePolicy.mode === 'dark') && /toggle tema|theme switcher|switch theme/i.test(corpus)) {
    issues.push({
      severity: 'warning',
      code: 'CONTRADICTION_SINGLE_THEME_TOGGLE',
      dimension: 'design',
      message: `Mode tema disetel ke "${blueprint.themePolicy.mode}", tetapi deskripsi menyebut toggle tema.`,
      suggestedFix: 'Gunakan `both-system` agar toggle Light/Dark berfungsi penuh dan diaudit di kedua tema.'
    });
  }

  // Payment without security policy
  if (/stripe|midtrans|payment gateway nyata/i.test(ecomAnswer) && !asString(answers['integrations.external'])) {
    issues.push({
      severity: 'warning',
      code: 'PAYMENT_SECURITY_POLICY_IMPLICIT',
      dimension: 'integrations',
      message: 'Integrasi payment gateway nyata dipilih tanpa kebijakan keamanan eksplisit; default keamanan ketat (Zod, .env secrets, verifikasi signature webhook) diterapkan otomatis.',
      suggestedFix: 'Konfirmasi kebijakan secret & webhook verification pada `integrations.external`.'
    });
  }

  // Unmeasurable performance criteria
  if (/\b(cepat|fast|ngebut|kencang|smooth)\b/i.test(corpus) && !/lcp|cls|fps|\d+\s*(ms|s)/i.test(perfAnswer)) {
    issues.push({
      severity: 'warning',
      code: 'UNMEASURABLE_PERFORMANCE_CRITERIA',
      dimension: 'performance',
      message: 'Kriteria performa masih kualitatif ("cepat/smooth"). Target terukur default diterapkan: LCP <= 2.5s, CLS <= 0.1, zero console errors.',
      suggestedFix: 'Tetapkan budget angka eksplisit pada `performance.budget`.'
    });
  }

  // Features without acceptance criteria
  const missingAc = blueprint.requirements.filter(r => r.acceptanceCriteria.length === 0);
  if (missingAc.length > 0) {
    issues.push({
      severity: 'error',
      code: 'REQUIREMENTS_MISSING_ACCEPTANCE',
      dimension: 'acceptance',
      message: `${missingAc.length} requirement belum memiliki acceptance criteria yang bisa diverifikasi.`
    });
  }

  return issues;
}

function buildElicitationSchema(questions: InterviewQuestion[]): Record<string, unknown> {
  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  for (const q of questions) {
    properties[q.id] = {
      type: 'string',
      title: q.question,
      description: `${q.why} Default: ${q.recommendedDefault}`,
      ...(q.options && q.options.length > 0 && !q.multiSelect ? { enum: q.options } : {})
    };
    if (q.required) required.push(q.id);
  }
  return { type: 'object', properties, required };
}

function buildLlmRelayPrompt(session: InterviewSession, questions: InterviewQuestion[]): string {
  const lines = [
    `Blueprint Architect Interview — Ronde ${session.currentRound} (Mode: ${session.mode}, Completeness: ${session.completenessScore}%).`,
    'Tanyakan daftar pertanyaan berikut ke user (gunakan tool pertanyaan interaktif host seperti ask_question jika tersedia, atau chat ringkas).',
    'User boleh memilih opsi rekomendasi, memberi jawaban custom, atau melewati (otomatis memakai recommendedDefault sebagai asumsi tercatat).'
  ];
  for (const q of questions) {
    lines.push(`- [${q.id}] ${q.question} (Default: ${q.recommendedDefault})`);
  }
  lines.push(`Setelah user menjawab, panggil craftrig_answer_blueprint_questions dengan sessionId="${session.id}".`);
  return lines.join('\n');
}

export function renderBlueprintMarkdown(blueprint: ProjectBlueprint): string {
  const lines: string[] = [
    `# ${blueprint.title}`,
    '',
    `> Generated by Craftrig Blueprint Architect (${blueprint.source}, mode: ${blueprint.mode}, autonomy: ${blueprint.autonomyMode})`,
    '',
    '## Summary',
    blueprint.summary,
    '',
    '## Tech Stack & Theme Policy',
    `- Framework: ${blueprint.stack.framework ?? 'TBD / Auto-detect'}`,
    `- Styling: ${blueprint.stack.styling ?? 'Modern CSS / Tailwind'}`,
    `- Database: ${blueprint.stack.database ?? 'None (frontend/static)'}`,
    `- Auth: ${blueprint.stack.auth ?? 'None'}`,
    `- Three.js / 3D: ${blueprint.stack.threejs ? 'Enabled' : 'Disabled (skill skipped)'}`,
    `- Custom Motion: ${blueprint.stack.motion ? 'Enabled' : 'Disabled (skill skipped)'}`,
    `- Theme Mode: ${blueprint.themePolicy.mode}${blueprint.themePolicy.direction ? ` (${blueprint.themePolicy.direction})` : ''}`,
    `- Content Policy: language=${blueprint.contentPolicy?.language ?? 'id'}, forbid3DCopy=${blueprint.contentPolicy?.forbid3DCopy !== false ? 'true (no "3D" words/sentences in UI content)' : 'false'}`,
    `- Routes: ${blueprint.routes.join(', ')}`,
    ''
  ];

  for (const phase of blueprint.phases) {
    lines.push(`## ${phase.name}`);
    lines.push(`**Goal:** ${phase.goal}`);
    if (phase.dependsOnPhases.length > 0) {
      lines.push(`Depends on: ${phase.dependsOnPhases.join(', ')}`);
    }
    lines.push(`**Routes:** ${phase.routes.join(', ')}`);
    lines.push('### Features & Requirements');
    for (const reqId of phase.requirementIds) {
      const req = blueprint.requirements.find(r => r.id === reqId);
      if (req) {
        lines.push(`- [ ] **${req.id}** (${req.priority.toUpperCase()}): ${req.title}`);
        for (const ac of req.acceptanceCriteria) {
          lines.push(`  - AC: ${ac}`);
        }
      }
    }
    lines.push('');
  }

  if (blueprint.nonGoals.length > 0) {
    lines.push('## Non-Goals');
    for (const ng of blueprint.nonGoals) lines.push(`- ${ng}`);
    lines.push('');
  }

  if (blueprint.assumptions.length > 0) {
    lines.push('## Assumptions');
    for (const a of blueprint.assumptions) lines.push(`- ${a}`);
    lines.push('');
  }

  return lines.join('\n');
}

export interface StartInterviewInput {
  initialIdea: string;
  title?: string;
  mode?: InterviewMode;
  preset?: BlueprintPresetId;
}

export interface InterviewRoundResponse {
  status: 'in_progress' | 'needs_lint_resolution' | 'completed';
  sessionId: string;
  mode: InterviewMode;
  round: number;
  completenessScore: number;
  threshold: number;
  dimensionScores: Record<string, number>;
  detectedRepo: DetectedRepoContext;
  assumptions: Record<string, string>;
  questions: InterviewQuestion[];
  elicitationSchema: Record<string, unknown> | null;
  llmRelayPrompt: string | null;
  lintIssues: BlueprintLintIssue[];
  blueprint: ProjectBlueprint | null;
  nextAction: string;
}

export class BlueprintArchitectService {
  constructor(
    private readonly repository: StateRepository,
    private readonly repoScanner: RepoScannerPort,
    private readonly artifactWriter?: BlueprintArtifactWriterPort
  ) {}

  async startInterview(input: StartInterviewInput): Promise<InterviewRoundResponse> {
    const idea = input.initialIdea.trim();
    if (idea.length < 5) {
      throw new ValidationError('initialIdea must be at least 5 characters.');
    }

    const mode: InterviewMode = input.mode ?? 'deep';
    const preset = detectPreset(idea, input.preset);
    const detectedRepo = await this.repoScanner.scan();
    const timestamp = now();
    const prefilledAnswers: Record<string, string | string[]> = {};
    const assumptions: Record<string, string> = { ...detectedRepo.assumptions };

    // Pre-fill answers that are unambiguously detected from the repo or idea
    if (detectedRepo.hasThreeJs) {
      prefilledAnswers['threejs_motion.need'] = 'Ya, butuh 3D WebGL / Three.js interaktif (terdeteksi dari package.json)';
    }
    if (detectedRepo.hasDatabase && detectedRepo.hasAuth) {
      prefilledAnswers['data_backend.architecture'] = 'Fullstack lengkap dengan API + Database + Autentikasi (terdeteksi dari package.json)';
    } else if (detectedRepo.hasDatabase) {
      prefilledAnswers['data_backend.architecture'] = 'Fullstack dengan REST/Route API + Database (terdeteksi dari package.json)';
    }

    const session: InterviewSession = {
      id: randomUUID(),
      title: input.title?.trim() || idea.slice(0, 80),
      initialIdea: idea,
      mode,
      preset,
      status: 'in_progress',
      currentRound: 1,
      detectedRepo,
      answers: prefilledAnswers,
      skippedAsDefault: [],
      assumptions,
      completenessScore: 0,
      dimensionScores: {},
      blueprintId: null,
      createdAt: timestamp,
      updatedAt: timestamp
    };

    const { score, dimensionScores, unanswered } = computeCompleteness(session);
    session.completenessScore = score;
    session.dimensionScores = dimensionScores;

    await this.repository.transact(state => {
      state.interviews = state.interviews ?? {};
      state.interviews[session.id] = session;
    });

    const roundQuestions = unanswered.slice(0, 4).map(({ minMode: _m, condition: _c, ...q }) => q);
    return {
      status: 'in_progress',
      sessionId: session.id,
      mode: session.mode,
      round: session.currentRound,
      completenessScore: session.completenessScore,
      threshold: COMPLETENESS_THRESHOLD[session.mode],
      dimensionScores: session.dimensionScores,
      detectedRepo,
      assumptions: session.assumptions,
      questions: roundQuestions,
      elicitationSchema: roundQuestions.length > 0 ? buildElicitationSchema(roundQuestions) : null,
      llmRelayPrompt: roundQuestions.length > 0 ? buildLlmRelayPrompt(session, roundQuestions) : null,
      lintIssues: [],
      blueprint: null,
      nextAction: 'Present questions[] to the user (via host ask_question / form elicitation / chat) and submit answers via craftrig_answer_blueprint_questions.'
    };
  }

  async answerQuestions(input: {
    sessionId: string;
    answers: Record<string, string | string[]>;
    skipWithDefaults?: string[];
    finalizeNow?: boolean;
  }): Promise<InterviewRoundResponse> {
    const state = await this.repository.read();
    const existing = state.interviews?.[input.sessionId];
    if (!existing) throw new NotFoundError('InterviewSession', input.sessionId);

    const session: InterviewSession = structuredClone(existing);
    for (const [qId, val] of Object.entries(input.answers)) {
      if (Array.isArray(val) ? val.length > 0 : val.trim().length > 0) {
        session.answers[qId] = val;
      }
    }

    for (const skippedId of input.skipWithDefaults ?? []) {
      const spec = QUESTION_BANK.find(q => q.id === skippedId);
      if (spec && !session.answers[skippedId]) {
        session.answers[skippedId] = spec.recommendedDefault;
        if (!session.skippedAsDefault.includes(skippedId)) {
          session.skippedAsDefault.push(skippedId);
        }
        session.assumptions[skippedId] = `Default diterapkan (dilewati user): ${spec.recommendedDefault}`;
      }
    }

    if (input.finalizeNow) {
      for (const spec of getApplicableQuestions(session)) {
        if (!session.answers[spec.id]) {
          session.answers[spec.id] = spec.recommendedDefault;
          if (!session.skippedAsDefault.includes(spec.id)) {
            session.skippedAsDefault.push(spec.id);
          }
          session.assumptions[spec.id] = `Default otomatis (finalizeNow): ${spec.recommendedDefault}`;
        }
      }
    }

    session.currentRound += 1;
    session.updatedAt = now();
    const { score, dimensionScores, unanswered } = computeCompleteness(session);
    session.completenessScore = score;
    session.dimensionScores = dimensionScores;

    const threshold = COMPLETENESS_THRESHOLD[session.mode];
    const readyToCompile = input.finalizeNow || (score >= threshold && unanswered.filter(q => q.required).length === 0) || unanswered.length === 0;

    if (!readyToCompile) {
      await this.repository.transact(s => {
        s.interviews = s.interviews ?? {};
        s.interviews[session.id] = session;
      });
      const roundQuestions = unanswered.slice(0, 4).map(({ minMode: _m, condition: _c, ...q }) => q);
      return {
        status: 'in_progress',
        sessionId: session.id,
        mode: session.mode,
        round: session.currentRound,
        completenessScore: session.completenessScore,
        threshold,
        dimensionScores: session.dimensionScores,
        detectedRepo: session.detectedRepo,
        assumptions: session.assumptions,
        questions: roundQuestions,
        elicitationSchema: buildElicitationSchema(roundQuestions),
        llmRelayPrompt: buildLlmRelayPrompt(session, roundQuestions),
        lintIssues: [],
        blueprint: null,
        nextAction: `Ask round ${session.currentRound} questions (${roundQuestions.length} item(s)) and call craftrig_answer_blueprint_questions again.`
      };
    }

    // Fill any optional unanswered questions with defaults before compiling
    for (const q of unanswered) {
      session.answers[q.id] = q.recommendedDefault;
      session.assumptions[q.id] = `Default rekomendasi: ${q.recommendedDefault}`;
    }

    const blueprint = this.compileBlueprint(session);
    const lintIssues = lintBlueprint(blueprint, session.answers);
    blueprint.lintIssues = lintIssues;

    const blockingErrors = lintIssues.filter(issue => issue.severity === 'error');
    if (blockingErrors.length > 0 && !input.finalizeNow) {
      session.status = 'needs_lint_resolution';
      await this.repository.transact(s => {
        s.interviews = s.interviews ?? {};
        s.interviews[session.id] = session;
      });
      const followUps = blockingErrors
        .map(err => err.followUpQuestion)
        .filter((q): q is InterviewQuestion => Boolean(q));
      return {
        status: 'needs_lint_resolution',
        sessionId: session.id,
        mode: session.mode,
        round: session.currentRound,
        completenessScore: session.completenessScore,
        threshold,
        dimensionScores: session.dimensionScores,
        detectedRepo: session.detectedRepo,
        assumptions: session.assumptions,
        questions: followUps,
        elicitationSchema: followUps.length > 0 ? buildElicitationSchema(followUps) : null,
        llmRelayPrompt: followUps.length > 0 ? buildLlmRelayPrompt(session, followUps) : null,
        lintIssues,
        blueprint: null,
        nextAction: 'Resolve blocking blueprint lint contradiction(s) with the user via craftrig_answer_blueprint_questions.'
      };
    }

    if (this.artifactWriter) {
      const markdown = renderBlueprintMarkdown(blueprint);
      const written = await this.artifactWriter.write(blueprint, markdown);
      blueprint.markdownPath = written.markdownPath;
      blueprint.jsonPath = written.jsonPath;
    }

    session.status = 'completed';
    session.completenessScore = 100;
    session.blueprintId = blueprint.id;

    await this.repository.transact(s => {
      s.interviews = s.interviews ?? {};
      s.blueprints = s.blueprints ?? {};
      s.interviews[session.id] = session;
      s.blueprints[blueprint.id] = blueprint;
    });

    return {
      status: 'completed',
      sessionId: session.id,
      mode: session.mode,
      round: session.currentRound,
      completenessScore: 100,
      threshold,
      dimensionScores: session.dimensionScores,
      detectedRepo: session.detectedRepo,
      assumptions: session.assumptions,
      questions: [],
      elicitationSchema: null,
      llmRelayPrompt: null,
      lintIssues,
      blueprint,
      nextAction: `Blueprint "${blueprint.title}" (${blueprint.id}) is ready with ${blueprint.phases.length} phases and ${blueprint.requirements.length} requirements. Ask user for quick approval, then call craftrig_ingest_blueprint with blueprintId="${blueprint.id}" and run craftrig_autopilot_next until done.`
    };
  }

  private compileBlueprint(session: InterviewSession): ProjectBlueprint {
    const ans = (id: string) => asString(session.answers[id]);
    const archAns = ans('data_backend.architecture');
    const threeAns = ans('threejs_motion.need');
    const themeAns = ans('design.theme');
    const autonomyAns = ans('autonomy.mode');
    const presetMeta = PRESET_SIGNALS.find(p => p.id === session.preset);

    const hasBackend = hasYesSignal(archAns);
    const hasAuth = hasBackend && /auth|login|rbac|role/i.test(`${archAns} ${ans('data_backend.entities')}`);
    const declinedThreeJs = /tidak perlu 3d|tanpa 3d|no 3d|skip 3d/i.test(threeAns);
    const hasThreeJs = !declinedThreeJs && (/3d|three|webgl|showroom/i.test(threeAns) || session.detectedRepo.hasThreeJs);
    const declinedMotion = /tidak perlu (3d; cukup micro|motion|animasi)|tanpa (motion|animasi)|no (motion|animation)|skip (motion|animasi|animation)/i.test(threeAns);
    const hasMotion = !declinedMotion && /motion|animasi|animation|framer|gsap/i.test(threeAns);

    const domains = new Set<WorkDomain>(['frontend', 'design', 'responsive']);
    if (hasBackend) { domains.add('backend'); domains.add('data'); }
    if (hasAuth || /payment|stripe|midtrans/i.test(ans('integrations.ecommerce'))) domains.add('security');
    if (hasThreeJs) domains.add('threejs');
    if (hasMotion) domains.add('motion');
    for (const d of detectDomainsFromText(session.initialIdea)) {
      if (d === 'threejs' && !hasThreeJs) continue;
      if (d === 'motion' && !hasMotion) continue;
      if ((d === 'backend' || d === 'data') && !hasBackend) continue;
      domains.add(d);
    }

    const themeMode: ProjectBlueprint['themePolicy']['mode'] =
      /light\s*\+\s*dark|fleksibel|system/i.test(themeAns) ? 'both-system'
      : /dark mode saja|dark saja/i.test(themeAns) ? 'dark'
      : /light mode saja|light saja/i.test(themeAns) ? 'light'
      : 'both-system';

    const autonomyMode: AutonomyMode = /phase-gate|berhenti/i.test(autonomyAns) ? 'phase-gate' : 'full-auto';

    const routes = [
      ...new Set([
        ...(session.detectedRepo.existingRoutes.length > 0 ? session.detectedRepo.existingRoutes : []),
        ...(presetMeta?.defaultRoutes ?? ['/'])
      ])
    ];

    const requirements: BlueprintRequirement[] = [];
    const phases: BlueprintPhase[] = [];
    let reqSeq = 1;
    const nextReqId = () => `REQ-${String(reqSeq++).padStart(3, '0')}`;

    // Phase 0: Foundation & Design Contract
    const phase0Id = 'phase-0-foundation';
    const r0 = nextReqId();
    const p0Domains: WorkDomain[] = ['frontend', 'design', ...(hasBackend ? ['backend', 'data'] as WorkDomain[] : [])];
    requirements.push({
      id: r0,
      phaseId: phase0Id,
      title: `Project architecture, design tokens (${themeMode}), and base layout shell`,
      priority: 'must',
      acceptanceCriteria: [
        'Project builds and passes typecheck with zero errors.',
        `Semantic design tokens support theme mode: ${themeMode}.`
      ],
      domains: p0Domains
    });
    phases.push({
      id: phase0Id,
      order: 0,
      name: 'Phase 0 — Foundation & Design Contract',
      goal: 'Establish clean architecture boundaries, semantic design tokens, typography, and layout shell.',
      dependsOnPhases: [],
      features: ['Architecture & shared contracts', `Design system (${ans('design.direction') || 'Editorial Minimal'})`],
      routes: ['/'],
      domains: p0Domains,
      requirementIds: [r0],
      acceptanceCriteria: ['Build & typecheck pass cleanly with design tokens verified.']
    });

    let phaseOrder = 1;
    const parallelFeaturePhaseIds: string[] = [];

    // Backend / Auth / Data Phase (if needed)
    if (hasBackend || hasAuth) {
      const backendPhaseId = `phase-${phaseOrder}-backend-data`;
      const rApi = nextReqId();
      const bDomains: WorkDomain[] = ['backend', 'data', ...(hasAuth ? ['security'] as WorkDomain[] : [])];
      requirements.push({
        id: rApi,
        phaseId: backendPhaseId,
        title: `Data schema, validated API endpoints${hasAuth ? ', and authentication/RBAC' : ''}`,
        priority: 'must',
        acceptanceCriteria: [
          'All API boundaries validate input with explicit schemas and safe error handling.',
          hasAuth ? 'Protected routes enforce authentication and least-privilege permissions.' : 'CRUD endpoints pass integration checks.'
        ],
        domains: bDomains
      });
      phases.push({
        id: backendPhaseId,
        order: phaseOrder++,
        name: `Phase ${phaseOrder - 1} — Backend API, Data Model${hasAuth ? ' & Auth' : ''}`,
        goal: ans('data_backend.entities') || 'Implement validated backend services and data persistence.',
        dependsOnPhases: [phase0Id],
        features: ['Domain models & database schema', 'Validated API endpoints', ...(hasAuth ? ['Authentication & access control'] : [])],
        routes: hasAuth ? ['/login', '/register'] : ['/'],
        domains: bDomains,
        requirementIds: [rApi],
        acceptanceCriteria: ['Backend tests & contract validation pass without secrets in repo.']
      });
      parallelFeaturePhaseIds.push(backendPhaseId);
    }

    // Core UI / Feature Phases from preset or user scope
    const coreFeatures = presetMeta?.defaultFeatures ?? ['Core Experience & Primary Views', 'Secondary Workflows & Edge States'];
    const corePhaseId = `phase-${phaseOrder}-core-ui`;
    const coreReqIds: string[] = [];
    for (const feat of coreFeatures.slice(0, 3)) {
      const reqId = nextReqId();
      coreReqIds.push(reqId);
      requirements.push({
        id: reqId,
        phaseId: corePhaseId,
        title: feat,
        priority: 'must',
        acceptanceCriteria: [
          `${feat} renders cleanly across mobile & desktop viewports with zero horizontal overflow.`,
          `Passes WCAG contrast check (${ans('accessibility.standard') || 'WCAG 2.2 AA'}) in all enabled themes.`
        ],
        domains: ['frontend', 'design', 'responsive']
      });
    }
    phases.push({
      id: corePhaseId,
      order: phaseOrder++,
      name: `Phase ${phaseOrder - 1} — Core Pages & Primary Features`,
      goal: `Deliver ${coreFeatures.slice(0, 3).join(', ')} with responsive layout and edge states.`,
      dependsOnPhases: [phase0Id],
      features: coreFeatures.slice(0, 3),
      routes: routes.slice(0, 4),
      domains: ['frontend', 'design', 'responsive', ...(hasMotion ? ['motion'] as WorkDomain[] : [])],
      requirementIds: coreReqIds,
      acceptanceCriteria: [
        ans('pages.edge_states') || 'Loading, empty, and error states handled cleanly.',
        ans('performance.budget') || 'LCP <= 2.5s, CLS <= 0.1, zero console errors.'
      ]
    });
    parallelFeaturePhaseIds.push(corePhaseId);

    // 3D Showroom Phase (ONLY if 3D requested!)
    if (hasThreeJs) {
      const threePhaseId = `phase-${phaseOrder}-3d-experience`;
      const r3d = nextReqId();
      requirements.push({
        id: r3d,
        phaseId: threePhaseId,
        title: 'Interactive Three.js / WebGL 3D experience with PBR materials and lifecycle cleanup',
        priority: 'must',
        acceptanceCriteria: [
          ans('threejs_motion.detail') || 'Sculpted multi-part PBR meshes with RoomEnvironment IBL and smooth curves.',
          'Zero blank WebGL canvases, zero shader warnings, and proper geometry/material disposal on unmount.'
        ],
        domains: ['threejs', 'frontend']
      });
      phases.push({
        id: threePhaseId,
        order: phaseOrder++,
        name: `Phase ${phaseOrder - 1} — Interactive 3D / WebGL Experience`,
        goal: 'Build sculpted Three.js scenes with PBR shading, responsive framing, and GPU fallback.',
        dependsOnPhases: [phase0Id],
        features: ['Sculpted 3D Geometry & PBR Materials', 'Interactive Camera/Controls & GPU Fallback'],
        routes: routes.filter(r => /3d|showroom|atelier/i.test(r)).length > 0
          ? routes.filter(r => /3d|showroom|atelier/i.test(r))
          : ['/showroom'],
        domains: ['threejs', 'frontend'],
        requirementIds: [r3d],
        acceptanceCriteria: ['WebGL audit passes with rendered non-blank canvas and <= 4 WebGL contexts.']
      });
      parallelFeaturePhaseIds.push(threePhaseId);
    }

    // Transactional / Integration / Final Workflow Phase (depends on prior feature phases)
    const remainingFeatures = coreFeatures.slice(3);
    if (remainingFeatures.length > 0 || ans('integrations.ecommerce')) {
      const flowPhaseId = `phase-${phaseOrder}-workflows-integration`;
      const rFlow = nextReqId();
      const flowDomains: WorkDomain[] = ['frontend', ...(hasBackend ? ['backend', 'security'] as WorkDomain[] : [])];
      const flowTitle = remainingFeatures.length > 0
        ? remainingFeatures.join(' & ')
        : 'Checkout, Integrations & End-to-End Flow';
      requirements.push({
        id: rFlow,
        phaseId: flowPhaseId,
        title: flowTitle,
        priority: 'must',
        acceptanceCriteria: [
          ans('integrations.ecommerce') || 'End-to-end user journey completes without errors.',
          'Interactive Playwright scenario verifies key user flows.'
        ],
        domains: flowDomains
      });
      phases.push({
        id: flowPhaseId,
        order: phaseOrder++,
        name: `Phase ${phaseOrder - 1} — End-to-End Workflows & Integrations`,
        goal: `Connect upstream phases into complete user flows: ${flowTitle}.`,
        dependsOnPhases: [...parallelFeaturePhaseIds],
        features: remainingFeatures.length > 0 ? remainingFeatures : [flowTitle],
        routes: routes.filter(r => /cart|checkout|order|settings|contact/i.test(r)).length > 0
          ? routes.filter(r => /cart|checkout|order|settings|contact/i.test(r))
          : routes.slice(-2),
        domains: flowDomains,
        requirementIds: [rFlow],
        acceptanceCriteria: [ans('acceptance.dod') || 'All end-to-end journeys verified with evidence.']
      });
    }

    const langAns = ans('content.language');
    const contentPolicy = langAns
      ? inferContentPolicyFromText(langAns)
      : inferContentPolicyFromText(`${session.initialIdea} ${ans('scope.features')}`);

    const timestamp = now();
    return {
      id: randomUUID(),
      title: session.title,
      summary: `${session.initialIdea} | Audience: ${ans('goal.audience')} | Scope: ${ans('scope.features')}`,
      mode: session.mode,
      source: 'interview',
      stack: {
        framework: session.detectedRepo.framework,
        styling: session.detectedRepo.hasTailwind ? 'Tailwind CSS' : 'Modern CSS',
        database: hasBackend ? (session.detectedRepo.hasDatabase ? 'Detected ORM/DB' : 'SQLite / Prisma') : null,
        auth: hasAuth ? (session.detectedRepo.hasAuth ? 'Detected Auth' : 'Session/JWT Auth') : null,
        threejs: hasThreeJs,
        motion: hasMotion
      },
      themePolicy: {
        mode: themeMode,
        direction: ans('design.direction') || null
      },
      contentPolicy,
      autonomyMode,
      routes,
      domains: [...domains],
      nonGoals: ans('scope.nongoals') ? [ans('scope.nongoals')] : ['No automatic production deployment without explicit user authorization.'],
      assumptions: Object.values(session.assumptions),
      requirements,
      phases,
      lintIssues: [],
      ...(session.detectedRepo.repoLayout ? { repoLayout: session.detectedRepo.repoLayout } : {}),
      markdownPath: null,
      jsonPath: null,
      createdAt: timestamp,
      updatedAt: timestamp
    };
  }
}
