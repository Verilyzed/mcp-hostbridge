import type { DomainError, DomainErrorCode } from '@hostbridge/core';
import type { FastifyReply } from 'fastify';

const STATUS: Record<DomainErrorCode, number> = {
  InvalidArguments: 400,
  FolderNotFound: 422,
  FolderNotAllowed: 422,
  ProjectAlreadyExists: 409,
  ProjectNotFound: 404,
  WorktreeNotFound: 404,
  WorktreeBusy: 409,
  ProviderUnavailable: 503,
  ProviderNotIsolating: 422,
  SandboxNotRunning: 409,
  SandboxStepFailed: 502,
  IsolationViolated: 409,
};

/** The single DomainError -> HTTP mapping (RFC 9457 problem details). */
export function sendDomainError(reply: FastifyReply, error: DomainError) {
  const { code, message, ...extra } = error;
  const status = STATUS[code];
  return reply
    .code(status)
    .type('application/problem+json')
    .send({ type: `urn:hostbridge:error:${code}`, title: code, status, detail: message, ...extra });
}

export function sendProblem(reply: FastifyReply, status: number, title: string, detail: string, extra = {}) {
  return reply
    .code(status)
    .type('application/problem+json')
    .send({ type: `urn:hostbridge:error:${title}`, title, status, detail, ...extra });
}
