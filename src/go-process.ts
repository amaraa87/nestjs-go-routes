import { spawn, type ChildProcess } from 'node:child_process';
import type { Socket } from 'node:net';
import type { Writable } from 'node:stream';
import {
  GoBadResponseException,
  GoCallAbortedException,
  GoTimeoutException,
  GoUnavailableException,
} from './errors.js';
import { MAX_DELAY_MS, type ResolvedOptions } from './options.js';
import {
  FrameReader,
  PROTOCOL_VERSION,
  encodeFrame,
  parseReady,
  type ReadyMessage,
  type RequestMeta,
  type StartConfig,
} from './protocol.js';

const MAX_READY_BYTES = 1024 * 1024;

export interface RawResponse {
  /** A ResponseMeta as JSON. */
  meta: Buffer;
  body: Buffer;
}

interface PendingCall {
  resolve(response: RawResponse): void;
  reject(reason: Error): void;
  timer: NodeJS.Timeout;
  signal?: AbortSignal;
  onAbort(): void;
  /** The body so far, if it takes more than one frame. */
  chunks: Buffer[];
  size: number;
}

/** One running Go executable and the socket to it. */
export class GoProcess {
  readonly handlers: ReadonlySet<string>;
  private readonly calls = new Map<number, PendingCall>();
  /** Frames of calls above `maxConcurrentCalls`, oldest first. */
  private readonly queue = new Map<number, Buffer[]>();
  private lastCall = 0;
  private unsent: Buffer[] = [];
  private onIdle?: () => void;

  private constructor(
    private readonly child: ChildProcess,
    private readonly socket: Socket,
    handlers: string[],
    /** Resolves with a description once the process is gone. Never rejects. */
    readonly exited: Promise<string>,
    private readonly options: ResolvedOptions,
  ) {
    this.handlers = new Set(handlers);
    const reader = new FrameReader((call, meta, body) => this.onFrame(call, meta, body));
    socket.on('data', (chunk: Buffer) => {
      try {
        reader.push(chunk);
      } catch {
        this.rejectAll(() => new GoBadResponseException());
        child.kill('SIGKILL');
        socket.destroy();
      }
    });
    socket.on('close', () => this.rejectAll(() => new GoUnavailableException()));
    // Do not rely on end-of-file: a program that Go started could hold the other end.
    void exited.then(() => socket.destroy());
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  static async start(options: ResolvedOptions): Promise<GoProcess> {
    // File descriptor 3 is one end of a socket pair, which no other process can
    // reach. Calls do not use standard output, because handlers may print.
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
    const socket = child.stdio[3] as Socket;
    // A process that dies early breaks both; `exited` reports that.
    stdin.on('error', () => {});
    socket.on('error', () => {});

    const config: StartConfig = {
      protocol: PROTOCOL_VERSION,
      maxRequestBytes: options.maxRequestBytes,
      maxResponseBytes: options.maxResponseBytes,
      shutdownGraceMs: options.shutdownGraceMs,
    };
    // Stdin stays open: Go stops when it closes, even if this process is killed.
    stdin.write(`${JSON.stringify(config)}\n`);

    try {
      const ready = await waitForReady(socket, exited, options.startupTimeoutMs);
      return new GoProcess(child, socket, ready.handlers, exited, options);
    } catch (err) {
      child.kill('SIGKILL');
      socket.destroy();
      throw err;
    }
  }

  /**
   * Sends one call. Never retries, because the handler may have side effects.
   * Rejects with an exception from errors.ts.
   */
  async send(meta: RequestMeta, body: Buffer, signal?: AbortSignal): Promise<RawResponse> {
    const call = this.nextCall();
    const frame = [encodeFrame(call, JSON.stringify(meta), body.length), body];
    if (signal?.aborted) throw new GoCallAbortedException();
    if (this.socket.destroyed) throw new GoUnavailableException();
    return new Promise((resolve, reject) => {
      const onAbort = () => this.cancel(call, new GoCallAbortedException());
      signal?.addEventListener('abort', onAbort, { once: true });
      const timer = setTimeout(() => this.cancel(call, new GoTimeoutException()), meta.timeoutMs);
      const busy = this.calls.size - this.queue.size >= this.options.maxConcurrentCalls;
      this.calls.set(call, { resolve, reject, timer, signal, onAbort, chunks: [], size: 0 });
      if (busy) this.queue.set(call, frame);
      else this.write(frame);
    });
  }

  /** Lets running handlers finish, then makes sure that the process is gone. */
  async stop(): Promise<void> {
    const timer = setTimeout(
      () => this.child.kill('SIGKILL'),
      Math.min(this.options.shutdownGraceMs, MAX_DELAY_MS),
    );
    if (this.calls.size > 0) await new Promise<void>((resolve) => (this.onIdle = resolve));
    // Go now waits for handlers that outlived their call, if there are any.
    (this.child.stdin as Writable).end();
    await this.exited;
    clearTimeout(timer);
  }

  private nextCall(): number {
    do {
      this.lastCall = (this.lastCall + 1) >>> 0;
    } while (this.calls.has(this.lastCall));
    return this.lastCall;
  }

  /** Collects what one turn of the event loop sends into one system call. */
  private write(frame: Buffer[]): void {
    if (this.unsent.length === 0) {
      setImmediate(() => {
        this.socket.write(Buffer.concat(this.unsent));
        this.unsent = [];
      });
    }
    this.unsent.push(...frame);
  }

  private onFrame(number: number, meta: Buffer, body: Buffer): void {
    const call = this.calls.get(number);
    // Go may still answer a call that was cancelled.
    if (!call) return;
    call.size += body.length;
    if (call.size > this.options.maxResponseBytes) {
      this.cancel(number, new GoBadResponseException());
      return;
    }
    if (meta.length === 0) {
      call.chunks.push(body);
      return;
    }
    this.remove(number, call);
    if (call.chunks.length > 0) {
      call.chunks.push(body);
      body = Buffer.concat(call.chunks, call.size);
    }
    call.resolve({ meta, body });
  }

  private cancel(number: number, reason: Error): void {
    const call = this.calls.get(number);
    if (!call) return;
    const sent = !this.queue.has(number);
    this.remove(number, call);
    if (sent) this.write([encodeFrame(number, '', 0)]);
    call.reject(reason);
  }

  private rejectAll(reason: () => Error): void {
    this.queue.clear();
    for (const [number, call] of this.calls) {
      this.remove(number, call);
      call.reject(reason());
    }
  }

  /** Forgets a call, and sends the next one that waits for its place. */
  private remove(number: number, call: PendingCall): void {
    clearTimeout(call.timer);
    call.signal?.removeEventListener('abort', call.onAbort);
    this.calls.delete(number);
    if (!this.queue.delete(number)) {
      for (const [next, frame] of this.queue) {
        this.queue.delete(next);
        this.write(frame);
        break;
      }
    }
    if (this.calls.size === 0) this.onIdle?.();
  }
}

async function waitForReady(
  socket: Socket,
  exited: Promise<string>,
  timeoutMs: number,
): Promise<ReadyMessage> {
  let timer: NodeJS.Timeout | undefined;
  let onData: ((chunk: Buffer) => void) | undefined;
  try {
    const line = await new Promise<string>((resolve, reject) => {
      let text = '';
      // Go sends nothing after this line until it is called.
      onData = (chunk) => {
        text += chunk.toString('latin1');
        const end = text.indexOf('\n');
        if (end >= 0) resolve(text.slice(0, end));
        else if (text.length > MAX_READY_BYTES) reject(new Error('Its manifest is too large.'));
      };
      socket.on('data', onData);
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
    if (onData) socket.off('data', onData);
  }
}
