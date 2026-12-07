import path from 'node:path';
import { readFile, stat } from 'node:fs/promises';
import { completable, ResourceTemplate } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { autonomyModes, interviewModes, type McpRegistrationContext } from './mcp-context.js';

interface CachedStaticText {
  mtimeMs: number;
  size: number;
  text: string;
}

const staticTextCache = new Map<string, CachedStaticText>();

async function readStaticTextCached(filePath: string, fallback?: string): Promise<string> {
  const key = path.resolve(filePath).toLowerCase();
  try {
    const info = await stat(filePath);
    const cached = staticTextCache.get(key);
    if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
      return cached.text;
    }
    const text = await readFile(filePath, 'utf8');
    if (staticTextCache.size >= 64) {
      const oldest = staticTextCache.keys().next().value;
      if (oldest !== undefined) staticTextCache.delete(oldest);
    }
    staticTextCache.set(key, { mtimeMs: info.mtimeMs, size: info.size, text });
    return text;
  } catch (error) {
    staticTextCache.delete(key);
    if (fallback !== undefined) return fallback;
    throw error;
  }
}

export function registerResourcesAndPrompts(ctx: McpRegistrationContext): void {
  const { server, deps, autopilot } = ctx;

  const registerCraftrigResource = (
    name: string,
    pathSegment: string,
    meta: { title: string; description: string; mimeType: string },
    handler: (uri: URL) => Promise<any>
  ) => {
    server.registerResource(`${name}-craftrig`, `craftrig://${pathSegment}`, meta, handler);
  };

  const registerCraftrigResourceTemplate = (
    name: string,
    templatePattern: string,
    meta: { title: string; description: string; mimeType: string },
    handler: (uri: URL, params: Record<string, string>) => Promise<any>,
    complete?: Record<string, (value: string) => string[] | Promise<string[]>>
  ) => {
    server.registerResource(
      `${name}-craftrig`,
      new ResourceTemplate(`craftrig://${templatePattern}`, {
        list: undefined,
        ...(complete ? { complete } : {})
      }),
      meta,
      (uri, params) => handler(uri, params as Record<string, string>)
    );
  };

  registerCraftrigResource('architecture-blueprint', 'architecture', {
    title: 'Craftrig Architecture',
    description: 'Clean Architecture layers, agent delegation model, QA loop and boundaries.',
    mimeType: 'text/markdown'
  }, async uri => {
    const file = path.join(deps.harnessRoot, 'docs', 'ARCHITECTURE.md');
    const text = await readStaticTextCached(file, '# Architecture\nArchitecture document is not available in the configured workspace.');
    return { contents: [{ uri: uri.href, mimeType: 'text/markdown', text }] };
  });

  registerCraftrigResource('principal-development-principles', 'development-principles', {
    title: 'Craftrig Development Principles',
    description: 'Clean Architecture, Clean Code, agent delegation, evidence, UI engineering and security rules.',
    mimeType: 'text/markdown'
  }, async uri => {
    const text = await readStaticTextCached(path.join(deps.harnessRoot, 'docs', 'PRINCIPAL_DEVELOPMENT.md'));
    return { contents: [{ uri: uri.href, mimeType: 'text/markdown', text }] };
  });

  registerCraftrigResource('module-catalog', 'modules', {
    title: '70-module capability catalog',
    description: 'Read-only catalog of all engineering, security, design, verification and learning capabilities.',
    mimeType: 'application/json'
  }, async uri => {
    const text = await readStaticTextCached(path.join(deps.harnessRoot, 'catalogs', 'modules.json'));
    return { contents: [{ uri: uri.href, mimeType: 'application/json', text }] };
  });

  registerCraftrigResource('reference-catalog', 'references', {
    title: 'Design reference catalog',
    description: 'Reference source provenance and verification statuses for the seven design categories.',
    mimeType: 'application/json'
  }, async uri => {
    const text = await readStaticTextCached(path.join(deps.harnessRoot, 'catalogs', 'references.json'));
    return { contents: [{ uri: uri.href, mimeType: 'application/json', text }] };
  });

  registerCraftrigResource('design-options', 'design-options', {
    title: 'Design options menu',
    description: 'User-selectable design choices (theme mode, color, fonts, layout, typography, motion, accessibility). Present to the user before building UI.',
    mimeType: 'application/json'
  }, async uri => {
    const text = await readStaticTextCached(path.join(deps.harnessRoot, 'catalogs', 'design-options.json'));
    return { contents: [{ uri: uri.href, mimeType: 'application/json', text }] };
  });

  registerCraftrigResource('runtime-config', 'runtime-config', {
    title: 'Craftrig runtime configuration',
    description: 'Non-secret runtime limits for host orchestration and browser checks.',
    mimeType: 'application/json'
  }, async uri => {
    const text = JSON.stringify({ maxParallelTasks: deps.maxParallelTasks, browserTimeoutMs: deps.browserTimeoutMs }, null, 2);
    return { contents: [{ uri: uri.href, mimeType: 'application/json', text }] };
  });

  registerCraftrigResource('agent-role-catalog', 'agent-roles', {
    title: 'Agent role catalog',
    description: 'Specialist agent roles and responsibilities for host-native delegation.',
    mimeType: 'application/json'
  }, async uri => {
    const text = await readStaticTextCached(path.join(deps.harnessRoot, 'catalogs', 'agent-roles.json'));
    return { contents: [{ uri: uri.href, mimeType: 'application/json', text }] };
  });

  registerCraftrigResourceTemplate(
    'task-packet',
    'plans/{planId}/tasks/{taskId}/packet',
    {
      title: 'Compact Task Execution Packet',
      description: 'Token-budgeted prompt context packet for a subagent: task scope, REQ-ID acceptance criteria, Tier-1 primary skill path (progressive disclosure), and structured upstream handoff contracts only.',
      mimeType: 'application/json'
    },
    async (uri, params) => {
      try {
        const planId = String(params.planId ?? '');
        const taskId = String(params.taskId ?? '');
        const packet = await autopilot.buildCompactPacket(planId, taskId, 2500);
        return { contents: [{ uri: uri.href, mimeType: 'application/json', text: JSON.stringify(packet, null, 2) }] };
      } catch (err) {
        return { contents: [{ uri: uri.href, mimeType: 'application/json', text: JSON.stringify({ error: err instanceof Error ? err.message : String(err) }) }] };
      }
    }
  );

  registerCraftrigResourceTemplate(
    'skill-guide',
    'skills/{skillId}',
    {
      title: 'Skill Guidance Document',
      description: 'Markdown documentation and operational guidance for an Agent Skill.',
      mimeType: 'text/markdown'
    },
    async (uri, params) => {
      const skillId = String(params.skillId ?? '');
      const found = await deps.skillRegistry.readSkill(skillId);
      if (!found) {
        return { contents: [{ uri: uri.href, mimeType: 'text/markdown', text: `# Skill not found: ${skillId}` }] };
      }
      return { contents: [{ uri: uri.href, mimeType: 'text/markdown', text: found.content }] };
    },
    {
      skillId: async value => {
        const skills = await deps.skillRegistry.list();
        const needle = value.toLowerCase();
        return skills.map(s => s.name).filter(name => name.toLowerCase().includes(needle));
      }
    }
  );

  server.registerPrompt('principal-orchestrator-workflow', {
    title: 'Principal Orchestrator Workflow',
    description: 'Plan and coordinate a project task using parallel subagents, Skills, MCP tools and independent verification.',
    argsSchema: z.object({ request: z.string().min(10), projectRoot: z.string().optional() })
  }, ({ request, projectRoot }) => ({
    messages: [{
      role: 'user' as const,
      content: {
        type: 'text' as const,
        text: `Act as Principal Orchestrator. Create an execution plan for this request: ${request}\nWorkspace: ${projectRoot ?? deps.workspaceRoot}\nMaximum parallel tasks: ${deps.maxParallelTasks}. Never exceed this host delegation limit.\nUse craftrig_create_execution_plan, claim tasks with explicit ownedPaths (or acquire locks via craftrig_acquire_file_locks) before delegating dependency-ready tasks to host-native subagents, collect evidence, run localhost browser QA for UI changes, and do not pass quality gates without evidence. In every final output, ALWAYS report the automatic fileSyncAudit (verified files on disk + warn NOT to click Overwrite on stale/unsaved editor tabs; close with Don't Save or run File: Revert File) AND include a Conventional Commits 1.0.0 git commit message (from craftrig_evaluate_quality_gate or craftrig_prepare_commit_message) summarizing the changes, and NEVER run git push.`
      }
    }]
  }));

  server.registerPrompt('craftrig-autopilot', {
    title: 'Craftrig Full-Blueprint Autopilot',
    description: 'Run an entire project from idea or full blueprint through EVERY phase to verified completion using token-saving lazy skill routing, zero-token deterministic QA, and parallel host subagents.',
    argsSchema: z.object({
      input: z.string().min(5).describe('User project idea OR full Markdown blueprint.'),
      hasBlueprint: z.boolean().default(false),
      interviewMode: completable(z.enum(interviewModes).default('deep'), value => {
        const needle = (value ?? '').toLowerCase();
        return interviewModes.filter(mode => mode.startsWith(needle));
      }),
      autonomyMode: completable(z.enum(autonomyModes).default('full-auto'), value => {
        const needle = (value ?? '').toLowerCase();
        return autonomyModes.filter(mode => mode.startsWith(needle));
      })
    })
  }, ({ input, hasBlueprint, interviewMode, autonomyMode }) => ({
    messages: [{
      role: 'user' as const,
      content: {
        type: 'text' as const,
        text: [
          'Act as Craftrig Blueprint Autopilot Orchestrator.',
          `Workspace: ${deps.workspaceRoot} | Max parallel subagents: ${deps.maxParallelTasks} | Autonomy: ${autonomyMode}.`,
          '',
          'OPERATING LOOP (DO NOT STOP AFTER PHASE 1 OR LANDING PAGE — FINISH EVERY PHASE):',
          hasBlueprint
            ? '1. Call craftrig_ingest_blueprint with the supplied markdown blueprint.'
            : `1. No blueprint yet: call craftrig_start_blueprint_interview (mode="${interviewMode}"), relay questions[] to the user cleanly (using host interactive question UI if available), submit answers via craftrig_answer_blueprint_questions until blueprint is generated, get quick user approval, then call craftrig_ingest_blueprint.`,
          '2. Loop craftrig_autopilot_next(planId):',
          '   - If state === "verify": run deterministicChecks directly with MCP/CLI tools (0 subagent LLM tokens!). If all pass, record evidence, update quality checkpoints, complete_task, and continue.',
          '   - If state === "dispatch" or "repair": call craftrig_claim_ready_batch for dispatchWave, spawn parallel host subagents ONLY for mode="subagent" tasks using each item\'s pre-compiled subagentBrief. Each subagent MUST read ONLY its packetUri (including barrier-aware upstream verifiedExports / sharedContracts / failureContext) and its single primarySkill — NEVER load skipped skills!',
          '   - Grounding & Anti-Hallucination: require every subagent to return disk-verified handoff (summary, changedFiles, contracts, decisions, testsRun) to craftrig_complete_task. If specs/APIs/secrets are missing, stop and report status="blocked" with INSUFFICIENT_CONTEXT instead of guessing (escalates cleanly to needs_human with 0 repair budget consumed).',
          '   - If state === "needs_human": pause and present humanPrompt to the user.',
          '   - Repeat across ALL phases until state === "done".',
          '3. At state === "done": present REQ-ID traceability matrix, skill/token telemetry, MANDATORY auto `fileSyncAudit` (verified files on disk + DO NOT click Overwrite warning for stale editor tabs — use Don\'t Save or `File: Revert File`), and MANDATORY Conventional Commits 1.0.0 git commit message (`conventionalCommit.fullMessage`) summarizing all changes — NEVER run `git push` or deploy without explicit user authorization.',
          '',
          `USER INPUT:\n${input}`
        ].join('\n')
      }
    }]
  }));
}
