/**
 * The Node.js half of the wire contract in docs/architecture.md. Keep in step
 * with internal/bridge/server.go.
 */
export const PROTOCOL_VERSION = 1;
export const INVOKE_PATH = '/invoke';
export const CAPABILITY_HEADER = 'x-bridge-capability';
export const META_HEADER = 'x-bridge-meta';
export const ERROR_HEADER = 'x-bridge-error';
/** Set on the request a Go handler sees, from `GoRoutesOptions.identity`. */
export const IDENTITY_HEADER = 'x-nest-identity';

export interface StartConfig {
  protocol: number;
  capability: string;
  maxRequestBytes: number;
  maxResponseBytes: number;
  shutdownGraceMs: number;
}

export interface ReadyMessage {
  protocol: number;
  port: number;
  handlers: string[];
}

export interface RequestMeta {
  id: string;
  method: string;
  url: string;
  params: Record<string, string>;
  headers: Record<string, string[]>;
  identity: unknown;
  timeoutMs: number;
}

export interface ResponseMeta {
  status: number;
  /** Whether the handler called WriteHeader, rather than defaulting to 200. */
  explicit: boolean;
  headers: Record<string, string[]>;
}

export const encodeMeta = (meta: RequestMeta): string =>
  Buffer.from(JSON.stringify(meta)).toString('base64url');

/** Returns undefined for anything that is not a well-formed ResponseMeta. */
export function decodeResponseMeta(value: unknown): ResponseMeta | undefined {
  if (typeof value !== 'string') return undefined;
  try {
    const meta = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as ResponseMeta;
    const valid =
      Number.isInteger(meta.status) &&
      meta.status >= 200 &&
      meta.status <= 999 &&
      typeof meta.explicit === 'boolean' &&
      typeof meta.headers === 'object' &&
      meta.headers !== null &&
      Object.values(meta.headers).every(
        (v) => Array.isArray(v) && v.every((s) => typeof s === 'string'),
      );
    return valid ? meta : undefined;
  } catch {
    return undefined;
  }
}

/** Returns undefined for anything that is not a well-formed ReadyMessage. */
export function parseReady(line: string): ReadyMessage | undefined {
  try {
    const msg = JSON.parse(line) as ReadyMessage;
    const valid =
      Number.isInteger(msg.protocol) &&
      Number.isInteger(msg.port) &&
      msg.port > 0 &&
      msg.port < 65536 &&
      Array.isArray(msg.handlers) &&
      msg.handlers.every((h) => typeof h === 'string');
    return valid ? msg : undefined;
  } catch {
    return undefined;
  }
}
