import type { ExecutionContext, InjectionToken, ModuleMetadata } from '@nestjs/common';
import { validateHeaderName } from 'node:http';
import { resolve } from 'node:path';
import { IDENTITY_HEADER } from './protocol.js';

export const GO_ROUTES_OPTIONS = Symbol('GO_ROUTES_OPTIONS');

export interface GoRoutesOptions {
  /** Path of the executable made by `nestjs-go-routes build`, relative to `process.cwd()`. */
  binary: string;
  /**
   * Whether the application must not start without a working Go process. With
   * `false` it starts anyway: its Go routes answer 503 until a later try succeeds.
   * Default `true`.
   */
  required?: boolean;
  /** Deadline for one Go call, in milliseconds. Default 5000. */
  timeoutMs?: number;
  /** How long the executable may take to report that it is ready. Default 10000. */
  startupTimeoutMs?: number;
  /** How long running handlers may take to finish on shutdown. Default 5000. */
  shutdownGraceMs?: number;
  /** Larger request bodies are rejected with 413. Default 1 MiB. */
  maxRequestBytes?: number;
  /** Larger Go responses are rejected with 502. Default 4 MiB. */
  maxResponseBytes?: number;
  /**
   * Calls that Go runs at the same time. Further calls wait their turn. A handler
   * that keeps running after its deadline still counts. Default 128.
   */
  maxConcurrentCalls?: number;
  /** Calls that may wait for a place. Further calls are rejected with 503. Default 1024. */
  maxQueuedCalls?: number;
  /**
   * Bytes that waiting calls may hold together. A call that would exceed this is
   * rejected with 503, unless no other call waits. Default 64 MiB.
   */
  maxQueuedBytes?: number;
  /**
   * Send the bytes the client sent instead of serializing the body that Nest
   * parsed. It keeps integers above 2^53 intact, but changes that middleware
   * made to `req.body` are lost. Needs `NestFactory.create(App, { rawBody: true })`.
   */
  forwardRawBody?: boolean;
  /** Request headers forwarded to Go besides the defaults. */
  forwardRequestHeaders?: string[];
  /** Response headers accepted from Go besides the defaults. */
  forwardResponseHeaders?: string[];
  /**
   * Returns what Go should know about the caller. It runs after the guards and
   * may be async.
   * The result is serialized to JSON in the `X-Nest-Identity` header of the Go
   * request, which a client cannot set.
   * It applies to `@GoHandler()` routes. Calls to `GoClient.invoke()` pass their own.
   */
  identity?: (context: ExecutionContext) => unknown;
  /**
   * Restarts after a crash, with exponential backoff. After `maxAttempts` failures
   * in a row (default 5) it tries again every `retryAfterMs` (default 60000), or
   * gives up with `retryAfterMs: false`. `restart: false` disables restarts.
   */
  restart?:
    false | { maxAttempts?: number; initialDelayMs?: number; retryAfterMs?: number | false };
  /** Development only: swap in a new process when the executable is replaced. */
  watch?: boolean;
  /** Environment of the Go process. Default `process.env`. */
  env?: NodeJS.ProcessEnv;
}

export interface GoRoutesAsyncOptions extends Pick<ModuleMetadata, 'imports'> {
  useFactory: (...args: any[]) => GoRoutesOptions | Promise<GoRoutesOptions>;
  inject?: InjectionToken[];
}

export interface ResolvedOptions {
  binary: string;
  required: boolean;
  timeoutMs: number;
  startupTimeoutMs: number;
  shutdownGraceMs: number;
  maxRequestBytes: number;
  maxResponseBytes: number;
  maxConcurrentCalls: number;
  maxQueuedCalls: number;
  maxQueuedBytes: number;
  forwardRawBody: boolean;
  requestHeaders: readonly string[];
  responseHeaders: ReadonlySet<string>;
  identity?: (context: ExecutionContext) => unknown;
  restart: false | { maxAttempts: number; initialDelayMs: number; retryAfterMs: number | false };
  watch: boolean;
  env: NodeJS.ProcessEnv;
}

// Neither list has credentials or cookies: forwarding those is opt-in.
// Content-Type is not listed because the bridge sets it itself.
const DEFAULT_REQUEST_HEADERS = [
  'accept',
  'accept-language',
  'traceparent',
  'tracestate',
  'x-request-id',
];
const DEFAULT_RESPONSE_HEADERS = [
  'cache-control',
  'content-disposition',
  'content-language',
  'content-type',
  'etag',
  'expires',
  'last-modified',
  'location',
  'retry-after',
  'vary',
];

// Headers that describe one connection or one encoding of the body.
const NEVER_FORWARDED = new Set([
  'connection',
  'content-encoding',
  'content-length',
  'expect',
  'host',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  IDENTITY_HEADER,
]);

export function assertForwardable(name: string): void {
  validateHeaderName(name);
  if (NEVER_FORWARDED.has(name.toLowerCase())) {
    throw new Error(`The header "${name}" cannot be forwarded between Nest and Go.`);
  }
}

function headerList(defaults: string[], extra: string[] = []): string[] {
  extra.forEach(assertForwardable);
  return [...new Set([...defaults, ...extra.map((h) => h.toLowerCase())])];
}

/** The longest delay of a Node timer. A longer one would fire at once. */
export const MAX_DELAY_MS = 2 ** 31 - 1;

export function positive(name: string, value: number | undefined, fallback: number): number {
  const result = value ?? fallback;
  if (!Number.isInteger(result) || result < 1 || result > MAX_DELAY_MS) {
    throw new Error(`The option "${name}" must be a positive integer, got ${value}.`);
  }
  return result;
}

// The type makes the compiler ask for every option here.
const OPTION_NAMES: Record<keyof GoRoutesOptions, true> = {
  binary: true,
  required: true,
  timeoutMs: true,
  startupTimeoutMs: true,
  shutdownGraceMs: true,
  maxRequestBytes: true,
  maxResponseBytes: true,
  maxConcurrentCalls: true,
  maxQueuedCalls: true,
  maxQueuedBytes: true,
  forwardRawBody: true,
  forwardRequestHeaders: true,
  forwardResponseHeaders: true,
  identity: true,
  restart: true,
  watch: true,
  env: true,
};

export function resolveOptions(options: GoRoutesOptions): ResolvedOptions {
  if (!options?.binary) {
    throw new Error('GoRoutesModule needs the option "binary", for example "./dist/go-routes".');
  }
  // TypeScript does not check what a factory returns for names it does not know.
  for (const name of Object.keys(options)) {
    if (!Object.hasOwn(OPTION_NAMES, name)) {
      throw new Error(`GoRoutesModule has no option "${name}".`);
    }
  }
  const restart = options.restart ?? {};
  return {
    binary: resolve(options.binary),
    required: options.required ?? true,
    timeoutMs: positive('timeoutMs', options.timeoutMs, 5_000),
    startupTimeoutMs: positive('startupTimeoutMs', options.startupTimeoutMs, 10_000),
    shutdownGraceMs: positive('shutdownGraceMs', options.shutdownGraceMs, 5_000),
    maxRequestBytes: positive('maxRequestBytes', options.maxRequestBytes, 1024 * 1024),
    maxResponseBytes: positive('maxResponseBytes', options.maxResponseBytes, 4 * 1024 * 1024),
    maxConcurrentCalls: positive('maxConcurrentCalls', options.maxConcurrentCalls, 128),
    maxQueuedCalls: positive('maxQueuedCalls', options.maxQueuedCalls, 1024),
    maxQueuedBytes: positive('maxQueuedBytes', options.maxQueuedBytes, 64 * 1024 * 1024),
    forwardRawBody: options.forwardRawBody ?? false,
    requestHeaders: headerList(DEFAULT_REQUEST_HEADERS, options.forwardRequestHeaders),
    responseHeaders: new Set(headerList(DEFAULT_RESPONSE_HEADERS, options.forwardResponseHeaders)),
    identity: options.identity,
    restart: restart && {
      maxAttempts: positive('restart.maxAttempts', restart.maxAttempts, 5),
      initialDelayMs: positive('restart.initialDelayMs', restart.initialDelayMs, 200),
      retryAfterMs:
        restart.retryAfterMs !== false &&
        positive('restart.retryAfterMs', restart.retryAfterMs, 60_000),
    },
    watch: options.watch ?? false,
    env: options.env ?? process.env,
  };
}
