import { Logger } from '@nestjs/common';
import { unwatchFile, watchFile, type StatsListener } from 'node:fs';
import { GoProcess } from './go-process.js';
import type { ResolvedOptions } from './options.js';

const STABLE_AFTER_MS = 60_000;
const MAX_RESTART_DELAY_MS = 10_000;

/** Keeps one verified Go process available: starts, restarts, swaps and stops it. */
export class Supervisor {
  private readonly logger = new Logger('GoRoutes');
  private process?: GoProcess;
  private stopped = false;
  private failures = 0;
  private restartTimer?: NodeJS.Timeout;
  private stableTimer?: NodeJS.Timeout;
  private watcher?: StatsListener;
  /** Starts and swaps run one at a time, in order. */
  private queue: Promise<void> = Promise.resolve();
  private readonly draining = new Set<Promise<void>>();

  /** @param verify throws if the process lacks a handler that the application needs */
  constructor(
    private readonly options: ResolvedOptions,
    private readonly verify: (handlers: ReadonlySet<string>) => void,
  ) {}

  /** The process to call, or undefined while there is none. */
  get current(): GoProcess | undefined {
    return this.process;
  }

  async start(): Promise<void> {
    try {
      await this.enqueue(() => this.swap());
    } catch (err) {
      if (this.options.required) throw err;
      this.logger.error(`Starting without Go, its routes answer 503: ${(err as Error).message}`);
      this.scheduleRestart();
    }
    if (this.options.watch && !this.stopped) this.watchBinary();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.restartTimer);
    clearTimeout(this.stableTimer);
    if (this.watcher) unwatchFile(this.options.binary, this.watcher);
    await this.queue;
    const last = this.process;
    this.process = undefined;
    await Promise.all([last?.stop(), ...this.draining]);
  }

  private enqueue(task: () => Promise<void>): Promise<void> {
    const result = this.queue.then(task);
    this.queue = result.catch(() => {});
    return result;
  }

  /** Starts a process and, only if it is usable, puts it in place of the current one. */
  private async swap(): Promise<void> {
    if (this.stopped) return;
    const next = await GoProcess.start(this.options);
    try {
      this.verify(next.handlers);
    } catch (err) {
      await next.stop();
      throw err;
    }
    const previous = this.process;
    this.process = next;
    next.onHung = (first) => this.onHung(next, first);
    void next.exited.then((reason) => this.onExit(next, reason));
    clearTimeout(this.stableTimer);
    this.stableTimer = setTimeout(() => (this.failures = 0), STABLE_AFTER_MS);
    this.stableTimer.unref();
    this.logger.log(`Go process ${next.pid} is ready with ${next.handlers.size} handler(s)`);
    if (previous) {
      const drained = previous.stop().finally(() => this.draining.delete(drained));
      this.draining.add(drained);
    }
  }

  private onHung(hung: GoProcess, first: boolean): void {
    // Without a restart it is better to wait: it may have been paused. One can
    // become possible meanwhile, because `failures` is forgotten after a minute.
    const { restart } = this.options;
    const replace =
      this.process !== hung ||
      (restart && (restart.retryAfterMs !== false || this.failures < restart.maxAttempts));
    if (first || replace) {
      this.logger.error(
        `Go process ${hung.pid} does not answer. ${replace ? 'Killing it' : 'Go routes answer 503 or 504'}.`,
      );
    }
    if (!replace) return;
    hung.onHung = undefined;
    hung.kill();
  }

  private onExit(exited: GoProcess, reason: string): void {
    // An expected exit: it was replaced, or the application is stopping.
    if (this.process !== exited) return;
    this.process = undefined;
    clearTimeout(this.stableTimer);
    if (this.stopped) return;
    this.logger.error(`Go process ${exited.pid} stopped unexpectedly: ${reason}`);
    this.scheduleRestart();
  }

  private scheduleRestart(): void {
    const { restart } = this.options;
    if (!restart || this.stopped) return;
    // One can be planned already, if a watched rebuild was faster than it.
    clearTimeout(this.restartTimer);
    const { maxAttempts, initialDelayMs, retryAfterMs } = restart;
    let delay = Math.min(initialDelayMs * 2 ** this.failures, MAX_RESTART_DELAY_MS);
    if (this.failures >= maxAttempts) {
      const what = `after ${maxAttempts} restart(s). Go routes answer 503.`;
      if (retryAfterMs === false) {
        this.logger.error(`Gave up ${what}`);
        return;
      }
      if (this.failures === maxAttempts) {
        this.logger.error(`Still down ${what} Trying again every ${retryAfterMs} ms.`);
      }
      delay = retryAfterMs;
    }
    this.restartTimer = setTimeout(() => {
      this.enqueue(async () => {
        // A watched rebuild may have brought a process up in the meantime.
        if (this.process) return;
        // Counted only now: one that was planned and never ran is no failure.
        this.failures++;
        await this.swap();
      }).catch((err: Error) => {
        this.logger.error(`Restart failed: ${err.message}`);
        this.scheduleRestart();
      });
    }, delay);
  }

  private watchBinary(): void {
    // Polling by path survives a clean of the output folder, which would
    // silently detach fs.watch.
    this.watcher = (now, before) => {
      if (now.mtimeMs === 0 || (now.mtimeMs === before.mtimeMs && now.ino === before.ino)) return;
      this.enqueue(() => this.swap()).catch((err: Error) =>
        this.logger.error(
          `${this.process ? 'Keeping the previous Go process' : 'Still without Go'}: ${err.message}`,
        ),
      );
    };
    watchFile(this.options.binary, { interval: 250, persistent: false }, this.watcher);
  }
}
