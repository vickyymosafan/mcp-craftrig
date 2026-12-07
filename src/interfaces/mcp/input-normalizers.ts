import type { StartInterviewInput } from '../../application/blueprint-architect.js';
import type { CreatePlanInput } from '../../application/task-planner.js';
import type { ListFileLocksFilter } from '../../application/task-service.js';
import type { AutonomyMode, BlueprintPresetId, InterviewMode } from '../../domain/blueprint.js';
import type {
  ColorSchemeMode,
  InteractionAction,
  ScreenshotCaptureMode,
  SectionPolarityMode,
  ViewportProfile,
  VisualA11yAuditInput
} from '../../domain/ports.js';
import type { WorkDomain } from '../../domain/models.js';

/**
 * Omit keys whose value is `undefined` so Zod/MCP inputs match `exactOptionalPropertyTypes`.
 */
function stripUndefined<T extends Record<string, unknown>>(obj: T): {
  [K in keyof T]: Exclude<T[K], undefined>;
} {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value !== undefined) out[key] = value;
  }
  return out as { [K in keyof T]: Exclude<T[K], undefined> };
}

export interface CreatePlanToolInput {
  title: string;
  request: string;
  domains?: WorkDomain[] | undefined;
  maxRepairIterations?: number | undefined;
}

export interface ClaimTaskToolInput {
  taskId: string;
  agentId: string;
  ownedPaths?: string[] | undefined;
  leaseTimeoutMinutes?: number | undefined;
}

export interface ClaimReadyBatchToolInput {
  planId: string;
  claims: ClaimTaskToolInput[];
}

export interface ReleaseFileLocksToolInput {
  taskId: string;
  agentId: string;
  paths?: string[] | undefined;
}

export interface ListFileLocksToolInput {
  planId?: string | undefined;
  taskId?: string | undefined;
  path?: string | undefined;
}

export interface InteractionActionToolInput {
  action: InteractionAction['action'];
  selector: string;
  value?: string | undefined;
  timeoutMs?: number | undefined;
}

export interface VisualA11yToolInput {
  baseUrl: string;
  routes: string[];
  colorSchemes: ColorSchemeMode[];
  viewports?: ViewportProfile[] | undefined;
  expectedSectionPolarity?: SectionPolarityMode | undefined;
  themeToggleSelector?: string | undefined;
  testReducedMotion: boolean;
  evidenceDirectory: string;
  timeoutMs: number;
  captureScreenshots?: ScreenshotCaptureMode | undefined;
  forbid3DCopy?: boolean | undefined;
}

export function toCreatePlanInput(input: CreatePlanToolInput): CreatePlanInput {
  return stripUndefined({
    title: input.title,
    request: input.request,
    domains: input.domains,
    maxRepairIterations: input.maxRepairIterations
  });
}

export function toClaimTaskInput(input: ClaimTaskToolInput): {
  taskId: string;
  agentId: string;
  ownedPaths?: string[];
  leaseTimeoutMs?: number;
} {
  return stripUndefined({
    taskId: input.taskId,
    agentId: input.agentId,
    ownedPaths: input.ownedPaths,
    leaseTimeoutMs: input.leaseTimeoutMinutes !== undefined ? input.leaseTimeoutMinutes * 60 * 1000 : undefined
  });
}

export function toClaimReadyBatchInput(input: ClaimReadyBatchToolInput): {
  planId: string;
  claims: Array<{ taskId: string; agentId: string; ownedPaths?: string[]; leaseTimeoutMs?: number }>;
} {
  return {
    planId: input.planId,
    claims: input.claims.map(toClaimTaskInput)
  };
}

export function toReleaseFileLocksInput(input: ReleaseFileLocksToolInput): {
  taskId: string;
  agentId: string;
  paths?: string[];
} {
  return stripUndefined({
    taskId: input.taskId,
    agentId: input.agentId,
    paths: input.paths
  });
}

export function toListFileLocksFilter(input: ListFileLocksToolInput): ListFileLocksFilter {
  return stripUndefined({
    planId: input.planId,
    taskId: input.taskId,
    path: input.path
  });
}

export function toInteractionActions(actions: readonly InteractionActionToolInput[]): InteractionAction[] {
  return actions.map(action =>
    stripUndefined({
      action: action.action,
      selector: action.selector,
      value: action.value,
      timeoutMs: action.timeoutMs
    })
  );
}

export function toVisualA11yAuditInput(input: VisualA11yToolInput): VisualA11yAuditInput {
  return stripUndefined({
    baseUrl: input.baseUrl,
    routes: input.routes,
    colorSchemes: input.colorSchemes,
    viewports: input.viewports ?? [],
    expectedSectionPolarity: input.expectedSectionPolarity,
    themeToggleSelector: input.themeToggleSelector,
    captureScreenshots: input.captureScreenshots,
    forbid3DCopy: input.forbid3DCopy,
    testReducedMotion: input.testReducedMotion,
    evidenceDirectory: input.evidenceDirectory,
    timeoutMs: input.timeoutMs
  });
}

export function toStartInterviewInput(input: {
  initialIdea: string;
  title?: string | undefined;
  mode?: InterviewMode | undefined;
  preset?: BlueprintPresetId | undefined;
}): StartInterviewInput {
  return stripUndefined({
    initialIdea: input.initialIdea,
    title: input.title,
    mode: input.mode,
    preset: input.preset
  });
}

export function toAnswerInterviewInput(input: {
  sessionId: string;
  answers: Record<string, string | string[]>;
  skipWithDefaults?: string[] | undefined;
  finalizeNow?: boolean | undefined;
}): {
  sessionId: string;
  answers: Record<string, string | string[]>;
  skipWithDefaults?: string[];
  finalizeNow?: boolean;
} {
  return stripUndefined({
    sessionId: input.sessionId,
    answers: input.answers,
    skipWithDefaults: input.skipWithDefaults,
    finalizeNow: input.finalizeNow
  });
}

export function toAutopilotNextOptions(input: {
  approvePhaseId?: string | undefined;
  maxWaveSize?: number | undefined;
  includeTraceability?: boolean | undefined;
}): { approvePhaseId?: string; maxWaveSize?: number; includeTraceability?: boolean } {
  return stripUndefined({
    approvePhaseId: input.approvePhaseId,
    maxWaveSize: input.maxWaveSize,
    includeTraceability: input.includeTraceability
  });
}

export function toIngestBlueprintOptions(input: {
  autonomyMode?: AutonomyMode | undefined;
  maxRepairIterations?: number | undefined;
  maxSubagentsPerWave?: number | undefined;
  tokenBudget?: number | null | undefined;
}): {
  autonomyMode?: AutonomyMode;
  maxRepairIterations?: number;
  maxSubagentsPerWave?: number;
  tokenBudget?: number | null;
} {
  return stripUndefined({
    autonomyMode: input.autonomyMode,
    maxRepairIterations: input.maxRepairIterations,
    maxSubagentsPerWave: input.maxSubagentsPerWave,
    tokenBudget: input.tokenBudget
  });
}
