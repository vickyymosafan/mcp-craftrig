import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import type { TaskService } from '../../application/task-service.js';
import type { BlueprintArchitectService } from '../../application/blueprint-architect.js';
import { AutopilotService } from '../../application/autopilot-service.js';
import { buildFinalFileSyncAudit, type FinalFileSyncAudit } from '../../application/final-file-sync-audit.js';
import { buildConventionalCommit } from '../../domain/conventional-commit.js';
import type {
  BrowserInspectorPort,
  DevServerPort,
  FileFingerprinterPort,
  GitChangesReaderPort,
  ResponsiveInspectionReport,
  VisualA11yAuditReport,
  WorkingTreeChanges
} from '../../domain/ports.js';
import type { WorkspaceGuard } from '../../infrastructure/security/workspace-guard.js';
import type { FileSkillRegistry } from '../../infrastructure/skills/file-skill-registry.js';
import type { ModuleRegistry } from '../../infrastructure/catalog/module-registry.js';
import type { ChecklistDocumentWriter } from '../../infrastructure/persistence/checklist-document-writer.js';

export interface McpServerDependencies {
  workspaceRoot: string;
  harnessRoot: string;
  guard: WorkspaceGuard;
  taskService: TaskService;
  blueprintArchitect?: BlueprintArchitectService;
  autopilotService?: AutopilotService;
  inspector: BrowserInspectorPort;
  devServer: DevServerPort;
  skillRegistry: FileSkillRegistry;
  moduleRegistry: ModuleRegistry;
  checklistWriter: ChecklistDocumentWriter;
  maxParallelTasks: number;
  browserTimeoutMs: number;
  evidenceQuotaBytes?: number;
  gitChangesReader?: GitChangesReaderPort;
  fileFingerprinter?: FileFingerprinterPort;
}

export const commitTypes = ['feat', 'fix', 'refactor', 'docs', 'test', 'build', 'ci', 'perf', 'style', 'chore'] as const;
export const workDomains = ['frontend', 'backend', 'design', 'responsive', 'threejs', 'motion', 'security', 'data', 'release'] as const;
export const checkpointIds = ['responsive', 'layout', 'interaction', 'typography-color', 'motion', '3d-rendering', 'accessibility', 'performance', 'security', 'final-regression'] as const;
export const interviewModes = ['quick', 'standard', 'deep'] as const;
export const blueprintPresets = ['portfolio', 'landing', 'ecommerce', 'saas-dashboard', '3d-showroom', 'fullstack-app'] as const;
export const autonomyModes = ['full-auto', 'phase-gate'] as const;
export const captureModes = ['failures-only', 'all'] as const;
export const detailLevels = ['compact', 'full'] as const;
export type DetailLevel = (typeof detailLevels)[number];

export const ownedPathSchema = z.string().min(1).max(500);
export const viewportSchema = z.object({
  name: z.string().min(1),
  width: z.number().int().min(240).max(7680),
  height: z.number().int().min(320).max(4320),
  isMobile: z.boolean(),
  hasTouch: z.boolean(),
  deviceScaleFactor: z.number().min(1).max(3)
});
export const actionSchema = z.object({
  action: z.enum(['click', 'fill', 'check', 'uncheck', 'select', 'press', 'expect-visible', 'expect-text']),
  selector: z.string().min(1),
  value: z.string().optional(),
  timeoutMs: z.number().int().min(500).max(120000).optional()
});
export const handoffSchema = z.object({
  summary: z.string().min(1).max(2000),
  changedFiles: z.array(z.string().max(500)).max(200).default([]),
  contracts: z.array(z.string().max(500)).max(100).default([]),
  decisions: z.array(z.string().max(500)).max(50).default([]),
  testsRun: z.array(z.string().max(500)).max(50).default([]),
  insufficientContext: z.array(z.string().max(400)).max(20).optional()
});

export interface McpResourceLink {
  type: 'resource_link';
  uri: string;
  name: string;
  description?: string;
  mimeType?: string;
}

export function buildWaveResourceLinks(
  items: ReadonlyArray<{ taskId: string; title: string; packetUri: string; primarySkill?: string | null; skillUri?: string | null }>
): McpResourceLink[] {
  const links: McpResourceLink[] = [];
  const seenUris = new Set<string>();
  for (const item of items) {
    if (!seenUris.has(item.packetUri)) {
      seenUris.add(item.packetUri);
      links.push({
        type: 'resource_link',
        uri: item.packetUri,
        name: `packet:${item.taskId.slice(0, 8)}`,
        description: `Compact grounded task packet for "${item.title}"`,
        mimeType: 'application/json'
      });
    }
    if (item.skillUri && item.primarySkill && !seenUris.has(item.skillUri)) {
      seenUris.add(item.skillUri);
      links.push({
        type: 'resource_link',
        uri: item.skillUri,
        name: `skill:${item.primarySkill}`,
        description: `Primary Agent Skill guide: ${item.primarySkill}`,
        mimeType: 'text/markdown'
      });
    }
  }
  return links;
}

export const FINAL_OUTPUT_REQUIREMENT =
  'MANDATORY: (1) Report fileSyncAudit (verified files on disk + warn NOT to click Overwrite on stale/unsaved editor tabs; close with Don\'t Save or run File: Revert File) and (2) Include conventionalCommit.fullMessage (Conventional Commits 1.0.0) in your final output. Do NOT run git push without explicit user authorization.';

export function formatResponsiveReportForWire(report: ResponsiveInspectionReport, detailLevel: DetailLevel) {
  if (detailLevel === 'full') return report;
  const passedCasesSummary = report.results
    .filter(item => item.passed)
    .map(item => `${item.route}@${item.viewport.name}`);
  const failedResults = report.results.filter(item => !item.passed);
  return {
    runId: report.runId,
    baseUrl: report.baseUrl,
    startedAt: report.startedAt,
    finishedAt: report.finishedAt,
    routeCount: report.routeCount,
    viewportCount: report.viewportCount,
    totalCases: report.totalCases,
    passedCases: report.passedCases,
    failedCases: report.failedCases,
    overallStatus: report.overallStatus,
    reportPath: report.reportPath,
    detailLevel: 'compact' as const,
    passedCasesSummary,
    failedResults
  };
}

export function formatVisualA11yReportForWire(report: VisualA11yAuditReport, detailLevel: DetailLevel) {
  if (detailLevel === 'full') return report;
  const passedCasesSummary = report.results
    .filter(item => item.passed)
    .map(item => `${item.route}[${item.colorScheme}]@${item.viewport.name}`);
  const failedResults = report.results.filter(item => !item.passed);
  const incompleteContrastCases = report.results
    .filter(item => item.passed && item.incompleteContrast.length > 0)
    .map(item => ({
      route: item.route,
      colorScheme: item.colorScheme,
      viewport: item.viewport.name,
      incompleteContrast: item.incompleteContrast
    }));
  return {
    runId: report.runId,
    baseUrl: report.baseUrl,
    startedAt: report.startedAt,
    finishedAt: report.finishedAt,
    testedColorSchemes: report.testedColorSchemes,
    totalCases: report.totalCases,
    passedCases: report.passedCases,
    failedCases: report.failedCases,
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
    overallStatus: report.overallStatus,
    reportPath: report.reportPath,
    detailLevel: 'compact' as const,
    passedCasesSummary,
    failedResults,
    ...(incompleteContrastCases.length > 0 ? { incompleteContrastCases } : {})
  };
}

export async function emitProgress(ctx: unknown, progress: number, total: number, message: string): Promise<void> {
  const mcpReq = (ctx as { mcpReq?: { _meta?: { progressToken?: string | number }; notify?: (payload: unknown) => Promise<void> } } | undefined)?.mcpReq;
  const progressToken = mcpReq?._meta?.progressToken;
  if (progressToken !== undefined && typeof mcpReq?.notify === 'function') {
    await mcpReq.notify({
      method: 'notifications/progress',
      params: { progressToken, progress, total, message }
    }).catch(() => undefined);
  }
}

export async function emitLog(ctx: unknown, level: 'info' | 'warning' | 'error', data: unknown): Promise<void> {
  const mcpReq = (ctx as { mcpReq?: { log?: (lvl: string, payload: unknown) => Promise<void> } } | undefined)?.mcpReq;
  if (typeof mcpReq?.log === 'function') {
    await mcpReq.log(level, data).catch(() => undefined);
  }
}

export function isRequestAborted(ctx: unknown): boolean {
  const signal = (ctx as { mcpReq?: { signal?: AbortSignal } } | undefined)?.mcpReq?.signal;
  return Boolean(signal?.aborted);
}

export function result(value: unknown, resourceLinks?: readonly McpResourceLink[]) {
  const content: Array<{ type: 'text'; text: string } | McpResourceLink> = [
    { type: 'text' as const, text: JSON.stringify(value) }
  ];
  if (resourceLinks && resourceLinks.length > 0) {
    content.push(...resourceLinks);
  }
  const record = value as {
    conventionalCommit?: { fullMessage?: string };
    fileSyncAudit?: FinalFileSyncAudit | null;
    fullMessage?: string;
    noPush?: boolean;
  } | null;
  const commitMessage = record?.conventionalCommit?.fullMessage ?? (record?.noPush ? record?.fullMessage : undefined);
  const audit = record?.fileSyncAudit ?? null;
  if (commitMessage || audit) {
    const sections: string[] = ['[FINAL OUTPUT REQUIREMENT — AUTO FILE-SYNC AUDIT & NO PUSH]'];
    if (audit) {
      sections.push(`File-Sync Audit (risk=${audit.staleTabRisk}, checked=${audit.totalChecked}, issues=${audit.issuesCount}, secretLeaks=${audit.secretLeaks.length}): ${audit.editorSyncGuidance}`);
      if (audit.secretLeaks.length > 0) {
        const leakList = audit.secretLeaks
          .slice(0, 10)
          .map(s => `- [${s.ruleId}] ${s.path}${s.line > 0 ? `:${s.line}` : ''} (${s.redactedMatch})`)
          .join('\n');
        sections.push(`CRITICAL SECRET LEAK(S) DETECTED — DO NOT COMMIT UNTIL REMOVED:\n${leakList}`);
      }
      if (audit.staleEditorTabFiles.length > 0) {
        const fileList = audit.files
          .filter(f => audit.staleEditorTabFiles.includes(f.path))
          .slice(0, 12)
          .map(f => `- ${f.path} (${f.status}, ${f.sizeBytes}B${f.sha256Short ? `, sha256:${f.sha256Short}` : ''})`)
          .join('\n');
        sections.push(`Updated files verified on disk (DO NOT click Overwrite if open in stale/unsaved editor tabs — close with Don't Save or run File: Revert File):\n${fileList}`);
      }
    }
    if (commitMessage) {
      sections.push(`Include this Conventional Commit message in your final output (do NOT run git push):\n\`\`\`text\n${commitMessage}\n\`\`\``);
    }
    content.push({ type: 'text' as const, text: sections.join('\n\n') });
  }
  return { content };
}

export function errorResult(error: unknown, recoveryHint?: string) {
  const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  let hint = recoveryHint;

  if (!hint && error instanceof Error) {
    if (error.name === 'ConflictError') {
      if (error.message.includes('dependencies are not complete')) {
        hint = 'Use craftrig_get_ready_tasks to find tasks whose dependencies are already satisfied.';
      } else if (error.message.includes('File ownership conflict') || error.message.includes('Scope-escape detected')) {
        hint = 'Use craftrig_list_file_locks to inspect active locks, wait for the conflicting task, or claim disjoint subpaths.';
      } else if (error.message.includes('Repair budget exhausted')) {
        hint = 'Escalate to human review; do not continue automatic repair loops without authorization.';
      }
    } else if (error.name === 'NotFoundError') {
      hint = 'Verify the UUID using craftrig_get_execution_plan or check the active plan ID.';
    } else if (error.name === 'ValidationError') {
      if (error.message.includes('requires at least one evidence')) {
        hint = 'Record evidence first using craftrig_record_evidence before completing this task.';
      } else if (error.message.includes('A PASS checkpoint requires evidence')) {
        hint = 'Attach valid plan-scoped evidence IDs when marking a quality checkpoint as PASS.';
      } else if (error.message.includes('Handoff grounding failed')) {
        hint = 'Verify changedFiles exist and are non-empty on disk before calling craftrig_complete_task; never report uncreated or phantom file paths.';
      } else if (error.message.includes('Independent verification violation')) {
        hint = 'Run deterministic QA tools (localhost_inspect_responsive / localhost_audit_visual_a11y / tests) or delegate verification to an independent reviewer agent.';
      }
    }
  }

  const content: Array<{ type: 'text'; text: string }> = [{ type: 'text', text: message }];
  if (hint) {
    content.push({ type: 'text', text: `[Actionable Recovery Guidance]: ${hint}` });
  }
  return { isError: true, content };
}

export interface ToolAnnotationsConfig {
  title?: string;
  readOnlyHint?: boolean;
  idempotentHint?: boolean;
  destructiveHint?: boolean;
  openWorldHint?: boolean;
}

export interface ToolRegistrationConfig<T extends z.ZodTypeAny> {
  title?: string;
  description: string;
  inputSchema: T;
  annotations?: ToolAnnotationsConfig;
}

export interface NoArgToolRegistrationConfig {
  title?: string;
  description: string;
  annotations?: ToolAnnotationsConfig;
}

function humanizeToolTitle(fullName: string): string {
  const withoutPrefix = fullName.replace(/^(?:craftrig|localhost)_/, '');
  return withoutPrefix
    .split('_')
    .map(part => {
      if (part === 'a11y') return 'A11y';
      if (part === 'dev') return 'Dev';
      return part.charAt(0).toUpperCase() + part.slice(1);
    })
    .join(' ');
}

export interface McpRegistrationContext {
  server: McpServer;
  deps: McpServerDependencies;
  autopilot: AutopilotService;
  evidenceQuotaBytes: number;
  registeredToolNames: Set<string>;
  assertWorkspacePaths: (paths: readonly string[]) => Promise<void>;
  readWorkingTreeOnce: () => Promise<WorkingTreeChanges>;
  buildToolFinalBundle: (options: {
    planId?: string | null;
    fallbackTitle: string;
    fallbackSummary: string;
    fallbackScope: string;
    fallbackType?: 'feat' | 'fix' | 'chore' | 'test';
  }) => Promise<{
    conventionalCommit: ReturnType<typeof buildConventionalCommit>;
    fileSyncAudit: FinalFileSyncAudit;
    finalOutputRequirement: string;
  }>;
  registerCraftrigTool: <T extends z.ZodTypeAny>(
    shortName: string,
    config: ToolRegistrationConfig<T>,
    handler: (input: z.infer<T>, ctx?: unknown) => Promise<any>
  ) => void;
  registerCraftrigNoArgTool: (
    shortName: string,
    config: NoArgToolRegistrationConfig,
    handler: (ctx?: unknown) => Promise<any>
  ) => void;
  registerLocalhostTool: <T extends z.ZodTypeAny>(
    shortName: string,
    config: ToolRegistrationConfig<T>,
    handler: (input: z.infer<T>, ctx?: unknown) => Promise<any>
  ) => void;
}

export function createMcpRegistrationContext(
  server: McpServer,
  deps: McpServerDependencies
): McpRegistrationContext {
  const autopilot = deps.autopilotService ?? new AutopilotService(deps.taskService, deps.maxParallelTasks, deps.gitChangesReader);
  const evidenceQuotaBytes = deps.evidenceQuotaBytes ?? 50 * 1024 * 1024;
  const registeredToolNames = new Set<string>();

  const assertWorkspacePaths = async (paths: readonly string[]) => {
    await Promise.all(paths.map(target => deps.guard.resolvePotentialPathInsideWorkspace(target)));
  };

  const readWorkingTreeOnce = async (): Promise<WorkingTreeChanges> => {
    if (!deps.gitChangesReader) {
      return { isGitRepo: false, changedFiles: [], entries: [] };
    }
    return deps.gitChangesReader
      .readWorkingTreeChanges()
      .catch(() => ({ isGitRepo: false, changedFiles: [], entries: [] }));
  };

  const buildToolFinalBundle: McpRegistrationContext['buildToolFinalBundle'] = async options => {
    const workingTree = await readWorkingTreeOnce();
    if (options.planId) {
      const { conventionalCommit, fileSyncAudit } = await deps.taskService.buildPlanFinalArtifacts(
        options.planId,
        workingTree
      );
      return { conventionalCommit, fileSyncAudit, finalOutputRequirement: FINAL_OUTPUT_REQUIREMENT };
    }

    const conventionalCommit = buildConventionalCommit({
      title: options.fallbackTitle,
      summaryPoints: [options.fallbackSummary],
      changedFiles: workingTree.changedFiles,
      scope: options.fallbackScope,
      ...(workingTree.changedFiles.length === 0 && options.fallbackType ? { type: options.fallbackType } : {})
    });
    const activeLocks = await deps.taskService.listFileLocks();
    const fileSyncAudit = await buildFinalFileSyncAudit({
      candidatePaths: conventionalCommit.changedFiles,
      activeLocks,
      preloadedWorkingTree: workingTree,
      ...(deps.fileFingerprinter ? { fileFingerprinter: deps.fileFingerprinter } : {})
    });
    return { conventionalCommit, fileSyncAudit, finalOutputRequirement: FINAL_OUTPUT_REQUIREMENT };
  };

  const enrichAnnotations = (fullName: string, annotations?: ToolAnnotationsConfig, explicitTitle?: string): ToolAnnotationsConfig => ({
    title: explicitTitle ?? annotations?.title ?? humanizeToolTitle(fullName),
    ...annotations,
    openWorldHint: annotations?.openWorldHint ?? false
  });

  const registerTool = <T extends z.ZodTypeAny>(
    fullName: string,
    config: ToolRegistrationConfig<T>,
    handler: (input: z.infer<T>, ctx?: unknown) => Promise<any>
  ) => {
    registeredToolNames.add(fullName);
    const enrichedAnnotations = enrichAnnotations(fullName, config.annotations, config.title);
    server.registerTool(
      fullName,
      {
        ...config,
        title: config.title ?? enrichedAnnotations.title!,
        annotations: enrichedAnnotations
      },
      handler as any
    );
  };

  return {
    server,
    deps,
    autopilot,
    evidenceQuotaBytes,
    registeredToolNames,
    assertWorkspacePaths,
    readWorkingTreeOnce,
    buildToolFinalBundle,
    registerCraftrigTool: (shortName, config, handler) => registerTool(`craftrig_${shortName}`, config, handler),
    registerCraftrigNoArgTool: (shortName, config, handler) => {
      const fullName = `craftrig_${shortName}`;
      registeredToolNames.add(fullName);
      const enrichedAnnotations = enrichAnnotations(fullName, config.annotations, config.title);
      server.registerTool(
        fullName,
        {
          ...config,
          title: config.title ?? enrichedAnnotations.title!,
          annotations: enrichedAnnotations
        },
        handler as any
      );
    },
    registerLocalhostTool: (shortName, config, handler) => registerTool(`localhost_${shortName}`, config, handler)
  };
}
