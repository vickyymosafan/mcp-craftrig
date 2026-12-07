import path from 'node:path';
import * as z from 'zod/v4';
import { computeBrowserRegressionDiff, flattenBrowserCaseIssues } from '../../application/regression-diff.js';
import { waitForLocalUrl } from '../../infrastructure/runtime/localhost-readiness.js';
import { enforceEvidenceQuota, shouldRunPeriodicQuota } from '../../infrastructure/persistence/evidence-store.js';
import { toInteractionActions, toVisualA11yAuditInput } from './input-normalizers.js';
import {
  actionSchema,
  captureModes,
  detailLevels,
  emitProgress,
  errorResult,
  formatResponsiveReportForWire,
  formatVisualA11yReportForWire,
  isRequestAborted,
  result,
  viewportSchema,
  type McpRegistrationContext
} from './mcp-context.js';

export function registerLocalhostTools(ctx: McpRegistrationContext): void {
  const { deps, evidenceQuotaBytes, buildToolFinalBundle, registerLocalhostTool } = ctx;

  registerLocalhostTool('discover_routes', {
    description: 'Discover same-origin anchor routes from a localhost entry URL.',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    inputSchema: z.object({
      baseUrl: z.string().url(),
      timeoutMs: z.number().int().min(1000).max(120000).default(deps.browserTimeoutMs)
    })
  }, async ({ baseUrl, timeoutMs }) => {
    try { return result(await deps.inspector.discoverRoutes(baseUrl, timeoutMs)); } catch (error) { return errorResult(error); }
  });

  registerLocalhostTool('wait_for_ready', {
    description: 'Poll a loopback URL (localhost/127.0.0.1/::1) until it responds.',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    inputSchema: z.object({
      url: z.string().url(),
      timeoutMs: z.number().int().min(1000).max(120000).default(Math.max(30000, deps.browserTimeoutMs))
    })
  }, async ({ url, timeoutMs }) => {
    try { return result(await waitForLocalUrl(url, timeoutMs)); } catch (error) { return errorResult(error); }
  });

  registerLocalhostTool('start_dev_server', {
    description: 'Start an allowlisted package.json script (dev/start/preview) inside the workspace.',
    annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: false },
    inputSchema: z.object({
      packageManager: z.enum(['npm', 'pnpm', 'yarn', 'bun']).default('npm'),
      script: z.enum(['dev', 'start', 'preview']).default('dev')
    })
  }, async ({ packageManager, script }) => {
    try { return result(await deps.devServer.start(packageManager, script)); } catch (error) { return errorResult(error); }
  });

  registerLocalhostTool('ensure_dev_server', {
    description: 'Idempotently start or reuse an active allowlisted workspace dev server.',
    annotations: { readOnlyHint: false, idempotentHint: true, destructiveHint: false },
    inputSchema: z.object({
      packageManager: z.enum(['npm', 'pnpm', 'yarn', 'bun']).default('npm'),
      script: z.enum(['dev', 'start', 'preview']).default('dev')
    })
  }, async ({ packageManager, script }) => {
    try { return result(await deps.devServer.ensure(packageManager, script)); } catch (error) { return errorResult(error); }
  });

  registerLocalhostTool('get_server_status', {
    description: 'Read status and bounded logs for a tracked local dev server.',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    inputSchema: z.object({ processId: z.string().uuid() })
  }, async ({ processId }) => {
    try { return result(await deps.devServer.status(processId)); } catch (error) { return errorResult(error); }
  });

  registerLocalhostTool('stop_dev_server', {
    description: 'Stop a tracked local dev server and emit final disk fileSyncAudit + Conventional Commit (no push).',
    annotations: { readOnlyHint: false, idempotentHint: true, destructiveHint: true },
    inputSchema: z.object({ processId: z.string().uuid() })
  }, async ({ processId }) => {
    try {
      const stopped = await deps.devServer.stop(processId);
      const finalBundle = await buildToolFinalBundle({
        fallbackTitle: 'verify localhost runtime changes',
        fallbackSummary: 'Completed local dev server inspection and stopped tracked process',
        fallbackScope: 'localhost',
        fallbackType: 'chore'
      });
      return result({ ...stopped, ...finalBundle });
    } catch (error) { return errorResult(error); }
  });

  registerLocalhostTool('inspect_responsive', {
    description: 'Inspect localhost routes across 13 viewports for overflow, WebGL, and errors; saves full JSON to reportPath and returns compact summary (or full via detailLevel). Emits fileSyncAudit + Conventional Commit on PASS.',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    inputSchema: z.object({
      baseUrl: z.string().url(),
      routes: z.array(z.string()).default(['/']),
      viewports: z.array(viewportSchema).optional(),
      timeoutMs: z.number().int().min(1000).max(120000).default(deps.browserTimeoutMs),
      allowedOverflowSelectors: z.array(z.string()).default([]),
      captureScreenshots: z.enum(captureModes).default('failures-only'),
      detailLevel: z.enum(detailLevels).default('compact'),
      planId: z.string().uuid().nullable().optional(),
      taskId: z.string().uuid().nullable().optional(),
      createdBy: z.string().default('responsive-qa-agent')
    })
  }, async (input, toolCtx) => {
    try {
      if (isRequestAborted(toolCtx)) return errorResult(new Error('Request was cancelled before responsive inspection started.'));
      await emitProgress(toolCtx, 0, 2, `Running responsive inspection across ${input.routes.length} route(s)...`);
      const evidenceDirectory = await deps.guard.ensureEvidenceDirectory();
      const report = await deps.inspector.inspectResponsive({
        baseUrl: input.baseUrl,
        routes: input.routes,
        viewports: input.viewports ?? [],
        evidenceDirectory,
        timeoutMs: input.timeoutMs,
        allowedOverflowSelectors: input.allowedOverflowSelectors,
        captureScreenshots: input.captureScreenshots
      });
      await emitProgress(toolCtx, 2, 2, `Responsive inspection complete: ${report.passedCases}/${report.totalCases} passed (${report.overallStatus}).`);
      const previousEvidence = input.planId
        ? await deps.taskService.getEvidenceForPlan(input.planId).catch(() => [])
        : [];
      const lcpVals = report.results.map(r => r.cwvMetrics?.lcpMs).filter((v): v is number => typeof v === 'number');
      const clsVals = report.results.map(r => r.cwvMetrics?.clsScore).filter((v): v is number => typeof v === 'number');
      const maxLcpMs = lcpVals.length > 0 ? Math.max(...lcpVals) : null;
      const maxClsScore = clsVals.length > 0 ? Math.max(...clsVals) : null;
      const totalHydrationWarnings = report.results.reduce((s, r) => s + (r.hydrationWarnings?.length ?? 0), 0);
      const regressionDiff = input.planId
        ? computeBrowserRegressionDiff(previousEvidence, 'responsive', flattenBrowserCaseIssues(report.results), {
            maxLcpMs,
            maxClsScore
          })
        : undefined;
      const evidence = await deps.taskService.recordEvidence({
        planId: input.planId ?? null,
        taskId: input.taskId ?? null,
        kind: 'browser-report',
        title: `Responsive inspection: ${report.runId}`,
        description: `${report.passedCases}/${report.totalCases} route/viewport cases passed. Overall: ${report.overallStatus}.`,
        path: path.relative(deps.workspaceRoot, report.reportPath),
        uri: null,
        metadata: {
          source: 'deterministic-tool',
          auditType: 'responsive',
          runId: report.runId,
          overallStatus: report.overallStatus,
          passedCases: report.passedCases,
          failedCases: report.failedCases,
          failedRoutes: [...new Set(report.results.filter(r => !r.passed).map(r => r.route))],
          maxLcpMs,
          maxClsScore,
          totalHydrationWarnings,
          ...(regressionDiff ? { regressionDiff } : {}),
          results: report.results.map(item => ({
            route: item.route,
            viewport: item.viewport.name,
            passed: item.passed,
            metricsHash: item.metricsHash,
            issues: item.issues
          }))
        },
        createdBy: input.createdBy
      });
      if (shouldRunPeriodicQuota(evidenceDirectory)) {
        const protectedRel = await deps.taskService.getProtectedEvidencePaths();
        const protectedAbs = new Set([...protectedRel].map(rel => path.resolve(deps.workspaceRoot, rel)));
        protectedAbs.add(path.resolve(report.reportPath));
        await enforceEvidenceQuota(evidenceDirectory, evidenceQuotaBytes, protectedAbs).catch(() => undefined);
      }
      const finalBundle = report.overallStatus === 'pass'
        ? await buildToolFinalBundle({
          planId: input.planId ?? null,
          fallbackTitle: 'verify responsive layout across viewports',
          fallbackSummary: `Responsive QA passed (${report.passedCases}/${report.totalCases} cases across ${report.routeCount} route(s))`,
          fallbackScope: 'responsive',
          fallbackType: 'test'
        })
        : undefined;
      return result({
        ...formatResponsiveReportForWire(report, input.detailLevel ?? 'compact'),
        evidenceId: evidence.id,
        ...(regressionDiff ? { regressionDiff } : {}),
        ...(finalBundle ?? {}),
        nextAction: report.overallStatus === 'pass'
          ? 'Record responsive checkpoint as PASS with this evidence ID, then continue to layout inspection.'
          : 'Diagnose failed route/viewport cases, repair source code, then rerun this tool. Do not mark responsive PASS.'
      });
    } catch (error) { return errorResult(error); }
  });

  registerLocalhostTool('run_interaction_scenario', {
    description: 'Execute bounded non-destructive Playwright interaction steps on localhost; emits fileSyncAudit + Conventional Commit on PASS.',
    annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: false },
    inputSchema: z.object({
      baseUrl: z.string().url(),
      route: z.string().default('/'),
      actions: z.array(actionSchema).min(1).max(100),
      timeoutMs: z.number().int().min(1000).max(120000).default(deps.browserTimeoutMs),
      allowRiskyActions: z.boolean().default(false),
      captureScreenshots: z.enum(captureModes).default('failures-only'),
      planId: z.string().uuid().nullable().optional(),
      taskId: z.string().uuid().nullable().optional(),
      createdBy: z.string().default('functional-qa-agent')
    })
  }, async input => {
    try {
      const evidenceDirectory = await deps.guard.ensureEvidenceDirectory();
      const report = await deps.inspector.runInteractionScenario({
        baseUrl: input.baseUrl,
        route: input.route,
        actions: toInteractionActions(input.actions),
        evidenceDirectory,
        timeoutMs: input.timeoutMs,
        allowRiskyActions: input.allowRiskyActions,
        captureScreenshots: input.captureScreenshots
      });
      const evidence = await deps.taskService.recordEvidence({
        planId: input.planId ?? null,
        taskId: input.taskId ?? null,
        kind: 'browser-report',
        title: `Interaction scenario: ${report.runId}`,
        description: `${report.steps.filter(step => step.status === 'pass').length}/${report.steps.length} interaction steps passed.`,
        path: path.relative(deps.workspaceRoot, report.reportPath),
        uri: null,
        metadata: { source: 'deterministic-tool', passed: report.passed, metricsHash: report.metricsHash, steps: report.steps },
        createdBy: input.createdBy
      });
      const finalBundle = report.passed
        ? await buildToolFinalBundle({
          planId: input.planId ?? null,
          fallbackTitle: `verify interaction flow on ${input.route}`,
          fallbackSummary: `Interaction scenario passed (${report.steps.length} step(s) on ${input.route})`,
          fallbackScope: 'ui',
          fallbackType: 'test'
        })
        : undefined;
      return result({ ...report, evidenceId: evidence.id, ...(finalBundle ?? {}) });
    } catch (error) { return errorResult(error); }
  });

  registerLocalhostTool('audit_visual_a11y', {
    description: 'Run dual-theme (light/dark) axe-core, alpha-composited contrast, polarity, typography, occlusion, reduced-motion, and WebGL audit; returns compact summary + reportPath and emits fileSyncAudit + Conventional Commit on PASS.',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    inputSchema: z.object({
      baseUrl: z.string().url(),
      routes: z.array(z.string()).default(['/']),
      colorSchemes: z.array(z.enum(['light', 'dark'])).min(1).default(['light', 'dark']),
      viewports: z.array(viewportSchema).optional(),
      expectedSectionPolarity: z.enum(['follow-active-theme', 'contrast-bands', 'always-dark-media-showcase', 'always-light-reading', 'custom']).optional(),
      themeToggleSelector: z.string().min(1).max(200).optional(),
      testReducedMotion: z.boolean().default(true),
      forbid3DCopy: z.boolean().default(true),
      captureScreenshots: z.enum(captureModes).default('failures-only'),
      detailLevel: z.enum(detailLevels).default('compact'),
      timeoutMs: z.number().int().min(1000).max(120000).default(deps.browserTimeoutMs),
      planId: z.string().uuid().nullable().optional(),
      taskId: z.string().uuid().nullable().optional(),
      createdBy: z.string().default('accessibility-qa-agent')
    })
  }, async (input, toolCtx) => {
    try {
      if (isRequestAborted(toolCtx)) return errorResult(new Error('Request was cancelled before visual-a11y audit started.'));
      await emitProgress(toolCtx, 0, 2, `Running visual & accessibility audit across ${input.routes.length} route(s)...`);
      const evidenceDirectory = await deps.guard.ensureEvidenceDirectory();
      const report = await deps.inspector.auditVisualA11y(toVisualA11yAuditInput({
        baseUrl: input.baseUrl,
        routes: input.routes,
        colorSchemes: input.colorSchemes,
        viewports: input.viewports,
        expectedSectionPolarity: input.expectedSectionPolarity,
        themeToggleSelector: input.themeToggleSelector,
        testReducedMotion: input.testReducedMotion,
        forbid3DCopy: input.forbid3DCopy,
        captureScreenshots: input.captureScreenshots,
        evidenceDirectory,
        timeoutMs: input.timeoutMs
      }));
      await emitProgress(toolCtx, 2, 2, `Visual & A11y audit complete: ${report.passedCases}/${report.totalCases} passed (${report.overallStatus}).`);
      const previousEvidence = input.planId
        ? await deps.taskService.getEvidenceForPlan(input.planId).catch(() => [])
        : [];
      const regressionDiff = input.planId
        ? computeBrowserRegressionDiff(previousEvidence, 'visual-a11y', flattenBrowserCaseIssues(report.results), {
            maxLcpMs: report.maxLcpMs ?? null,
            maxClsScore: report.maxClsScore ?? null
          })
        : undefined;
      const evidence = await deps.taskService.recordEvidence({
        planId: input.planId ?? null,
        taskId: input.taskId ?? null,
        kind: 'browser-report',
        title: `Visual & A11y audit: ${report.runId}`,
        description: `${report.passedCases}/${report.totalCases} cases passed across [${report.testedColorSchemes.join(', ')}]. Contrast violations: ${report.totalContrastViolations}, axe violations: ${report.totalAxeViolations}, keyboard focus issues: ${report.totalKeyboardFocusIssues ?? 0}, hydration warnings: ${report.totalHydrationWarnings ?? 0}, max LCP: ${report.maxLcpMs ?? 'n/a'}ms, max CLS: ${report.maxClsScore ?? 'n/a'}.`,
        path: path.relative(deps.workspaceRoot, report.reportPath),
        uri: null,
        metadata: {
          source: 'deterministic-tool',
          auditType: 'visual-a11y',
          runId: report.runId,
          overallStatus: report.overallStatus,
          testedColorSchemes: report.testedColorSchemes,
          expectedColorSchemes: input.colorSchemes,
          failedRoutes: [...new Set(report.results.filter(r => !r.passed).map(r => r.route))],
          totalContrastViolations: report.totalContrastViolations,
          totalAxeViolations: report.totalAxeViolations,
          totalIncompleteContrast: report.totalIncompleteContrast,
          maxLcpMs: report.maxLcpMs ?? null,
          maxClsScore: report.maxClsScore ?? null,
          totalKeyboardFocusIssues: report.totalKeyboardFocusIssues ?? 0,
          totalHydrationWarnings: report.totalHydrationWarnings ?? 0,
          totalContentCopyErrors: report.totalContentCopyErrors ?? 0,
          totalContentCopyWarnings: report.totalContentCopyWarnings ?? 0,
          themeToggleCheck: report.themeToggleCheck,
          ...(regressionDiff ? { regressionDiff } : {}),
          results: report.results.map(item => ({
            route: item.route,
            colorScheme: item.colorScheme,
            viewport: item.viewport.name,
            passed: item.passed,
            metricsHash: item.metricsHash,
            issues: item.issues
          }))
        },
        createdBy: input.createdBy
      });
      if (shouldRunPeriodicQuota(evidenceDirectory)) {
        const protectedRel = await deps.taskService.getProtectedEvidencePaths();
        const protectedAbs = new Set([...protectedRel].map(rel => path.resolve(deps.workspaceRoot, rel)));
        protectedAbs.add(path.resolve(report.reportPath));
        await enforceEvidenceQuota(evidenceDirectory, evidenceQuotaBytes, protectedAbs).catch(() => undefined);
      }
      const finalBundle = report.overallStatus === 'pass'
        ? await buildToolFinalBundle({
          planId: input.planId ?? null,
          fallbackTitle: 'verify visual contrast and accessibility',
          fallbackSummary: `Visual & A11y audit passed (${report.passedCases}/${report.totalCases} cases across [${report.testedColorSchemes.join(', ')}])`,
          fallbackScope: 'a11y',
          fallbackType: 'test'
        })
        : undefined;
      return result({
        ...formatVisualA11yReportForWire(report, input.detailLevel ?? 'compact'),
        evidenceId: evidence.id,
        ...(regressionDiff ? { regressionDiff } : {}),
        ...(finalBundle ?? {}),
        nextAction: report.overallStatus === 'pass'
          ? 'Review any incompleteContrast items over gradients/canvases, then use this evidence ID for typography-color and accessibility checkpoints.'
          : 'Fix every contrast, polarity, axe, typography, occlusion, or reduced-motion defect and rerun localhost_audit_visual_a11y. Do not pass checkpoints yet.'
      });
    } catch (error) { return errorResult(error); }
  });
}
