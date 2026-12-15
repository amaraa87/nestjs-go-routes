import {
  BadRequestException,
  InternalServerErrorException,
  Logger,
  PayloadTooLargeException,
} from '@nestjs/common';
import { validateHeaderValue } from 'node:http';
import {
  GoBadResponseException,
  GoCallAbortedException,
  GoTimeoutException,
  GoUnavailableException,
} from './errors.js';
import { ResponseTooLargeError, type GoProcess, type RawResponse } from './go-process.js';
import { assertHandlerId, handlerKey, type GoMethod } from './handler-id.js';
import { assertForwardable, positive, type ResolvedOptions } from './options.js';
import { ERROR_HEADER, decodeResponseMeta } from './protocol.js';
import type { Supervisor } from './supervisor.js';

export interface GoInvocation {
  /** Handler ID: the folder of `route.go` below the Go routes directory. */
  handler: string;
  method: GoMethod | 'HEAD';
  /** Path and query that Go sees as `r.URL`. Default `/` followed by the handler ID. */
  url?: string;
  /** Values for `r.PathValue(name)`. */
  params?: Record<string, string>;
  /** `Content-Type` is always `application/json` if there is a body. */
  headers?: Record<string, string | string[]>;
  /** Serialized to JSON. Leave it out to send no body. */
  body?: unknown;
  /** UTF-8 encoded JSON to send as it is, instead of `body`. Keeps integers above 2^53. */
  rawBody?: Buffer;
  /** Serialized to JSON for the `X-Nest-Identity` header. */
  identity?: unknown;
  /** Cancels the call, and the context of the Go request. */
  signal?: AbortSignal;
  /** Overrides the deadline of the module. */
  timeoutMs?: number;
}

export class GoResponse {
  constructor(
    readonly status: number,
    /** False if the handler left the status to its default. */
    readonly hasExplicitStatus: boolean,
    /** Accepted headers, with lowercase names. */
    readonly headers: Readonly<Record<string, string[]>>,
    /** The body exactly as Go wrote it, or '' if there is none. */
    readonly text: string,
  ) {}

  /** Parses the body. Integers above 2^53 lose precision here, but not in `text`. */
  json<T = unknown>(): T {
    return JSON.parse(this.text) as T;
  }
}

/**
 * Calls Go handlers. `@GoHandler()` uses it for whole routes. Inject it to call
 * Go from an ordinary method, for example after a DTO was validated.
 */
export class GoClient {
  private readonly logger = new Logger('GoRoutes');

  constructor(
    private readonly options: ResolvedOptions,
    private readonly supervisor: Supervisor,
  ) {}

  /** Whether a Go process is up. Use it in a readiness check. */
  isReady(): boolean {
    return this.supervisor.current !== undefined;
  }

  /**
   * Resolves for every status that the handler chose, including 4xx and 5xx.
   * Throws an HttpException if the bridge failed: see errors.ts.
   */
  async invoke(call: GoInvocation): Promise<GoResponse> {
    assertHandlerId(call.handler);
    const method = call.method === 'HEAD' ? 'GET' : call.method;
    const process = this.supervisor.current;
    if (!process) throw new GoUnavailableException();
    const key = handlerKey(method, call.handler);
    if (!process.handlers.has(key)) {
      throw new Error(`The Go executable has no handler "${key}".`);
    }
    if (method === 'GET' && (call.body !== undefined || call.rawBody)) {
      throw new Error('A GET call cannot have a body.');
    }

    const headers: Record<string, string[]> = {};
    for (const [name, value] of Object.entries(call.headers ?? {})) {
      assertForwardable(name);
      headers[name.toLowerCase()] = [value].flat();
    }
    let body = call.rawBody;
    if (!body && call.body !== undefined) body = Buffer.from(JSON.stringify(call.body));
    if (body) {
      headers['content-type'] = ['application/json'];
    }
    body ??= Buffer.alloc(0);
    if (body.length > this.options.maxRequestBytes) throw new PayloadTooLargeException();

    const timeoutMs = positive('timeoutMs', call.timeoutMs, this.options.timeoutMs);
    const raw = await this.send(process, call, headers, body, timeoutMs);
    return this.decode(raw, key);
  }

  private async send(
    process: GoProcess,
    call: GoInvocation,
    headers: Record<string, string[]>,
    body: Buffer,
    timeoutMs: number,
  ): Promise<RawResponse> {
    // One controller stays armed until the whole body has arrived.
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    const onAbort = () => controller.abort();
    call.signal?.addEventListener('abort', onAbort, { once: true });
    if (call.signal?.aborted) controller.abort();
    try {
      return await process.send(
        {
          id: call.handler,
          method: call.method,
          url: call.url ?? `/${call.handler}`,
          params: call.params ?? {},
          headers,
          identity: call.identity ?? null,
          timeoutMs,
        },
        body,
        controller.signal,
      );
    } catch (err) {
      if (timedOut) throw new GoTimeoutException();
      if (controller.signal.aborted) throw new GoCallAbortedException();
      const { code = '', message } = err as NodeJS.ErrnoException;
      this.logger.error(`Call to Go handler "${call.handler}" failed: ${code || message}`);
      // HPE_* are parse errors: something answered, but not in valid HTTP.
      if (err instanceof ResponseTooLargeError || code.startsWith('HPE_')) {
        throw new GoBadResponseException();
      }
      throw new GoUnavailableException();
    } finally {
      clearTimeout(timer);
      call.signal?.removeEventListener('abort', onAbort);
    }
  }

  private decode(raw: RawResponse, key: string): GoResponse {
    const failure = raw.headers[ERROR_HEADER];
    if (failure !== undefined) {
      this.logger.error(`Go handler "${key}" failed: ${String(failure)}`);
      switch (failure) {
        case 'panic':
          throw new InternalServerErrorException();
        case 'bad_request':
          throw new BadRequestException();
        case 'request_too_large':
          throw new PayloadTooLargeException();
        default:
          throw new GoBadResponseException();
      }
    }
    const meta = raw.status === 200 ? decodeResponseMeta(raw.headers['x-bridge-meta']) : undefined;
    if (!meta) {
      this.logger.error(`Go handler "${key}" sent a malformed bridge response`);
      throw new GoBadResponseException();
    }
    const headers: Record<string, string[]> = {};
    for (const [name, values] of Object.entries(meta.headers)) {
      const lower = name.toLowerCase();
      if (!this.options.responseHeaders.has(lower)) continue;
      try {
        values.forEach((value) => validateHeaderValue(lower, value));
      } catch {
        this.logger.error(`Go handler "${key}" set an invalid value for the header "${lower}"`);
        throw new GoBadResponseException();
      }
      headers[lower] = values;
    }
    return new GoResponse(meta.status, meta.explicit, headers, raw.body.toString('utf8'));
  }
}
