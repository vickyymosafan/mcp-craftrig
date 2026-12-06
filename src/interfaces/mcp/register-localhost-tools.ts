import path from 'node:path';
import * as z from 'zod/v4';
import { waitForLocalUrl } from '../../infrastructure/runtime/localhost-readiness.js';
import { enforceEvidenceQuota } from '../../infrastructure/persistence/evidence-store.js';
import { toInteractionActions, toVisualA11yAuditInput } from './input-normalizers.js';
import {
  actionSchema,
  captureModes,
  emitProgress,
  errorResult,
  isRequestAborted,
  result,
  viewportSchema,
  type McpRegistrationContext
} from './mcp-context.js';

export function registerLocalhostTools(ctx: McpRegistrationContext): void {
  const { deps, evidenceQuotaBytes, buildToolFinalBundle, registerLocalhostTool } = ctx;

  registerLocalhostTool('discover_routes', {
    description: 'Open a localhost entry route and discover same-origin anchor routes. Supplement this with source-router inspection because hidden, authenticated, or programmatic routes may not be linked from the page.',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    inputSchema: z.object({
      baseUrl: z.string().url(),
      timeoutMs: z.number().int().min(1000).max(120000).default(deps.browserTimeoutMs)
    })
  }, async ({ baseUrl, timeoutMs }) => {
    try { return result(await deps.inspector.discoverRoutes(baseUrl, timeoutMs)); } catch (error) { return errorResult(error); }
  });

  registerLocalhostTool('wait_for_ready', {
    description: 'Poll a loopback URL until the development site responds. Only localhost/127.0.0.1/::1 URLs are accepted.',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    inputSchema: z.object({
      url: z.string().url(),
      timeoutMs: z.number().int().min(1000).max(120000).default(Math.max(30000, deps.browserTimeoutMs))
    })
  }, async ({ url, timeoutMs }) => {
    try { return result(await waitForLocalUrl(url, timeoutMs)); } catch (error) { return errorResult(error); }
  });

  registerLocalhostTool('start_dev_server', {
    description: 'Start an allowlisted package.json dev/start/preview script inside the configured workspace. Does not run arbitrary shell commands.',
    annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: false },
    inputSchema: z.object({
      packageManager: z.enum(['npm', 'pnpm', 'yarn', 'bun']).default('npm'),
      script: z.enum(['dev', 'start', 'preview']).default('dev')
    })
  }, async ({ packageManager, script }) => {
    try { return result(await deps.devServer.start(packageManager, script)); } catch (error) { return errorResult(error); }
  });

  registerLocalhostTool('ensure_dev_server', {
    description: 'Idempotently ensure a development server is running for an allowlisted package.json script. Reuses existing active process if already running without port collisions.',
    annotations: { readOnlyHint: false, idempotentHint: true, destructiveHint: false },
    inputSchema: z.object({
      packageManager: z.enum(['npm', 'pnpm', 'yarn', 'bun']).default('npm'),
      script: z.enum(['dev', 'start', 'preview']).default('dev')
    })
  }, async ({ packageManager, script }) => {
    try { return result(await deps.devServer.ensure(packageManager, script)); } catch (error) { return errorResult(error); }
  });

  registerLocalhostTool('get_server_status', {
    description: 'Read status and bounded logs for a development server started by this MCP process.',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    inputSchema: z.object({ processId: z.string().uuid() })
  }, async ({ processId }) => {
    try { return result(await deps.devServer.status(processId)); } catch (error) { return errorResult(error); }
  });

  registerLocalhostTool('stop_dev_server', {
    description: 'Stop only a development server process started and tracked by this MCP process. Auto-runs final disk file-sync audit (stale-tab warning) and emits a Conventional Commits 1.0.0 message (no push).',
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
    description: 'Open a localhost website using Playwright. Inspect each route across the default 13 viewport profiles or supplied profiles; collect lean JPEG screenshots (failures-only by default, SHA-256 deduplicated), DOM overflow metrics + metricsHash, console/page/network errors, and a JSON report. On PASS, auto-runs final disk file-sync audit and emits a Conventional Commits 1.0.0 message (no push).',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    inputSchema: z.object({
      baseUrl: z.string().url(),
      routes: z.array(z.string()).default(['/']),
      viewports: z.array(viewportSchema).optional(),
      timeoutMs: z.number().int().min(1000).max(120000).default(deps.browserTimeoutMs),
      allowedOverflowSelectors: z.array(z.string()).default([]),
      captureScreenshots: z.enum(captureModes).default('failures-only'),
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
      const evidence = await deps.taskService.recordEvidence({
        planId: input.planId ?? null,
        taskId: input.taskId ?? null,
        kind: 'browser-report',
        title: `Responsive inspection: ${report.runId}`,
        description: `${report.passedCases}/${report.totalCases} route/viewport cases passed. Overall: ${report.overallStatus}.`,
        path: path.relative(deps.workspaceRoot, report.reportPath),
        uri: null,
        metadata: {
          runId: report.runId,
          overallStatus: report.overallStatus,
          passedCases: report.passedCases,
          failedCases: report.failedCases,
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
      const protectedRel = await deps.taskService.getProtectedEvidencePaths();
      const protectedAbs = new Set([...protectedRel].map(rel => path.resolve(deps.workspaceRoot, rel)));
      protectedAbs.add(path.resolve(report.reportPath));
      await enforceEvidenceQuota(evidenceDirectory, evidenceQuotaBytes, protectedAbs).catch(() => undefined);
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
        ...report,
        evidenceId: evidence.id,
        ...(finalBundle ?? {}),
        nextAction: report.overallStatus === 'pass'
          ? 'Record responsive checkpoint as PASS with this evidence ID, then continue to layout inspection.'
          : 'Diagnose failed route/viewport cases, repair source code, then rerun this tool. Do not mark responsive PASS.'
      });
    } catch (error) { return errorResult(error); }
  });

  registerLocalhostTool('run_interaction_scenario', {
    description: 'Run an explicit, bounded interaction scenario on localhost using Playwright. Supports click/fill/check/select/press/visibility/text assertions. On PASS, auto-runs final disk file-sync audit and emits a Conventional Commits 1.0.0 message (no push).',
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
        metadata: { passed: report.passed, metricsHash: report.metricsHash, steps: report.steps },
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
    description: 'Run automated dual-theme (light/dark) visual, contrast (@axe-core/playwright + alpha-composited DOM guard), typography, occlusion, target-size, reduced-motion, and ARIA snapshot audit on localhost. On PASS, emits a Conventional Commits 1.0.0 message (no push).',
    annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false },
    inputSchema: z.object({
      baseUrl: z.string().url(),
      routes: z.array(z.string()).default(['/']),
      colorSchemes: z.array(z.enum(['light', 'dark'])).min(1).default(['light', 'dark']),
      viewports: z.array(viewportSchema).optional(),
      expectedSectionPolarity: z.enum(['follow-active-theme', 'contrast-bands', 'always-dark-media-showcase', 'always-light-reading', 'custom']).optional(),
      themeToggleSelector: z.string().min(1).max(200).optional(),
      testReducedMotion: z.boolean().default(true),
      captureScreenshots: z.enum(captureModes).default('failures-only'),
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
        captureScreenshots: input.captureScreenshots,
        evidenceDirectory,
        timeoutMs: input.timeoutMs
      }));
      await emitProgress(toolCtx, 2, 2, `Visual & A11y audit complete: ${report.passedCases}/${report.totalCases} passed (${report.overallStatus}).`);
      const evidence = await deps.taskService.recordEvidence({
        planId: input.planId ?? null,
        taskId: input.taskId ?? null,
        kind: 'browser-report',
        title: `Visual & A11y audit: ${report.runId}`,
        description: `${report.passedCases}/${report.totalCases} cases passed across [${report.testedColorSchemes.join(', ')}]. Contrast violations: ${report.totalContrastViolations}, axe violations: ${report.totalAxeViolations}, incomplete contrast: ${report.totalIncompleteContrast}.`,
        path: path.relative(deps.workspaceRoot, report.reportPath),
        uri: null,
        metadata: {
          auditType: 'visual-a11y',
          runId: report.runId,
          overallStatus: report.overallStatus,
          testedColorSchemes: report.testedColorSchemes,
          expectedColorSchemes: input.colorSchemes,
          totalContrastViolations: report.totalContrastViolations,
          totalAxeViolations: report.totalAxeViolations,
          totalIncompleteContrast: report.totalIncompleteContrast,
          themeToggleCheck: report.themeToggleCheck,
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
      const protectedRel = await deps.taskService.getProtectedEvidencePaths();
      const protectedAbs = new Set([...protectedRel].map(rel => path.resolve(deps.workspaceRoot, rel)));
      protectedAbs.add(path.resolve(report.reportPath));
      await enforceEvidenceQuota(evidenceDirectory, evidenceQuotaBytes, protectedAbs).catch(() => undefined);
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
        ...report,
        evidenceId: evidence.id,
        ...(finalBundle ?? {}),
        nextAction: report.overallStatus === 'pass'
          ? 'Review any incompleteContrast items over gradients/canvases, then use this evidence ID for typography-color and accessibility checkpoints.'
          : 'Fix every contrast, polarity, axe, typography, occlusion, or reduced-motion defect and rerun localhost_audit_visual_a11y. Do not pass checkpoints yet.'
      });
    } catch (error) { return errorResult(error); }
  });
}
