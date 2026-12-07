import { McpServer } from '@modelcontextprotocol/server';
import { createMcpRegistrationContext, type McpServerDependencies } from './mcp-context.js';
import { registerPlanningTools } from './register-planning-tools.js';
import { registerExecutionTools } from './register-execution-tools.js';
import { registerLocalhostTools } from './register-localhost-tools.js';
import { registerResourcesAndPrompts } from './register-resources-prompts.js';

export type { McpServerDependencies };

export const CRAFTRIG_SERVER_VERSION = '0.3.0';

export const CRAFTRIG_SERVER_INSTRUCTIONS = [
  'Craftrig is a strictly local, workspace-scoped engineering orchestration, file-lock, and localhost Playwright QA rig (no external network calls).',
  'Workflow: (1) Start from craftrig_start_blueprint_interview or craftrig_ingest_blueprint (or craftrig_create_execution_plan); (2) Loop craftrig_autopilot_next to run zero-token deterministic checks and disjoint parallel waves using each item\'s subagentBrief + packetUri; (3) Call craftrig_check_file_sync before editing shared files; (4) Record auditable evidence via craftrig_record_evidence before craftrig_complete_task (handoff.changedFiles are disk-verified and auto-extract exported symbols); (5) Finalize via craftrig_evaluate_quality_gate.',
  'Hard Rules: Never guess missing specs/APIs — report status="blocked" with INSUFFICIENT_CONTEXT so autopilot pauses cleanly without spending repair budget; never self-approve manual QA checkpoints for your own implementation; never ignore secret leaks or CWV/accessibility blockers; never run git push automatically; always report fileSyncAudit (warn user NOT to click Overwrite on stale tabs — use Don\'t Save or File: Revert File) and include Conventional Commits 1.0.0 output.'
].join(' ');

export function createMcpServer(deps: McpServerDependencies): McpServer {
  const server = new McpServer(
    { name: 'craftrig', version: CRAFTRIG_SERVER_VERSION },
    {
      capabilities: { logging: {} },
      instructions: CRAFTRIG_SERVER_INSTRUCTIONS
    }
  );
  const ctx = createMcpRegistrationContext(server, deps);

  registerPlanningTools(ctx);
  registerExecutionTools(ctx);
  registerLocalhostTools(ctx);
  registerResourcesAndPrompts(ctx);

  return server;
}
