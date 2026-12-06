import { McpServer } from '@modelcontextprotocol/server';
import { createMcpRegistrationContext, type McpServerDependencies } from './mcp-context.js';
import { registerPlanningTools } from './register-planning-tools.js';
import { registerExecutionTools } from './register-execution-tools.js';
import { registerLocalhostTools } from './register-localhost-tools.js';
import { registerResourcesAndPrompts } from './register-resources-prompts.js';

export type { McpServerDependencies };

export function createMcpServer(deps: McpServerDependencies): McpServer {
  const server = new McpServer({ name: 'craftrig', version: '0.3.0' }, { capabilities: { logging: {} } });
  const ctx = createMcpRegistrationContext(server, deps);

  registerPlanningTools(ctx);
  registerExecutionTools(ctx);
  registerLocalhostTools(ctx);
  registerResourcesAndPrompts(ctx);

  return server;
}
