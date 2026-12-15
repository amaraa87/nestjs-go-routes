import {
  BadRequestException,
  Inject,
  Injectable,
  InternalServerErrorException,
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
import { of, type Observable } from 'rxjs';
import { GoClient } from './go-client.js';
import { assertHandlerId, type GoMethod } from './handler-id.js';
import { GO_ROUTES_OPTIONS, type ResolvedOptions } from './options.js';

export const GO_HANDLER_METADATA = 'nestjs-go-routes:handler';

/** What the interceptor reads from a request, on top of Node's own type. */
interface HttpRequest extends IncomingMessage {
  originalUrl?: string;
  params?: Record<string, string | string[]>;
  body?: unknown;
  rawBody?: Buffer;
}

/** Answers a route from Go instead of from its controller method. */
@Injectable()
export class GoHandlerInterceptor implements NestInterceptor {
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
    const res = context.switchToHttp().getResponse<ServerResponse>();

    const disconnected = new AbortController();
    const onClose = () => {
      if (!res.writableFinished) disconnected.abort();
    };
    res.once('close', onClose);
    // The client may have left while the guards ran.
    if (res.destroyed || req.socket.destroyed) disconnected.abort();

    try {
      const result = await this.client.invoke({
        handler,
        method: req.method as GoMethod | 'HEAD',
        url: req.originalUrl ?? req.url,
        params: flattenParams(req.params),
        headers: this.pickHeaders(req),
        ...readBody(req, this.options.forwardRawBody),
        identity: await this.options.identity?.(context),
        signal: disconnected.signal,
      });
      const adapter = this.adapterHost.httpAdapter;
      for (const [name, values] of Object.entries(result.headers)) {
        if (name === 'set-cookie') {
          // Keep the cookies of guards and middleware.
          values.forEach((value) => adapter.appendHeader?.(res, name, value));
        } else if (name === 'vary') {
          // CORS depends on "Vary: Origin", so add to it instead of replacing it.
          const all = [res.getHeader(name) ?? [], values].flat().map(String);
          adapter.setHeader(res, name, all.join(', '));
        } else {
          adapter.setHeader(res, name, (values.length === 1 ? values[0] : values) as string);
        }
      }
      // Otherwise keep what Nest has set: @HttpCode(), or 201 for POST.
      if (result.hasExplicitStatus) adapter.status(res, result.status);
      // Nest sends a string as it is, so the bytes from Go are not re-encoded.
      return of(result.text === '' ? undefined : result.text);
    } finally {
      res.off('close', onClose);
    }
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
  const hasBody = req.headers['transfer-encoding'] !== undefined || Number(length ?? 0) > 0;
  if (!hasBody) return {};
  if (req.method !== 'POST') {
    throw new BadRequestException('This route does not accept a request body');
  }
  const contentType = (req.headers['content-type'] ?? '').toLowerCase();
  const mediaType = contentType.split(';', 1)[0]?.trim();
  if (mediaType !== 'application/json') {
    throw new UnsupportedMediaTypeException('This route only accepts application/json');
  }
  if (req.body === undefined) {
    // A chunked request may turn out to be empty. A body of known length was
    // not parsed, which means that the application has no JSON body parser.
    if (Number(length ?? 0) > 0) {
      throw new InternalServerErrorException('The JSON body parser is disabled');
    }
    return {};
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
  // Express skips a byte order mark, but encoding/json in Go rejects it.
  const hasMark = req.rawBody.subarray(0, 3).equals(BYTE_ORDER_MARK);
  return { rawBody: hasMark ? req.rawBody.subarray(3) : req.rawBody };
}
