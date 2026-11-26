import { existsSync } from 'node:fs';
import { join } from 'node:path';
import fastifyStatic from '@fastify/static';
import { API_VERSION, type DomainEvent, type EventBus, type UseCases } from '@hostbridge/core';
import Fastify, { type FastifyBaseLogger } from 'fastify';
import { sendDomainError, sendProblem } from './errors';
import { registerSecurity, type SecurityOptions, sessionCookie } from './security';

export interface AppOptions {
  useCases: UseCases;
  events: EventBus;
  security: SecurityOptions;
  /** Built web UI (apps/web/dist); served at / when present. */
  webRoot?: string;
  logger?: FastifyBaseLogger;
}

/** REST + SSE adapter. Handlers only parse input, call a use case and map the result. */
export async function buildApp(opts: AppOptions) {
  const app = Fastify({
    ...(opts.logger ? { loggerInstance: opts.logger } : { logger: false }),
    genReqId: () => `req_${Math.random().toString(36).slice(2, 10)}`,
    bodyLimit: 64 * 1024,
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

  app.post('/api/host/pick-folder', async () => ({ path: await uc.pickFolder() }));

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
