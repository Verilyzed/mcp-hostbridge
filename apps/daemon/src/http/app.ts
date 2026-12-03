import { existsSync } from 'node:fs';
import type { ClaudeSignIn } from '../adapters/claude-sign-in';
import { join } from 'node:path';
import fastifyStatic from '@fastify/static';
import { API_VERSION, type DomainEvent, type EventBus, type UseCases } from '@hostbridge/core';
import Fastify, { type FastifyBaseLogger } from 'fastify';
import { sendDomainError, sendProblem } from './errors';
import { loadPaletteInput } from './palette-source';
import { registerSecurity, type SecurityOptions, sessionCookie } from './security';
import type { ChannelStatus } from '../mcp/relay-supervisor';

export interface AppOptions {
  useCases: UseCases;
  events: EventBus;
  security: SecurityOptions;
  /** Built web UI (apps/web/dist); served at / when present. */
  webRoot?: string;
  logger?: FastifyBaseLogger;
  channels?: () => ChannelStatus[];
  /** `claude setup-token` on the host for the sign-in button; absent in tests. */
  signIn?: Pick<ClaudeSignIn, 'status' | 'start' | 'submitCode' | 'cancel'>;
}

/** REST + SSE adapter. Handlers only parse input, call a use case and map the result. */
export async function buildApp(opts: AppOptions) {
  const app = Fastify({
    ...(opts.logger ? { loggerInstance: opts.logger } : { logger: false }),
    genReqId: () => `req_${Math.random().toString(36).slice(2, 10)}`,
    bodyLimit: 1024 * 1024,
  });
  const uc = opts.useCases;

  registerSecurity(app, opts.security);
  app.addHook('onSend', async (_req, reply) => {
    reply.header('x-hostbridge-api-version', String(API_VERSION));
  });

  app.setErrorHandler((error, req, reply) => {
    const status = (error as { statusCode?: number }).statusCode;
    if (status && status >= 400 && status < 500) {
      return sendProblem(reply, status, 'BadRequest', error instanceof Error ? error.message : 'Bad request');
    }
    req.log.error({ err: error }, 'unhandled error');
    return sendProblem(reply, 500, 'InternalError', 'Unexpected error; see the daemon log', {
      correlationId: req.id,
    });
  });

  // --- API ---------------------------------------------------------------
  app.get('/api/health', async () => ({ ok: true, apiVersion: API_VERSION }));

  app.get('/api/provider', async () => uc.providerInfo());

  app.get('/api/projects', async () => uc.listProjects());

  app.post('/api/projects', async (req, reply) => {
    const r = await uc.addProject(req.body ?? {});
    return r.ok ? reply.code(202).send(r.value) : sendDomainError(reply, r.error);
  });

  app.get<{ Params: { id: string } }>('/api/projects/:id', async (req, reply) => {
    const r = await uc.getProject(req.params.id);
    return r.ok ? r.value : sendDomainError(reply, r.error);
  });

  app.delete<{ Params: { id: string } }>('/api/projects/:id', async (req, reply) => {
    const r = await uc.removeProject(req.params.id);
    return r.ok ? reply.code(204).send() : sendDomainError(reply, r.error);
  });

  app.post<{ Params: { id: string } }>('/api/worktrees/:id/retry', async (req, reply) => {
    const r = await uc.retryWorktree(req.params.id);
    return r.ok ? reply.code(202).send(r.value) : sendDomainError(reply, r.error);
  });

  app.post<{ Params: { id: string } }>('/api/worktrees/:id/verify', async (req, reply) => {
    const r = await uc.verifyIsolation(req.params.id);
    return r.ok ? r.value : sendDomainError(reply, r.error);
  });

  // --- Commands, approvals, audit -----------------------------------------
  type P = { Params: { id: string } };
  app.get<P>('/api/projects/:id/commands', async (req, reply) => {
    const r = await uc.listProjectCommands(req.params.id);
    return r.ok ? r.value : sendDomainError(reply, r.error);
  });
  app.get<P & { Querystring: { limit?: string } }>('/api/projects/:id/runs', async (req) =>
    uc.listRuns(req.params.id, Number(req.query.limit ?? 100) || 100),
  );
  app.get('/api/approvals', async () => uc.listPendingApprovals());
  app.post<P>('/api/approvals/:id', async (req, reply) => {
    const body = (req.body ?? {}) as { approve?: unknown; reason?: unknown };
    if (typeof body.approve !== 'boolean') return sendProblem(reply, 400, 'InvalidArguments', '"approve" must be true or false');
    const r = await uc.decideApproval(req.params.id, body.approve, typeof body.reason === 'string' ? body.reason : null);
    return r.ok ? r.value : sendDomainError(reply, r.error);
  });
  app.get('/api/channels', async () => opts.channels?.() ?? []);

  // --- Command requests (request_command) ------------------------------------
  app.get('/api/requests', async () => uc.listPendingRequests());
  app.get<P & { Querystring: { limit?: string } }>('/api/projects/:id/requests', async (req) =>
    uc.listRequests(req.params.id, Number(req.query.limit) || 50),
  );
  app.post<P>('/api/requests/:id', async (req, reply) => {
    const r = await uc.decideCommandRequest(req.params.id, req.body ?? {});
    return r.ok ? r.value : sendDomainError(reply, r.error);
  });
  app.delete<{ Params: { id: string; commandId: string } }>('/api/projects/:id/commands/:commandId', async (req, reply) => {
    const r = await uc.removeProjectCommand(req.params.id, req.params.commandId);
    return r.ok ? reply.code(204).send() : sendDomainError(reply, r.error);
  });
  app.put<P>('/api/projects/:id/claude-login', async (req, reply) => {
    const b = (req.body ?? {}) as { shared?: unknown };
    if (typeof b.shared !== 'boolean') return sendProblem(reply, 400, 'InvalidArguments', '"shared" must be true or false');
    const r = await uc.setSharedClaudeLogin(req.params.id, b.shared);
    return r.ok ? r.value : sendDomainError(reply, r.error);
  });

  app.put<P>('/api/projects/:id/git-auth', async (req, reply) => {
    const r = await uc.setGitAuth(req.params.id, req.body ?? {});
    return r.ok ? r.value : sendDomainError(reply, r.error);
  });
  app.post<P>('/api/projects/:id/git-auth/test', async (req, reply) => {
    const r = await uc.testGitAuth(req.params.id);
    return r.ok ? r.value : sendDomainError(reply, r.error);
  });

  // --- Project configuration (.hostbridge/project.json) ---------------------
  app.get<P>('/api/projects/:id/config', async (req, reply) => {
    const r = await uc.reviewConfig(req.params.id);
    return r.ok ? r.value : sendDomainError(reply, r.error);
  });
  app.post<P>('/api/projects/:id/config/accept', async (req, reply) => {
    const hash = (req.body as { hash?: unknown } | undefined)?.hash;
    const r = await uc.acceptDiskConfig(req.params.id, typeof hash === 'string' ? hash : null);
    return r.ok ? r.value : sendDomainError(reply, r.error);
  });
  app.post<P>('/api/projects/:id/config/revert', async (req, reply) => {
    const r = await uc.revertDiskConfig(req.params.id);
    return r.ok ? r.value : sendDomainError(reply, r.error);
  });
  // --- Palettes in a project (from a marketplace source, or one file) ------
  /** `{ sourceId, id, version }` for a marketplace palette, else a file: `{ palette }` or `{ url }`. */
  type PaletteChoice =
    | { kind: 'source'; sourceId: string; id: string; version: string }
    | { kind: 'file'; raw: unknown }
    | { kind: 'error'; error: string };
  const paletteChoice = async (body: unknown): Promise<PaletteChoice> => {
    const { sourceId, id, version } = (body ?? {}) as { sourceId?: unknown; id?: unknown; version?: unknown };
    if (typeof sourceId === 'string') {
      if (typeof id !== 'string' || typeof version !== 'string') return { kind: 'error', error: '"id" and "version" are required with "sourceId"' };
      return { kind: 'source', sourceId, id, version };
    }
    const input = await loadPaletteInput(body);
    return 'error' in input ? { kind: 'error', error: input.error } : { kind: 'file', raw: input.raw };
  };
  app.get<P>('/api/projects/:id/palettes', async (req, reply) => {
    const r = await uc.installedPalettes(req.params.id);
    return r.ok ? r.value : sendDomainError(reply, r.error);
  });
  app.get<P>('/api/projects/:id/catalog', async (req, reply) => {
    const r = await uc.browseCatalog(req.params.id);
    return r.ok ? r.value : sendDomainError(reply, r.error);
  });
  app.post<P>('/api/projects/:id/palettes/preview', async (req, reply) => {
    const c = await paletteChoice(req.body);
    if (c.kind === 'error') return sendProblem(reply, 400, 'InvalidArguments', c.error);
    const r = c.kind === 'source' ? await uc.previewFromSource(req.params.id, c.sourceId, c.id, c.version) : await uc.previewPaletteFile(req.params.id, c.raw);
    return r.ok ? r.value : sendDomainError(reply, r.error);
  });
  app.post<P>('/api/projects/:id/palettes', async (req, reply) => {
    const c = await paletteChoice(req.body);
    if (c.kind === 'error') return sendProblem(reply, 400, 'InvalidArguments', c.error);
    const r = c.kind === 'source' ? await uc.installFromSource(req.params.id, c.sourceId, c.id, c.version) : await uc.installPaletteFile(req.params.id, c.raw);
    return r.ok ? reply.code(201).send(r.value) : sendDomainError(reply, r.error);
  });
  app.delete<{ Params: { id: string; paletteId: string } }>('/api/projects/:id/palettes/:paletteId', async (req, reply) => {
    const r = await uc.uninstallPalette(req.params.id, req.params.paletteId);
    return r.ok ? r.value : sendDomainError(reply, r.error);
  });
  app.put<{ Params: { id: string; commandId: string } }>('/api/projects/:id/overrides/:commandId', async (req, reply) => {
    const r = await uc.setCommandOverride(req.params.id, req.params.commandId, (req.body as never) ?? null);
    return r.ok ? r.value : sendDomainError(reply, r.error);
  });
  app.put<P>('/api/projects/:id/mcp', async (req, reply) => {
    const commandTools = (req.body as { commandTools?: unknown } | undefined)?.commandTools;
    if (typeof commandTools !== 'boolean') return sendProblem(reply, 400, 'InvalidArguments', '"commandTools" must be a boolean');
    const r = await uc.setMcpOptions(req.params.id, { commandTools });
    return r.ok ? r.value : sendDomainError(reply, r.error);
  });
  app.get<P>('/api/projects/:id/export', async (req, reply) => {
    const r = await uc.exportProjectCommands(req.params.id);
    if (!r.ok) return sendDomainError(reply, r.error);
    return reply.header('content-disposition', `attachment; filename="${r.value.id}.hbpalette.json"`).send(r.value);
  });

  // --- Worktrees -------------------------------------------------------------
  type W = { Params: { id: string } };
  app.post<W>('/api/projects/:id/worktrees', async (req, reply) => {
    const body = req.body as { branch?: unknown; base?: unknown; mode?: unknown; sandbox?: unknown } | undefined;
    // `sandbox`: { kind: 'new', keep? } (the default) or { kind: 'existing', id }.
    const choice = body?.sandbox;
    let joinId: unknown;
    let keep: unknown;
    if (choice !== undefined && choice !== null) {
      const c = choice as { kind?: unknown; id?: unknown; keep?: unknown };
      if (typeof choice !== 'object' || (c.kind !== 'new' && c.kind !== 'existing')) {
        return sendProblem(reply, 400, 'InvalidArguments', '"sandbox" must be { kind: "new", keep? } or { kind: "existing", id }');
      }
      if (c.kind === 'existing') joinId = c.id ?? '';
      else keep = c.keep;
    }
    const r = await uc.createWorktree(req.params.id, body?.branch, body?.base, body?.mode, joinId, keep);
    return r.ok ? reply.code(202).send(r.value) : sendDomainError(reply, r.error);
  });

  // --- Sandboxes ---------------------------------------------------------------
  type SB = { Params: { id: string; sandboxId: string } };
  app.get<W>('/api/projects/:id/sandboxes', async (req, reply) => {
    const r = await uc.listSandboxes(req.params.id);
    return r.ok ? r.value : sendDomainError(reply, r.error);
  });
  app.post<W>('/api/projects/:id/sandboxes', async (req, reply) => {
    const r = await uc.createSandbox(req.params.id, (req.body ?? {}) as { mode?: unknown; keep?: unknown });
    return r.ok ? reply.code(202).send(r.value) : sendDomainError(reply, r.error);
  });
  app.get<SB>('/api/projects/:id/sandboxes/:sandboxId', async (req, reply) => {
    const r = await uc.getSandbox(req.params.id, req.params.sandboxId);
    return r.ok ? r.value : sendDomainError(reply, r.error);
  });
  app.delete<SB>('/api/projects/:id/sandboxes/:sandboxId', async (req, reply) => {
    const r = await uc.deleteSandbox(req.params.id, req.params.sandboxId);
    return r.ok ? r.value : sendDomainError(reply, r.error);
  });
  app.post<SB>('/api/projects/:id/sandboxes/:sandboxId/start', async (req, reply) => {
    const r = await uc.startSandboxById(req.params.id, req.params.sandboxId);
    return r.ok ? r.value : sendDomainError(reply, r.error);
  });
  app.post<SB>('/api/projects/:id/sandboxes/:sandboxId/stop', async (req, reply) => {
    const r = await uc.stopSandboxById(req.params.id, req.params.sandboxId);
    return r.ok ? r.value : sendDomainError(reply, r.error);
  });
  app.post<SB>('/api/projects/:id/sandboxes/:sandboxId/verify', async (req, reply) => {
    const r = await uc.verifySandbox(req.params.id, req.params.sandboxId);
    return r.ok ? r.value : sendDomainError(reply, r.error);
  });
  app.post<SB>('/api/projects/:id/sandboxes/:sandboxId/setup-shell', async (req, reply) => {
    const r = await uc.setupShell(req.params.id, req.params.sandboxId);
    return r.ok ? r.value : sendDomainError(reply, r.error);
  });
  // What an action would reach, read when the confirmation opens (and again when it is pressed).
  // Claude sessions are the daemon's to say: the core knows only commands and approvals.
  app.get<SB & { Querystring: { action?: string } }>('/api/projects/:id/sandboxes/:sandboxId/impact', async (req, reply) => {
    const r = await uc.sandboxImpact(req.params.id, req.params.sandboxId, req.query.action);
    if (!r.ok) return sendDomainError(reply, r.error);
    const sessions = new Map((opts.channels?.() ?? []).map((c) => [c.worktreeId, c.sessions]));
    return { ...r.value, worktrees: r.value.worktrees.map((w) => ({ ...w, claudeSessions: sessions.get(w.worktreeId) ?? 0 })) };
  });
  app.put<W>('/api/projects/:id/default-mode', async (req, reply) => {
    const r = await uc.setDefaultMode(req.params.id, (req.body as { mode?: unknown } | undefined)?.mode);
    return r.ok ? r.value : sendDomainError(reply, r.error);
  });
  // Host features: the panel's settings, and the same tools the agent has, started by the user.
  app.get<W>('/api/projects/:id/features', async (req, reply) => {
    const r = await uc.listFeatures(req.params.id);
    return r.ok ? r.value : sendDomainError(reply, r.error);
  });
  app.put<W>('/api/projects/:id/features', async (req, reply) => {
    const r = await uc.setFeatureSettings(req.params.id, req.body);
    return r.ok ? r.value : sendDomainError(reply, r.error);
  });
  app.post<{ Params: { id: string; tool: string } }>('/api/worktrees/:id/tools/:tool', async (req, reply) => {
    const r = await uc.runFeatureTool(req.params.id, req.params.tool, req.body ?? {});
    return r.ok ? r.value : sendDomainError(reply, r.error);
  });
  app.post<W>('/api/worktrees/:id/git/refresh', async (req, reply) => {
    const r = await uc.refreshWorktreeGit(req.params.id);
    return r.ok ? { git: r.value } : sendDomainError(reply, r.error);
  });
  app.get<W>('/api/worktrees/:id/pull-request', async (req, reply) => {
    const r = await uc.worktreePullRequest(req.params.id);
    return r.ok ? { pullRequest: r.value } : sendDomainError(reply, r.error);
  });
  // VS Code over SSH into an isolated sandbox (after checking the Mac's ssh config forwards nothing).
  app.get<W>('/api/worktrees/:id/remote-editor', async (req, reply) => {
    const r = await uc.remoteEditor(req.params.id);
    return r.ok ? r.value : sendDomainError(reply, r.error);
  });
  app.get<W>('/api/worktrees/:id/terminal', async (req, reply) => {
    const r = await uc.worktreeTerminal(req.params.id);
    return r.ok ? r.value : sendDomainError(reply, r.error);
  });
  app.get<W>('/api/projects/:id/branches', async (req, reply) => {
    const r = await uc.branchSuggestions(req.params.id);
    return r.ok ? r.value : sendDomainError(reply, r.error);
  });
  app.get<W>('/api/worktrees/:id/delete-preview', async (req, reply) => {
    const r = await uc.previewWorktreeDeletion(req.params.id);
    return r.ok ? r.value : sendDomainError(reply, r.error);
  });
  app.post<W>('/api/worktrees/:id/delete', async (req, reply) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const r = await uc.deleteWorktree(req.params.id, {
      deleteBranch: b.deleteBranch === true,
      deleteRemoteBranch: b.deleteRemoteBranch === true,
      discardChanges: b.discardChanges === true,
    });
    return r.ok ? r.value : sendDomainError(reply, r.error);
  });
  app.post<W>('/api/worktrees/:id/stop', async (req, reply) => {
    const r = await uc.stopSandbox(req.params.id);
    return r.ok ? r.value : sendDomainError(reply, r.error);
  });
  app.post<W>('/api/worktrees/:id/start', async (req, reply) => {
    const r = await uc.startSandbox(req.params.id);
    return r.ok ? r.value : sendDomainError(reply, r.error);
  });
  // For editors: by folder (local windows) or by ssh host (a VS Code window inside an isolated sandbox).
  app.get<{ Querystring: { path?: string; sshHost?: string; folder?: string } }>('/api/lookup', async (req, reply) => {
    const { path, sshHost, folder } = req.query;
    if (!path && !sshHost) return sendProblem(reply, 400, 'InvalidArguments', '"path" or "sshHost" is required');
    const r = sshHost ? await uc.findWorktreeBySshHost(sshHost, folder) : await uc.findWorktreeByPath(path ?? '');
    return r.ok ? r.value : sendDomainError(reply, r.error);
  });
  app.get('/api/reconcile', async () => uc.reconcile());

  // --- Host commands the user runs, and background commands ----------------
  app.post<{ Params: { id: string; commandId: string } }>('/api/worktrees/:id/commands/:commandId', async (req, reply) => {
    const args = (req.body as { args?: unknown } | undefined)?.args ?? {};
    if (typeof args !== 'object' || args === null || Array.isArray(args)) return sendProblem(reply, 400, 'InvalidArguments', '"args" must be an object');
    const r = await uc.runCommandAsUser(req.params.id, req.params.commandId, args as Record<string, unknown>);
    return r.ok ? r.value : sendDomainError(reply, r.error);
  });
  app.get<P>('/api/projects/:id/running', async (req) => uc.listProjectRunningCommands(req.params.id));
  type R = { Params: { runId: string } };
  app.get<R & { Querystring: { offset?: string; limit?: string } }>('/api/runs/:runId/output', async (req, reply) => {
    const offset = Number(req.query.offset ?? 0);
    const limit = Number(req.query.limit ?? 50_000);
    if (!Number.isInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1) return sendProblem(reply, 400, 'InvalidArguments', 'offset and limit must be positive integers');
    const r = await uc.runOutput(req.params.runId, offset, limit);
    return r.ok ? r.value : sendDomainError(reply, r.error);
  });
  app.post<R>('/api/runs/:runId/input', async (req, reply) => {
    const key = (req.body as { key?: unknown } | undefined)?.key;
    if (typeof key !== 'string') return sendProblem(reply, 400, 'InvalidArguments', '"key" is required');
    const r = await uc.sendCommandInput(null, req.params.runId, key);
    return r.ok ? r.value : sendDomainError(reply, r.error);
  });
  app.post<R>('/api/runs/:runId/stop', async (req, reply) => {
    const r = await uc.stopCommand(null, req.params.runId);
    return r.ok ? r.value : sendDomainError(reply, r.error);
  });

  // --- Marketplace ---------------------------------------------------------
  type S = { Params: { id: string } };
  app.get('/api/marketplace/sources', async () => uc.listSources());
  app.post('/api/marketplace/sources', async (req, reply) => {
    const r = await uc.addSource(req.body ?? {});
    return r.ok ? reply.code(201).send(r.value) : sendDomainError(reply, r.error);
  });
  app.delete<S>('/api/marketplace/sources/:id', async (req, reply) => {
    const r = await uc.removeSource(req.params.id);
    return r.ok ? reply.code(204).send() : sendDomainError(reply, r.error);
  });
  app.post<S>('/api/marketplace/sources/:id/refresh', async (req, reply) => {
    const r = await uc.refreshSource(req.params.id);
    return r.ok ? r.value : sendDomainError(reply, r.error);
  });
  app.put<S>('/api/marketplace/sources/:id/enabled', async (req, reply) => {
    const enabled = (req.body as { enabled?: unknown } | undefined)?.enabled;
    if (typeof enabled !== 'boolean') return sendProblem(reply, 400, 'InvalidArguments', '"enabled" must be a boolean');
    const r = await uc.setSourceEnabled(req.params.id, enabled);
    return r.ok ? r.value : sendDomainError(reply, r.error);
  });
  app.get<S>('/api/projects/:id/updates', async (req, reply) => {
    const r = await uc.paletteUpdates(req.params.id);
    return r.ok ? r.value : sendDomainError(reply, r.error);
  });

  app.post('/api/host/pick-folder', async () => ({ path: await uc.pickFolder() }));

  // --- Claude login (shared by every sandbox; the secret never comes back) ---
  app.get('/api/settings/claude', async () => uc.getClaudeSettings());
  app.put('/api/settings/claude', async (req, reply) => {
    const r = await uc.setClaudeSettings(req.body ?? {});
    return r.ok ? r.value : sendDomainError(reply, r.error);
  });
  app.get('/api/settings/claude-login', async () => uc.getClaudeLogin());
  app.put('/api/settings/claude-login', async (req, reply) => {
    const r = await uc.setClaudeLogin(req.body ?? {});
    return r.ok ? r.value : sendDomainError(reply, r.error);
  });
  app.delete('/api/settings/claude-login', async (_req, reply) => {
    await uc.clearClaudeLogin();
    return reply.code(204).send();
  });
  const signIn = opts.signIn;
  const idle = { state: 'idle', url: null, needsCode: false, error: null, startedAt: null };
  app.get('/api/settings/claude-login/sign-in', async () => signIn?.status() ?? idle);
  app.post('/api/settings/claude-login/sign-in', async (_req, reply) => {
    if (!signIn) return sendProblem(reply, 501, 'NotSupported', 'Sign-in is not available in this daemon');
    return signIn.start();
  });
  app.post('/api/settings/claude-login/sign-in/code', async (req, reply) => {
    const b = (req.body ?? {}) as { code?: unknown };
    if (!signIn) return sendProblem(reply, 501, 'NotSupported', 'Sign-in is not available in this daemon');
    if (typeof b.code !== 'string') return sendProblem(reply, 400, 'InvalidArguments', '"code" is required');
    return signIn.submitCode(b.code);
  });
  app.delete('/api/settings/claude-login/sign-in', async () => signIn?.cancel() ?? idle);

  app.get('/api/events', (req, reply) => {
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
      'x-hostbridge-api-version': String(API_VERSION),
    });
    res.write(': connected\n\n');
    const send = (event: DomainEvent) => res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    const unsubscribe = opts.events.subscribe(send);
    const heartbeat = setInterval(() => res.write(': ping\n\n'), 25_000);
    req.raw.on('close', () => {
      clearInterval(heartbeat);
      unsubscribe();
    });
  });

  app.all('/api/*', async (_req, reply) => sendProblem(reply, 404, 'NotFound', 'No such API route'));

  // --- Web UI ------------------------------------------------------------
  const index = opts.webRoot ? join(opts.webRoot, 'index.html') : undefined;
  if (opts.webRoot && index && existsSync(index)) {
    await app.register(fastifyStatic, { root: opts.webRoot, index: false, wildcard: false });
    const page = async (_req: unknown, reply: import('fastify').FastifyReply) =>
      reply.header('set-cookie', sessionCookie(opts.security.sessionToken)).sendFile('index.html');
    app.get('/', page);
    app.setNotFoundHandler((req, reply) =>
      req.method === 'GET' && !req.url.startsWith('/api/')
        ? page(req, reply)
        : sendProblem(reply, 404, 'NotFound', 'Not found'),
    );
  } else {
    app.get('/', async (_req, reply) =>
      reply
        .header('set-cookie', sessionCookie(opts.security.sessionToken))
        .type('text/plain')
        .send('HostBridge daemon is running. The web UI is not built: run `pnpm build`, or `pnpm dev:web` for development.\n'),
    );
  }

  return app;
}
