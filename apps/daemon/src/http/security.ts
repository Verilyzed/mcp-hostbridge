import { timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { sendProblem } from './errors';

export const SESSION_COOKIE = 'hb_session';

export interface SecurityOptions {
  sessionToken: string;
  /** Exact `Host` header values allowed, e.g. `127.0.0.1:7420`. */
  allowedHosts: string[];
  /** Exact `Origin` values allowed, e.g. `http://127.0.0.1:7420`. */
  allowedOrigins: string[];
}

/**
 * Protects the local daemon from websites in the user's browser:
 * - Host check blocks DNS rebinding.
 * - Origin check blocks cross-site requests.
 * - /api needs the session token (Bearer header for CLI/VS Code, SameSite=Strict
 *   cookie for the web UI); cookie-authenticated writes must carry a matching Origin.
 */
export function registerSecurity(app: FastifyInstance, opts: SecurityOptions) {
  app.addHook('onRequest', async (req, reply) => {
    const host = req.headers.host ?? '';
    if (!opts.allowedHosts.includes(host)) {
      return sendProblem(reply, 403, 'ForbiddenHost', 'Requests must address the daemon by 127.0.0.1 or localhost');
    }
    const origin = req.headers.origin;
    if (origin !== undefined && !opts.allowedOrigins.includes(origin)) {
      return sendProblem(reply, 403, 'ForbiddenOrigin', 'Cross-origin requests are not allowed');
    }
    if (!req.url.startsWith('/api/')) return;

    const auth = authenticate(req, opts.sessionToken);
    if (auth === null) {
      return sendProblem(reply, 401, 'Unauthorized', 'Missing or invalid session token');
    }
    const unsafe = req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS';
    if (auth === 'cookie' && unsafe && origin === undefined) {
      return sendProblem(reply, 403, 'ForbiddenOrigin', 'Browser writes must send an Origin header');
    }
  });
}

function authenticate(req: FastifyRequest, token: string): 'bearer' | 'cookie' | null {
  const header = req.headers.authorization;
  if (header?.startsWith('Bearer ') && safeEqual(header.slice(7), token)) return 'bearer';
  const cookie = readCookie(req.headers.cookie, SESSION_COOKIE);
  if (cookie && safeEqual(cookie, token)) return 'cookie';
  return null;
}

export function sessionCookie(token: string): string {
  return `${SESSION_COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/`;
}

function readCookie(header: string | undefined, name: string): string | undefined {
  for (const part of header?.split(';') ?? []) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return v.join('=');
  }
  return undefined;
}

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
