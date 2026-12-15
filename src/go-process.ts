import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { Agent, request, type IncomingHttpHeaders } from 'node:http';
import type { Readable, Writable } from 'node:stream';
import { MAX_DELAY_MS, type ResolvedOptions } from './options.js';
import {
  CAPABILITY_HEADER,
  INVOKE_PATH,
  META_HEADER,
  PROTOCOL_VERSION,
  encodeMeta,
  parseReady,
  type ReadyMessage,
  type RequestMeta,
  type StartConfig,
} from './protocol.js';

const MAX_READY_BYTES = 1024 * 1024;
const MAX_RESPONSE_HEADER_BYTES = 128 * 1024;

export interface RawResponse {
  status: number;
  headers: IncomingHttpHeaders;
  body: Buffer;
}

export class ResponseTooLargeError extends Error {}

/** One running Go executable and the connections to it. */
export class GoProcess {
  readonly handlers: ReadonlySet<string>;
  /** Resolves with a description once the process is gone. Never rejects. */
  readonly exited: Promise<string>;
  private readonly agent: Agent;

  private constructor(
    private readonly child: ChildProcess,
    private readonly capability: string,
    private readonly port: number,
    handlers: string[],
    exited: Promise<string>,
    private readonly options: ResolvedOptions,
  ) {
    this.handlers = new Set(handlers);
    this.exited = exited;
    this.agent = new Agent({
      keepAlive: true,
      maxSockets: options.maxConnections,
      maxFreeSockets: options.maxConnections,
    });
    void exited.then(() => this.agent.destroy());
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  static async start(options: ResolvedOptions): Promise<GoProcess> {
    // File descriptor 3 carries the readiness message, so that anything a
    // handler prints cannot be mistaken for it.
    const child = spawn(options.binary, [], {
      stdio: ['pipe', 'inherit', 'inherit', 'pipe'],
      env: options.env,
    });
    const exited = new Promise<string>((resolve) => {
      child.once('error', (err: NodeJS.ErrnoException) => {
        // 'error' is also emitted when a signal cannot be sent.
        if (child.pid !== undefined) return;
        resolve(
          err.code === 'ENOENT'
            ? `${options.binary} does not exist. Build it with "nestjs-go-routes build".`
            : `${options.binary} could not be started: ${err.message}`,
        );
      });
      child.once('exit', (code, signal) =>
        resolve(signal ? `it was killed by ${signal}` : `it exited with code ${code}`),
      );
    });
    const stdin = child.stdin as Writable;
    // A process that dies early breaks this pipe; `exited` reports that.
    stdin.on('error', () => {});

    const capability = randomBytes(32).toString('base64url');
    const config: StartConfig = {
      protocol: PROTOCOL_VERSION,
      capability,
      maxRequestBytes: options.maxRequestBytes,
      maxResponseBytes: options.maxResponseBytes,
      shutdownGraceMs: options.shutdownGraceMs,
    };
    // Stdin stays open: Go stops when it closes, even if this process is killed.
    stdin.write(`${JSON.stringify(config)}\n`);

    try {
      const ready = await waitForReady(child, exited, options.startupTimeoutMs);
      return new GoProcess(child, capability, ready.port, ready.handlers, exited, options);
    } catch (err) {
      child.kill('SIGKILL');
      throw err;
    }
  }

  /** Sends one call. Never retries, because the handler may have side effects. */
  send(meta: RequestMeta, body: Buffer, signal: AbortSignal): Promise<RawResponse> {
    return new Promise((resolve, reject) => {
      const req = request(
        {
          host: '127.0.0.1',
          port: this.port,
          method: 'POST',
          path: INVOKE_PATH,
          agent: this.agent,
          signal,
          maxHeaderSize: MAX_RESPONSE_HEADER_BYTES,
          headers: {
            [CAPABILITY_HEADER]: this.capability,
            [META_HEADER]: encodeMeta(meta),
            'content-length': body.length,
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          let size = 0;
          res.on('data', (chunk: Buffer) => {
            size += chunk.length;
            if (size > this.options.maxResponseBytes) {
              req.destroy(new ResponseTooLargeError());
              return;
            }
            chunks.push(chunk);
          });
          // Also reports a response that was cut short or aborted.
          res.on('error', reject);
          res.on('end', () =>
            resolve({
              status: res.statusCode ?? 0,
              headers: res.headers,
              body: Buffer.concat(chunks, size),
            }),
          );
        },
      );
      req.on('error', reject);
      req.end(body);
    });
  }

  /** Lets running handlers finish, then makes sure that the process is gone. */
  async stop(): Promise<void> {
    (this.child.stdin as Writable).end();
    // Go enforces the grace period itself. This timer is for one that cannot.
    const timer = setTimeout(
      () => this.child.kill('SIGKILL'),
      Math.min(this.options.shutdownGraceMs + 1_000, MAX_DELAY_MS),
    );
    await this.exited;
    clearTimeout(timer);
  }
}

async function waitForReady(
  child: ChildProcess,
  exited: Promise<string>,
  timeoutMs: number,
): Promise<ReadyMessage> {
  const pipe = child.stdio[3] as Readable;
  let timer: NodeJS.Timeout | undefined;
  try {
    const line = await new Promise<string>((resolve, reject) => {
      let text = '';
      pipe.setEncoding('utf8');
      pipe.on('error', () => {});
      pipe.on('data', (chunk: string) => {
        text += chunk;
        const end = text.indexOf('\n');
        if (end >= 0) resolve(text.slice(0, end));
        else if (text.length > MAX_READY_BYTES) reject(new Error('Its manifest is too large.'));
      });
      void exited.then((reason) => reject(new Error(`Go process failed to start: ${reason}`)));
      timer = setTimeout(
        () => reject(new Error(`Go process was not ready within ${timeoutMs} ms.`)),
        timeoutMs,
      );
    });
    const ready = parseReady(line);
    if (!ready) throw new Error('Go process sent an invalid readiness message.');
    if (ready.protocol !== PROTOCOL_VERSION) {
      throw new Error(
        `Go process speaks protocol ${ready.protocol}, expected ${PROTOCOL_VERSION}. Rebuild it.`,
      );
    }
    return ready;
  } finally {
    clearTimeout(timer);
    pipe.destroy();
  }
}
