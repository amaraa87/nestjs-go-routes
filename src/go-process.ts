import { Logger } from '@nestjs/common';
import { spawn, type ChildProcess } from 'node:child_process';
import type { Socket } from 'node:net';
import { relative } from 'node:path';
import type { Writable } from 'node:stream';
import {
  GoBadResponseException,
  GoCallAbortedException,
  GoOverloadedException,
  GoTimeoutException,
  GoUnavailableException,
} from './errors.js';
import { MAX_DELAY_MS, type ResolvedOptions } from './options.js';
import {
  FrameReader,
  PROTOCOL_VERSION,
  encodeCall,
  encodeCancel,
  encodeMeta,
  encodeProbe,
  parseReady,
  type ReadyMessage,
  type RequestMeta,
  type StartConfig,
} from './protocol.js';

const MAX_READY_BYTES = 1024 * 1024;
/**
 * More than a handler that respects its context needs to return. Counted in
 * ticks, so that time in which Node.js was too busy to read replies adds little.
 */
const STUCK_AFTER_TICKS = 5;
const STUCK_TICK_MS = 50;
/** How often a process is watched that owes an answer. Also counted in ticks. */
const WATCH_TICK_MS = 500;
/** Two ticks after the probe, calls should no longer count on the process. */
const SILENT_AFTER_TICKS = 3;
/** Far more than a process needs whose handlers keep every processor busy. */
const HUNG_AFTER_TICKS = 10;
/** Calls are joined into one write up to this size. A larger call is written alone. */
const MAX_BATCH_BYTES = 256 * 1024;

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

interface QueuedCall {
  meta: string;
  body: Buffer;
  /** Of both. */
  size: number;
  /** On the clock of `performance.now()`. */
  deadline: number;
}

/** One running Go executable and the socket to it. */
export class GoProcess {
  /** Whether no call can start, because of calls that ran past their deadline. */
  private stuck = false;
  private stuckTimer?: NodeJS.Timeout;
  private watchTimer?: NodeJS.Timeout;
  /** Ticks of the watch since Go last sent anything. */
  private silentTicks = 0;
  /** Called once the process has not answered for seconds, and on until it does or is gone. */
  onHung?: (first: boolean) => void;
  private readonly logger = new Logger('GoRoutes');
  readonly handlers: ReadonlySet<string>;
  private readonly calls = new Map<number, PendingCall>();
  /** Calls that Go has not finished, including those that were given up here. */
  private readonly running = new Set<number>();
  /** How many of them were given up. */
  private abandoned = 0;
  /** Calls that wait for a place, oldest first. */
  private readonly queue = new Map<number, QueuedCall>();
  private queuedBytes = 0;
  /** Whether calls were refused since the queue was last empty. */
  private overloaded = false;
  private lastCall = 0;
  private cancels: Buffer[] = [];
  private flushing = false;
  private onIdle?: () => void;
  private stopping = false;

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
      this.silentTicks = 0;
      try {
        reader.push(chunk);
      } catch (err) {
        this.logger.error(`Killing Go process ${this.pid}: ${(err as Error).message}`);
        this.rejectAll(() => new GoBadResponseException());
        child.kill('SIGKILL');
        socket.destroy();
      }
      if (this.abandoned === 0) this.stopWatch();
    });
    socket.on('drain', () => {
      this.unstick();
      this.flushSoon();
    });
    socket.on('error', (err) =>
      this.logger.error(`Socket to Go process ${this.pid} failed: ${err.message}`),
    );
    socket.on('close', () => {
      this.rejectAll(() => new GoUnavailableException());
      // Without its socket it is of no use. It stops after its handlers, or is made
      // to. The supervisor replaces it once it has exited.
      const timer = setTimeout(() => {
        this.logger.error(`Killing Go process ${this.pid}: it lives on without its socket`);
        child.kill('SIGKILL');
      }, options.shutdownGraceMs);
      void exited.then(() => clearTimeout(timer));
    });
    // Do not rely on end-of-file: a program that Go started could hold the other end.
    void exited.then(() => {
      this.stopStuckTimer();
      this.stopWatch();
      socket.destroy();
    });
  }

  /** Whether calls can be made and have a chance to run. */
  get usable(): boolean {
    return !this.stuck && this.silentTicks < SILENT_AFTER_TICKS && !this.socket.destroyed;
  }

  /** For a process that cannot be asked to stop. Its exit is reported as usual. */
  kill(): void {
    this.child.kill('SIGKILL');
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  static async start(options: ResolvedOptions): Promise<GoProcess> {
    // File descriptor 3 is one end of a socket pair, which no other process can
    // reach. Calls do not use standard output, because handlers may print.
    let child: ChildProcess;
    try {
      child = spawn(options.binary, [], {
        stdio: ['pipe', 'inherit', 'inherit', 'pipe'],
        env: options.env,
      });
    } catch (err) {
      // Such as ENOEXEC. Others, such as ENOENT, are emitted as 'error'.
      throw startError(options, `it could not be started: ${(err as Error).message}`);
    }
    const exited = new Promise<string>((resolve) => {
      child.once('error', (err: NodeJS.ErrnoException) => {
        // 'error' is also emitted when a signal cannot be sent.
        if (child.pid !== undefined) return;
        resolve(
          err.code === 'ENOENT'
            ? `it does not exist. Build it with "nestjs-go-routes build --out ${relative('', options.binary)}".`
            : `it could not be started: ${err.message}`,
        );
      });
      child.once('exit', (code, signal) =>
        resolve(signal ? `it was killed by ${signal}` : `it exited with code ${code}`),
      );
    });
    // Without free file descriptors Node.js makes no streams.
    if (!(child.stdio as unknown)) throw startError(options, await exited);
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
      const ready = await waitForReady(socket, exited, options);
      return new GoProcess(child, socket, ready.handlers, exited, options);
    } catch (err) {
      child.kill('SIGKILL');
      socket.destroy();
      throw err;
    }
  }

  /**
   * Sends one call. Never retries, because the handler may have side effects.
   * Rejects with an exception from errors.ts, or with a plain error if `request`
   * cannot be serialized or is too large.
   */
  async send(
    request: RequestMeta,
    body: Buffer,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<RawResponse> {
    const call = this.nextCall();
    const meta = encodeMeta(request);
    if (signal?.aborted) throw new GoCallAbortedException();
    if (this.socket.destroyed) throw new GoUnavailableException();
    const size = Buffer.byteLength(meta) + body.length;
    this.assertRoom(size);
    return new Promise((resolve, reject) => {
      const onAbort = () => this.cancel(call, new GoCallAbortedException());
      signal?.addEventListener('abort', onAbort, { once: true });
      const timer = setTimeout(
        // The timer is late if Node.js was busy. Replies that have arrived are read first.
        () => setImmediate(() => this.cancel(call, new GoTimeoutException())),
        timeoutMs,
      );
      this.calls.set(call, { resolve, reject, timer, signal, onAbort, chunks: [], size: 0 });
      this.queue.set(call, { meta, body, size, deadline: performance.now() + timeoutMs });
      this.queuedBytes += size;
      this.flushSoon();
    });
  }

  /** Lets running handlers finish, then makes sure that the process is gone. */
  async stop(): Promise<void> {
    this.stopping = true;
    this.stopStuckTimer();
    this.stopWatch();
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

  /** Every call waits here until the end of the turn, also if there are free places. */
  private assertRoom(size: number): void {
    const { maxConcurrentCalls, maxQueuedCalls, maxQueuedBytes } = this.options;
    const free = maxConcurrentCalls - this.running.size;
    if (
      this.queue.size >= free + maxQueuedCalls ||
      (this.queue.size > 0 && this.queuedBytes + size > maxQueuedBytes)
    ) {
      // Once, because there can be thousands in a second.
      if (!this.overloaded) {
        this.logger.error(
          `Refusing calls to Go: ${this.queue.size} wait, with ${this.queuedBytes} bytes`,
        );
      }
      this.overloaded = true;
      throw new GoOverloadedException();
    }
  }

  private nextCall(): number {
    do {
      this.lastCall = (this.lastCall + 1) >>> 0;
    } while (this.calls.has(this.lastCall) || this.running.has(this.lastCall));
    return this.lastCall;
  }

  /** Collects what one turn of the event loop sends into one system call. */
  private flushSoon(): void {
    if (this.flushing) return;
    this.flushing = true;
    setImmediate(() => {
      this.flushing = false;
      this.flush();
    });
  }

  /**
   * A call takes its place only now, so one that was cancelled before never had
   * one. A handler that ignores its cancellation keeps its place until it returns.
   */
  private flush(): void {
    if (this.socket.destroyed) return;
    const { maxConcurrentCalls } = this.options;
    const frames = this.cancels;
    this.cancels = [];
    let batched = 0;
    for (const [call, { meta, body, size, deadline }] of this.queue) {
      // Go is behind with reading. 'drain' follows.
      if (this.running.size >= maxConcurrentCalls || this.socket.writableNeedDrain) break;
      if (batched > 0 && batched + size > MAX_BATCH_BYTES) {
        this.flushSoon();
        break;
      }
      const timeoutMs = Math.ceil(deadline - performance.now());
      if (timeoutMs <= 0) {
        this.cancel(call, new GoTimeoutException());
        continue;
      }
      this.dequeue(call);
      this.running.add(call);
      batched += size;
      frames.push(encodeCall(call, meta, timeoutMs, body.length), body);
    }
    if (frames.length > 0) this.socket.write(Buffer.concat(frames));
    const full = this.running.size === maxConcurrentCalls || this.socket.writableNeedDrain;
    if (full && this.abandoned > 0 && this.abandoned === this.running.size) this.startStuckTimer();
  }

  private onFrame(number: number, meta: Buffer, body: Buffer): void {
    const call = this.calls.get(number);
    if (meta.length > 0 && this.running.delete(number)) {
      if (!call) {
        this.abandoned--;
        this.unstick();
      }
      if (this.queue.size > 0) this.flushSoon();
    }
    // Go also answers a call that was given up here.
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
    this.remove(number, call);
    if (!this.dequeue(number) && this.running.has(number)) {
      this.cancels.push(encodeCancel(number));
      this.abandoned++;
      this.flushSoon();
      this.startWatch();
    }
    call.reject(reason);
  }

  private dequeue(number: number): boolean {
    this.queuedBytes -= this.queue.get(number)?.size ?? 0;
    const wasQueued = this.queue.delete(number);
    if (this.queue.size === 0) this.overloaded = false;
    return wasQueued;
  }

  private startStuckTimer(): void {
    if (this.stuckTimer || this.stuck || this.stopping) return;
    let ticks = 0;
    const timer = setInterval(() => {
      if (++ticks < STUCK_AFTER_TICKS) return;
      // After the replies that have arrived, which may stop this timer.
      setImmediate(() => {
        if (this.stuckTimer !== timer) return;
        this.stopStuckTimer();
        this.stuck = true;
        this.logger.error(
          this.socket.writableNeedDrain
            ? 'Go routes cannot run: the Go process does not read its calls'
            : 'Go routes cannot run: handlers that ignore r.Context() have taken every place',
        );
      });
    }, STUCK_TICK_MS);
    this.stuckTimer = timer;
  }

  private unstick(): void {
    this.stuck = false;
    this.stopStuckTimer();
  }

  private stopStuckTimer(): void {
    clearInterval(this.stuckTimer);
    this.stuckTimer = undefined;
  }

  /**
   * Watches for a process that hangs, from a call that was given up until Go has
   * answered every such call. A healthy process answers the probe even while its
   * handlers ignore their cancellation.
   */
  private startWatch(): void {
    // A call can be given up between the exit of the process and the end of its calls.
    if (this.watchTimer || this.stopping || this.socket.destroyed) return;
    const timer = setInterval(() => {
      // After the replies that have arrived.
      setImmediate(() => {
        if (this.watchTimer !== timer || this.socket.destroyed) return;
        this.silentTicks++;
        if (this.silentTicks === 1) this.socket.write(encodeProbe(this.nextCall()));
        if (this.silentTicks >= HUNG_AFTER_TICKS) {
          this.onHung?.(this.silentTicks === HUNG_AFTER_TICKS);
        }
      });
    }, WATCH_TICK_MS);
    this.watchTimer = timer;
  }

  private stopWatch(): void {
    clearInterval(this.watchTimer);
    this.watchTimer = undefined;
    this.silentTicks = 0;
  }

  private rejectAll(reason: () => Error): void {
    this.queue.clear();
    this.queuedBytes = 0;
    for (const [number, call] of this.calls) {
      this.remove(number, call);
      call.reject(reason());
    }
  }

  private remove(number: number, call: PendingCall): void {
    clearTimeout(call.timer);
    call.signal?.removeEventListener('abort', call.onAbort);
    this.calls.delete(number);
    if (this.calls.size === 0) this.onIdle?.();
  }
}

const startError = (options: ResolvedOptions, reason: string) =>
  new Error(`The Go process ${options.binary} failed to start: ${reason}`);

async function waitForReady(
  socket: Socket,
  exited: Promise<string>,
  options: ResolvedOptions,
): Promise<ReadyMessage> {
  const timeoutMs = options.startupTimeoutMs;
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
      void exited.then((reason) => reject(startError(options, reason)));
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
