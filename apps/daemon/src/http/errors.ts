import type { DomainError, DomainErrorCode } from '@hostbridge/core';
import type { FastifyReply } from 'fastify';

const STATUS: Record<DomainErrorCode, number> = {
  InvalidArguments: 400,
  FolderNotFound: 422,
  FolderNotAllowed: 422,
  ProjectAlreadyExists: 409,
  ProjectNotFound: 404,
  WorktreeNotFound: 404,
  SandboxNotFound: 404,
  SandboxBusy: 409,
  SandboxInUse: 409,
  WorktreeBusy: 409,
  ProviderUnavailable: 503,
  ProviderNotIsolating: 422,
  SandboxNotRunning: 409,
  SandboxStepFailed: 502,
  IsolationViolated: 409,
  CommandNotAllowed: 403,
  ApprovalDenied: 403,
  ApprovalNotFound: 404,
  RunNotFound: 404,
  PaletteInvalid: 422,
  PaletteNotFound: 404,
  PaletteInUse: 409,
  ConfigInvalid: 422,
  ConfigChanged: 409,
  ConfigUnsafe: 409,
  NotAGitRepository: 422,
  WorktreeDirty: 409,
  WorktreeInUse: 409,
  SourceInvalid: 422,
  SourceNotFound: 404,
  RequestNotFound: 404,
  RequestLimit: 429,
  PushRejected: 409,
  FeatureUnavailable: 409,
  EditorUnavailable: 409,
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
