import { type AgentContext, API_VERSION, type DomainError, type UseCases } from '@hostbridge/core';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, type CallToolResult, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

const text = (value: unknown, isError = false): CallToolResult => ({
  content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }],
  ...(isError ? { isError: true } : {}),
});

/** The single DomainError -> MCP mapping: a tool error with a message the agent can act on. */
export function toolError(error: DomainError): CallToolResult {
  const hints: Partial<Record<DomainError['code'], string>> = {
    CommandNotAllowed: 'Call list_commands to see what this project allows.',
    ApprovalDenied: 'Do not retry the same command unless the user asks you to.',
    WrongMode: 'This worktree is mounted: use the git-host palette commands (list_commands) instead.',
    SandboxNotRunning: 'Ask the user to start the sandbox in HostBridge.',
    InvalidArguments: 'Check the command input schema from list_commands (or the request_command format).',
    RequestLimit: 'Wait for the user, or ask them directly in the conversation.',
    PushRejected: 'Run git_fetch, then merge or rebase onto origin/<branch> in /workspace, and push again.',
  };
  const hint = hints[error.code];
  return text(`${error.code}: ${error.message}${hint ? `\n${hint}` : ''}`, true);
}

const BUILTIN_TOOLS = [
  {
    name: 'list_commands',
    description:
      'List the host commands this project allows, with descriptions, approval policy and input schemas. Host commands run on the user\'s Mac, in the project folder that is mounted at /workspace here.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'run_command',
    description:
      'Run one allowed host command by id with typed arguments. Some commands wait for the user to approve them. Returns exit code, stdout and stderr (the end, if long) and a runId for get_command_log.',
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Command id from list_commands' },
        args: { type: 'object', description: 'Arguments matching the command input schema', additionalProperties: true },
      },
      required: ['command'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_command_log',
    description: 'Read the full stdout or stderr of an earlier run, in pages.',
    inputSchema: {
      type: 'object',
      properties: {
        runId: { type: 'string' },
        stream: { type: 'string', enum: ['stdout', 'stderr'], default: 'stdout' },
        offset: { type: 'integer', minimum: 0, default: 0 },
        limit: { type: 'integer', minimum: 1, maximum: 100000, default: 50000 },
      },
      required: ['runId'],
      additionalProperties: false,
    },
  },
  {
    name: 'request_command',
    description:
      "Ask the user to allow a host command that list_commands does not offer, and run it once approved. Propose it like a palette command: exec is an argv template (no shell; {{name}} placeholders fill one argument each) and every string param needs an enum or pattern; type \"path\" params must stay inside the project. The user may approve it once, approve it permanently (it then appears in list_commands), edit it, or deny it. Blocks until the user decides. Only one request at a time; never use it to get around a denial.",
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', pattern: '^[a-z][a-z0-9_]{0,63}$', description: 'Command id, e.g. pod_install' },
        description: { type: 'string', description: 'What the command does, one line' },
        reason: { type: 'string', description: 'Why you need it now, for the user' },
        exec: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
          description: 'argv template, e.g. ["pod", "install", "--project-directory={{dir}}"]',
        },
        params: {
          type: 'object',
          description:
            'Param specs by name: {"type": "string"|"integer"|"boolean"|"path", "enum"?: [...], "pattern"?: "...", "minimum"?, "maximum"?, "default"?, "description"?}',
          additionalProperties: { type: 'object' },
        },
        cwd: { type: 'string', description: 'Working folder relative to the project root (default: the root)' },
        timeoutSec: { type: 'integer', minimum: 1, maximum: 7200 },
        args: { type: 'object', description: 'Arguments for this run', additionalProperties: true },
      },
      required: ['id', 'description', 'reason', 'exec'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_project_config',
    description: "Show this project's HostBridge settings: installed palettes, commands and how to propose changes.",
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
];

/** Isolated worktrees: no host commands; git with the host's credentials instead. */
const GIT_TOOLS = [
  {
    name: 'git_fetch',
    description:
      "Update origin/* in /workspace from the remote. This sandbox has no git credentials; HostBridge fetches on the user's Mac and sends the commits in. Runs without asking. Merge or rebase yourself afterwards.",
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'git_push',
    description:
      "Push this worktree's branch (commit first) to origin with the user's credentials. Waits for the user to approve. Only this branch, never forced: if it is rejected, run git_fetch, rebase onto origin/<branch> and push again. Plain `git push` does not work here.",
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
];

const CONFIG_TOOL = BUILTIN_TOOLS.find((t) => t.name === 'get_project_config');

/** One MCP server per connection; `ctx` comes from the channel, never from the agent. */
export function createMcpServer(uc: UseCases, ctx: AgentContext): Server {
  const server = new Server(
    { name: 'hostbridge', version: `0.1.0+api${API_VERSION}` },
    {
      capabilities: { tools: { listChanged: true } },
      instructions:
        'HostBridge connects this sandbox to the host. Mounted worktrees: a fixed set of approved host commands (list_commands). Isolated worktrees: git_fetch and git_push instead. get_project_config says which applies. Never try to reach the host any other way.',
    },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const config = await uc.agentProjectConfig(ctx);
    if (config.ok && config.value.mode === 'isolated') return { tools: [...GIT_TOOLS, ...(CONFIG_TOOL ? [CONFIG_TOOL] : [])] };
    const commands = await uc.listAgentCommands(ctx);
    const perCommand =
      config.ok && config.value.commandTools
        ? commands.map((c) => ({
            name: c.id,
            description: `${c.description} (host command, ${c.policy.decision === 'ask' ? 'asks the user first' : 'runs without asking'})`,
            inputSchema: c.inputSchema,
          }))
        : [];
    return { tools: [...BUILTIN_TOOLS, ...perCommand] };
  });

  const run = async (command: string, args: Record<string, unknown>) => {
    const r = await uc.runCommand(ctx, command, args);
    if (!r.ok) return toolError(r.error);
    return text(r.value, r.value.exitCode !== 0);
  };

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const name = request.params.name;
    const args = (request.params.arguments ?? {}) as Record<string, unknown>;
    switch (name) {
      case 'list_commands':
        return text(
          (await uc.listAgentCommands(ctx)).map((c) => ({
            id: c.id,
            description: c.description,
            approval: c.policy.decision === 'ask' ? 'asks the user' : 'automatic',
            inputSchema: c.inputSchema,
          })),
        );
      case 'run_command': {
        if (typeof args.command !== 'string') return text('run_command needs "command"', true);
        const a = args.args;
        if (a !== undefined && (typeof a !== 'object' || a === null || Array.isArray(a))) {
          return text('"args" must be an object', true);
        }
        return run(args.command, (a ?? {}) as Record<string, unknown>);
      }
      case 'get_command_log': {
        if (typeof args.runId !== 'string') return text('get_command_log needs "runId"', true);
        const stream = args.stream === 'stderr' ? 'stderr' : 'stdout';
        const offset = Number.isInteger(args.offset) ? (args.offset as number) : 0;
        const limit = Number.isInteger(args.limit) ? (args.limit as number) : 50_000;
        const r = await uc.getCommandLog(ctx, args.runId, stream, offset, limit);
        return r.ok ? text(r.value) : toolError(r.error);
      }
      case 'request_command': {
        const r = await uc.requestCommand(ctx, args);
        if (!r.ok) return toolError(r.error);
        const { result, ...about } = r.value;
        return text({ ...about, ...result }, result.exitCode !== 0);
      }
      case 'git_fetch': {
        const r = await uc.agentGitFetch(ctx);
        return r.ok ? text(r.value) : toolError(r.error);
      }
      case 'git_push': {
        const r = await uc.agentGitPush(ctx);
        return r.ok ? text(r.value) : toolError(r.error);
      }
      case 'get_project_config': {
        const r = await uc.agentProjectConfig(ctx);
        return r.ok ? text(r.value) : toolError(r.error);
      }
      default: {
        const config = await uc.agentProjectConfig(ctx);
        if (config.ok && config.value.commandTools) return run(name, args);
        return text(`Unknown tool ${name}`, true);
      }
    }
  });

  return server;
}
