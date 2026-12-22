import {
  BadRequestException,
  Inject,
  Injectable,
  InternalServerErrorException,
  Logger,
  SetMetadata,
  UnsupportedMediaTypeException,
  UseInterceptors,
  applyDecorators,
  type CallHandler,
  type ExecutionContext,
  type NestInterceptor,
} from '@nestjs/common';
import { HttpAdapterHost, Reflector } from '@nestjs/core';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ServerHttp2Stream } from 'node:http2';
import { of, type Observable } from 'rxjs';
import { GoBadResponseException, GoCallAbortedException, GoTimeoutException } from './errors.js';
import { GoClient } from './go-client.js';
import { assertHandlerId, type GoMethod } from './handler-id.js';
import { GO_ROUTES_OPTIONS, type ResolvedOptions } from './options.js';

export const GO_HANDLER_METADATA = 'nestjs-go-routes:handler';

/**
 * What the interceptor reads from a request, on top of Node's own type. Express
 * extends the objects of Node.js, and Fastify wraps them and has them as `raw`.
 */
interface HttpRequest extends IncomingMessage {
  raw?: IncomingMessage & { stream?: ServerHttp2Stream };
  originalUrl?: string;
  params?: Record<string, string | string[]>;
  body?: unknown;
  rawBody?: Buffer;
}
interface HttpResponse extends ServerResponse {
  raw?: ServerResponse;
}

/** Answers a route from Go instead of from its controller method. */
@Injectable()
export class GoHandlerInterceptor implements NestInterceptor {
  private readonly logger = new Logger('GoRoutes');

  constructor(
    @Inject(GoClient) private readonly client: GoClient,
    @Inject(GO_ROUTES_OPTIONS) private readonly options: ResolvedOptions,
    @Inject(Reflector) private readonly reflector: Reflector,
    @Inject(HttpAdapterHost) private readonly adapterHost: HttpAdapterHost,
  ) {}

  async intercept(context: ExecutionContext, _next: CallHandler): Promise<Observable<unknown>> {
    if (context.getType() !== 'http') {
      throw new InternalServerErrorException('@GoHandler() only works on HTTP routes');
    }
    const handler = this.reflector.get<string>(GO_HANDLER_METADATA, context.getHandler());
    const req = context.switchToHttp().getRequest<HttpRequest>();
    const res = context.switchToHttp().getResponse<HttpResponse>();
    const rawResponse = res.raw ?? res;

    const disconnected = new AbortController();
    const onClose = () => {
      // Not `writableFinished`, which HTTP/2 also sets when the client cancels.
      if (!rawResponse.writableEnded) disconnected.abort();
    };
    rawResponse.once('close', onClose);
    // The client may have left while the guards ran.
    if (rawResponse.destroyed || req.socket.destroyed) disconnected.abort();

    try {
      const deadline = performance.now() + this.options.timeoutMs;
      const body = readBody(req, this.options.forwardRawBody);
      const identity = await this.identify(context, handler, disconnected.signal);
      const timeoutMs = Math.ceil(deadline - performance.now());
      if (timeoutMs <= 0) throw this.identityTooLate(handler);
      const result = await this.client.invoke({
        handler,
        method: req.method as GoMethod | 'HEAD',
        url: req.originalUrl ?? req.url,
        params: flattenParams(req.params),
        headers: this.pickHeaders(req),
        ...body,
        identity,
        signal: disconnected.signal,
        timeoutMs,
      });
      const adapter = this.adapterHost.httpAdapter;
      // Before the headers, which the answer to a failure would keep.
      if (result.status > 599 && adapter.getType() === 'fastify') {
        this.logger.error(
          `Go handler "${handler}" set status ${result.status}, over Fastify's 599`,
        );
        throw new GoBadResponseException();
      }
      for (const [name, values] of Object.entries(result.headers)) {
        let value: string | string[] = values;
        if (name === 'set-cookie' || name === 'vary') {
          // Keep the cookies of guards and middleware, and "Vary: Origin" of CORS.
          value = [res.getHeader(name) ?? [], values].flat().map(String);
          if (name === 'vary') value = value.join(', ');
          // Fastify adds to the cookies it has, which are in the value already.
          res.removeHeader(name);
        } else if (values.length === 1) {
          value = values[0] as string;
        }
        adapter.setHeader(res, name, value as string);
      }
      // Otherwise keep what Nest has set: @HttpCode(), or 201 for POST.
      if (result.hasExplicitStatus) adapter.status(res, result.status);
      // Nest sends a string as it is, so the bytes from Go are not re-encoded.
      return of(result.text === '' ? undefined : result.text);
    } finally {
      rawResponse.off('close', onClose);
    }
  }

  /**
   * Waits for the `identity` option no longer than for the whole call. What it
   * returns after that is ignored.
   */
  private async identify(
    context: ExecutionContext,
    handler: string,
    disconnected: AbortSignal,
  ): Promise<unknown> {
    if (disconnected.aborted) throw new GoCallAbortedException();
    const identity = this.options.identity?.(context);
    if (typeof (identity as PromiseLike<unknown> | undefined)?.then !== 'function') return identity;
    let timer: NodeJS.Timeout | undefined;
    let onAbort = () => {};
    try {
      return await Promise.race([
        identity,
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(this.identityTooLate(handler)), this.options.timeoutMs);
          onAbort = () => reject(new GoCallAbortedException());
          disconnected.addEventListener('abort', onAbort, { once: true });
        }),
      ]);
    } finally {
      clearTimeout(timer);
      disconnected.removeEventListener('abort', onAbort);
    }
  }

  private identityTooLate(handler: string): Error {
    this.logger.error(`The identity for Go handler "${handler}" took too long`);
    return new GoTimeoutException();
  }

  private pickHeaders(req: HttpRequest): Record<string, string | string[]> {
    const picked: Record<string, string | string[]> = {};
    for (const name of this.options.requestHeaders) {
      const value = req.headers[name];
      if (value !== undefined) picked[name] = value;
    }
    return picked;
  }
}

/**
 * Answers this route with the Go handler in `<routes>/<id>/route.go`. Guards,
 * middleware and interceptors of the application and controller still run. The
 * method body does not, so make it throw.
 */
export function GoHandler(id: string): MethodDecorator {
  assertHandlerId(id);
  return applyDecorators(
    SetMetadata(GO_HANDLER_METADATA, id),
    UseInterceptors(GoHandlerInterceptor),
  ) as MethodDecorator;
}

const UTF8_JSON = /^application\/json\s*(;\s*charset=("utf-8"|utf-8)\s*)?$/;
const BYTE_ORDER_MARK = Buffer.from([0xef, 0xbb, 0xbf]);

/** Express gives wildcard parameters as arrays of path segments. */
function flattenParams(params: HttpRequest['params']): Record<string, string> {
  return Object.fromEntries(
    Object.entries(params ?? {})
      .filter(([, value]) => value !== undefined)
      .map(([name, value]) => [name, Array.isArray(value) ? value.join('/') : value]),
  );
}

/**
 * Takes the JSON body that Nest has parsed. The request stream itself is
 * already consumed at this point.
 */
function readBody(req: HttpRequest, raw: boolean): { body?: unknown; rawBody?: Buffer } {
  const length = req.headers['content-length'];
  const hasBody =
    req.headers['transfer-encoding'] !== undefined ||
    // HTTP/2 needs neither header. Fastify does not read every body, so ask the stream.
    (length === undefined ? req.raw?.stream?.endAfterHeaders === false : Number(length) > 0);
  if (!hasBody) return {};
  if (req.method === 'GET' || req.method === 'HEAD') {
    throw new BadRequestException('This route does not accept a request body');
  }
  const contentType = (req.headers['content-type'] ?? '').toLowerCase();
  const mediaType = contentType.split(';', 1)[0]?.trim();
  if (mediaType !== 'application/json') {
    throw new UnsupportedMediaTypeException('This route only accepts application/json');
  }
  // The parser sets a body even if a chunked request turns out to be empty.
  if (req.body === undefined) {
    throw new InternalServerErrorException('The JSON body parser is disabled');
  }
  if (!raw) return { body: req.body };
  // Guards read the decoded body and Go reads these bytes, so both must use the
  // same encoding. Express decodes other charsets, such as UTF-7, in which plain ASCII
  // bytes can spell a different object. Accept exactly one spelling.
  if (!UTF8_JSON.test(contentType)) {
    throw new UnsupportedMediaTypeException('This route only accepts UTF-8');
  }
  if (!req.rawBody) {
    throw new InternalServerErrorException(
      'forwardRawBody needs NestFactory.create(AppModule, { rawBody: true })',
    );
  }
  // Nest's parsers skip a byte order mark, but encoding/json in Go rejects it.
  const hasMark = req.rawBody.subarray(0, 3).equals(BYTE_ORDER_MARK);
  return { rawBody: hasMark ? req.rawBody.subarray(3) : req.rawBody };
}
