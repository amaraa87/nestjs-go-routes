import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { copyFileSync, mkdtempSync, renameSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { get } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { Body, Controller, Get, Post, ValidationPipe } from '@nestjs/common';
import { IsInt } from 'class-validator';
import { GoClient, GoHandler } from '../src/index.js';
import { PROTOCOL_VERSION } from '../src/protocol.js';
import {
  call,
  fixtureBinary,
  isAlive,
  logs,
  PLATFORMS,
  postJson,
  startApp,
  until,
  type Platform,
} from './support.js';

@Controller()
class LifecycleController {
  @Get('count') @GoHandler('count') count() {}
  @Get('echo') @GoHandler('echo') echo() {}
  @Get('slow') @GoHandler('slow') slow() {}
  @Post('slow') @GoHandler('slow') stats() {}
  @Post('die') @GoHandler('env') die() {}
}
const controllers = [LifecycleController];
const pidOf = async (port: number): Promise<number> => (await call(port, '/count')).json.pid;

/** Keeps Node.js busy, so that it reads no replies and runs no timers. */
const block = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** Resolves once it is paused, because it can still answer just after the signal was sent. */
const pause = async (pid: number) => {
  process.kill(pid, 'SIGSTOP');
  const state = () => execFileSync('ps', ['-o', 'stat=', '-p', String(pid)]).toString();
  await until(() => state().trim().startsWith('T'), 'it is paused');
};

const script = (text: string): string => {
  const file = join(mkdtempSync(join(tmpdir(), 'go-routes-')), 'fake');
  writeFileSync(file, `#!/bin/sh\n${text}\n`);
  chmodSync(file, 0o755);
  return file;
};

describe('lifecycle', () => {
  it('answers 504 at the deadline and cancels the Go request', async () => {
    const t = await startApp({ controllers }, { timeoutMs: 150 });
    try {
      const res = await call(t.port, '/slow?ms=3000');
      assert.equal(res.status, 504);
      await until(
        async () => (await call(t.port, '/slow', { method: 'POST' })).json.cancelled === 1,
        'Go saw the deadline',
      );
    } finally {
      await t.close();
    }
  });

  const cancelsOnDisconnect = async (platform: Platform) => {
    const t = await startApp({ controllers }, { timeoutMs: 60_000 }, undefined, {}, platform);
    const stats = async () => (await call(t.port, '/slow', { method: 'POST' })).json;
    try {
      const req = get({ host: '127.0.0.1', port: t.port, path: '/slow?ms=50000', agent: false });
      req.on('error', () => {});
      await until(async () => (await stats()).started === 1, 'the handler runs');
      assert.equal((await stats()).cancelled, 0);
      req.destroy();
      await until(async () => (await stats()).cancelled === 1, 'the handler is cancelled');
    } finally {
      await t.close();
    }
  };
  for (const platform of PLATFORMS) {
    it(`cancels the Go request when the client disconnects, on ${platform}`, () =>
      cancelsOnDisconnect(platform));
  }

  it('counts the identity towards the deadline, and calls nothing when it comes too late', async () => {
    let wait: Promise<unknown> | undefined;
    const identity = () => {
      if (wait) {
        // Like a query builder, which can be awaited but is no Promise.
        const answer = wait;
        return { then: answer.then.bind(answer) };
      }
      const end = Date.now() + 450;
      while (Date.now() < end);
      return { id: 1 };
    };
    const t = await startApp({ controllers }, { timeoutMs: 400, identity });
    const go = t.app.get(GoClient, { strict: false });
    const calls = async () =>
      (await go.invoke({ handler: 'count', method: 'GET' })).json<{ calls: number }>().calls;
    const tooLate = () => logs.filter((l) => l.includes('identity')).length;
    try {
      const before = await calls();
      logs.length = 0;
      let answer = (_: unknown) => {};
      wait = new Promise((resolve) => (answer = resolve));
      const started = Date.now();
      assert.equal((await call(t.port, '/count')).status, 504);
      assert.ok(Date.now() - started < 1_000);
      assert.equal(tooLate(), 1, logs.join('\n'));
      answer({ id: 1 });
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(await calls(), before + 1);

      wait = new Promise((resolve) => setTimeout(resolve, 200));
      const { remainingMs } = (await call(t.port, '/echo')).json;
      assert.ok(remainingMs > 0 && remainingMs <= 205, String(remainingMs));

      wait = undefined;
      assert.equal((await call(t.port, '/count')).status, 504);
      assert.equal(tooLate(), 2, logs.join('\n'));
    } finally {
      await t.close();
    }
  });

  it('does not wait for the identity of a client that has left', async () => {
    const asked: ((identity: unknown) => void)[] = [];
    const identity = () => new Promise((resolve) => asked.push(resolve));
    let guard = Promise.resolve();
    let guarded = 0;
    const t = await startApp({ controllers }, { timeoutMs: 300, identity }, (app) =>
      app.useGlobalGuards({ canActivate: () => (guarded++, guard.then(() => true)) }),
    );
    const go = t.app.get(GoClient, { strict: false });
    const leaveWhen = async (condition: () => boolean, what: string) => {
      const req = get({ host: '127.0.0.1', port: t.port, path: '/count', agent: false });
      req.on('error', () => {});
      await until(condition, what);
      const left = new Promise((r) => req.on('close', r));
      req.destroy();
      await left;
      await new Promise((r) => setTimeout(r, 50));
    };
    logs.length = 0;
    try {
      await leaveWhen(() => asked.length === 1, 'the identity is asked');
      let pass = () => {};
      guard = new Promise((resolve) => (pass = resolve));
      await leaveWhen(() => guarded === 2, 'the guard runs');
      pass();
      await new Promise((r) => setTimeout(r, 400));
      assert.equal(asked.length, 1);
      assert.deepEqual(logs, []);
      asked[0]!({ id: 1 });
      await new Promise((r) => setTimeout(r, 50));
      const { calls } = (await go.invoke({ handler: 'count', method: 'GET' })).json<any>();
      assert.equal(calls, 1);
    } finally {
      await t.close();
    }
  });

  it('runs at most maxConcurrentCalls at once, and drops a waiting call that is cancelled', async () => {
    const t = await startApp({ controllers }, { maxConcurrentCalls: 2 });
    try {
      const go = t.app.get(GoClient, { strict: false });
      const slow = (ms: number, signal?: AbortSignal) =>
        go.invoke({ handler: 'slow', method: 'GET', url: `/slow?ms=${ms}`, signal });
      const stop = new AbortController();
      const running = [slow(300), slow(300)];
      const cancelled = slow(0, stop.signal);
      const waiting = [slow(0), slow(0), slow(0)];
      stop.abort();
      await assert.rejects(cancelled, { status: 499 });
      assert.ok((await Promise.race([...running, ...waiting].map((p, i) => p.then(() => i)))) < 2);
      await Promise.all([...running, ...waiting]);
      const stats = await go.invoke({ handler: 'slow', method: 'POST' });
      assert.deepEqual(stats.json(), { started: 5, cancelled: 0 });
    } finally {
      await t.close();
    }
  });

  it('refuses calls when too many wait, and takes new ones once one has left', async () => {
    const t = await startApp({ controllers }, { maxConcurrentCalls: 1, maxQueuedCalls: 2 });
    try {
      const go = t.app.get(GoClient, { strict: false });
      const slow = (ms: number, signal?: AbortSignal) =>
        go.invoke({ handler: 'slow', method: 'GET', url: `/slow?ms=${ms}`, signal });
      const stop = new AbortController();
      // One takes the place and two wait, although all are made in one turn.
      const accepted = [slow(300), slow(0)];
      const cancelled = assert.rejects(slow(0, stop.signal), { status: 499 });
      logs.length = 0;
      const refused = Date.now();
      for (let i = 0; i < 3; i++) {
        await assert.rejects(slow(0), { status: 503, name: 'GoOverloadedException' });
      }
      assert.ok(Date.now() - refused < 100);
      assert.equal(logs.length, 1, logs.join('\n'));
      assert.match(logs[0]!, /Refusing calls to Go: 3 wait/);
      stop.abort();
      await cancelled;
      accepted.push(slow(0));
      await assert.rejects(slow(0), { status: 503 });
      for (const { status } of await Promise.all(accepted)) assert.equal(status, 200);
      const stats = await go.invoke({ handler: 'slow', method: 'POST' });
      assert.deepEqual(stats.json(), { started: 3, cancelled: 0 });
      // The next overload is reported again.
      logs.length = 0;
      const again = [slow(0), slow(0), slow(0)];
      await assert.rejects(slow(0), { status: 503 });
      assert.equal(logs.length, 1, logs.join('\n'));
      await Promise.all(again);
    } finally {
      await t.close();
    }
  });

  it('refuses calls when those that wait hold too many bytes', async () => {
    const t = await startApp({ controllers }, { maxConcurrentCalls: 1, maxQueuedBytes: 2_500 });
    try {
      const go = t.app.get(GoClient, { strict: false });
      const echo = (bytes: number, options = {}) =>
        go.invoke({ handler: 'echo', method: 'POST', body: 'x'.repeat(bytes), ...options });
      const running = go.invoke({ handler: 'slow', method: 'GET', url: '/slow?ms=300' });
      await new Promise(setImmediate);
      // A call that is larger than the limit can still be made, alone.
      await assert.rejects(echo(5_000, { timeoutMs: 20 }), { status: 504 });
      const waiting = [echo(1_000), echo(1_000)];
      await assert.rejects(echo(1_000), { status: 503 });
      // Its room came back when the first one timed out, and comes back when these are sent.
      for (const { status } of await Promise.all([running, ...waiting])) assert.equal(status, 200);
      assert.equal((await echo(1_000)).status, 200);
    } finally {
      await t.close();
    }
  });

  it('writes no further calls while Go does not read, and loses none', async () => {
    const t = await startApp({ controllers });
    const go = t.app.get(GoClient, { strict: false });
    const { pid, socket } = (go as any).supervisor.current;
    try {
      await pause(pid);
      const body = 'x'.repeat(1_000_000);
      const stop = new AbortController();
      const calls = Array.from({ length: 8 }, () =>
        go.invoke({ handler: 'echo', method: 'POST', body }),
      );
      const cancelled = assert.rejects(
        go.invoke({ handler: 'slow', method: 'GET', url: '/slow?ms=0', signal: stop.signal }),
        { status: 499 },
      );
      await new Promise((r) => setTimeout(r, 100));
      assert.ok(socket.writableLength < 1_100_000, String(socket.writableLength));
      stop.abort();
      await cancelled;
      process.kill(pid, 'SIGCONT');
      for (const reply of await Promise.all(calls)) {
        assert.equal(JSON.parse(reply.json<{ body: string }>().body).length, body.length);
      }
      const stats = await go.invoke({ handler: 'slow', method: 'POST' });
      assert.deepEqual(stats.json(), { started: 0, cancelled: 0 });
    } finally {
      process.kill(pid, 'SIGCONT');
      await t.close();
    }
  });

  it('sends what waits as soon as Go has read, and not only after its next reply', async () => {
    const t = await startApp({ controllers });
    const go = t.app.get(GoClient, { strict: false });
    const url = `/slow?ms=1000&x=${'x'.repeat(1_000_000)}`;
    try {
      const large = go.invoke({ handler: 'slow', method: 'GET', url });
      const first = await Promise.race([
        large.then(() => 'the large one'),
        go.invoke({ handler: 'count', method: 'GET' }).then(() => 'the small one'),
      ]);
      assert.equal(first, 'the small one');
      assert.equal((await large).status, 200);
    } finally {
      await t.close();
    }
  });

  it('is not ready while Go does not read its calls', async () => {
    const t = await startApp({ controllers });
    const go = t.app.get(GoClient, { strict: false });
    const { pid } = (go as any).supervisor.current;
    // Too large for the buffer of the socket.
    const url = `/busy?ms=2000&x=${'x'.repeat(1_000_000)}`;
    try {
      await pause(pid);
      logs.length = 0;
      await assert.rejects(go.invoke({ handler: 'busy', method: 'GET', url, timeoutMs: 50 }), {
        status: 504,
      });
      assert.equal(go.isReady(), true);
      await until(() => !go.isReady(), 'the process counts as stuck', 1_000);
      assert.ok(
        logs.some((l) => l.includes('does not read')),
        logs.join('\n'),
      );
      process.kill(pid, 'SIGCONT');
      // It is enough that Go reads again. That handler runs on, but there are other places.
      await until(() => go.isReady(), 'the process counts as usable', 1_000);
      assert.equal((await go.invoke({ handler: 'count', method: 'GET' })).status, 200);
    } finally {
      process.kill(pid, 'SIGCONT');
      await t.close();
    }
  });

  it('keeps the place of a handler that runs on after its deadline', async () => {
    const t = await startApp({ controllers }, { maxConcurrentCalls: 1 });
    try {
      const go = t.app.get(GoClient, { strict: false });
      logs.length = 0;
      const started = Date.now();
      const busy = { handler: 'busy', method: 'GET', url: '/busy?ms=600', timeoutMs: 50 } as const;
      await assert.rejects(go.invoke(busy), { status: 504 });
      assert.ok(Date.now() - started < 300);
      assert.equal(go.isReady(), true);
      await until(() => !go.isReady(), 'the process counts as stuck', 500);
      for (const text of ['"GET busy" failed', 'have taken every place']) {
        assert.ok(logs.some((l) => l.includes(text)));
      }
      // Go gets the time that is left after waiting, not the whole timeout.
      const echo = await go.invoke({ handler: 'echo', method: 'GET', timeoutMs: 1000 });
      assert.ok(Date.now() - started >= 600);
      assert.equal(go.isReady(), true);
      const { remainingMs } = echo.json<{ remainingMs: number }>();
      assert.ok(remainingMs > 0 && remainingMs < 900, String(remainingMs));
      // A handler that ends its goroutine gives its place back too.
      await assert.rejects(go.invoke({ handler: 'busy', method: 'POST' }), { status: 500 });
      assert.equal((await go.invoke({ handler: 'count', method: 'GET' })).status, 200);
    } finally {
      await t.close();
    }
  });

  it('counts waiting towards the deadline', async () => {
    const t = await startApp({ controllers }, { maxConcurrentCalls: 1 });
    try {
      const go = t.app.get(GoClient, { strict: false });
      const running = go.invoke({ handler: 'slow', method: 'GET', url: '/slow?ms=400' });
      await assert.rejects(go.invoke({ handler: 'count', method: 'GET', timeoutMs: 50 }), {
        status: 504,
      });
      assert.equal((await running).status, 200);
      assert.equal((await go.invoke({ handler: 'count', method: 'GET' })).json<any>().calls, 1);
    } finally {
      await t.close();
    }
  });

  it('does not send a waiting call whose deadline passed while Node.js was busy', async () => {
    const t = await startApp({ controllers }, { maxConcurrentCalls: 1 });
    try {
      const go = t.app.get(GoClient, { strict: false });
      const running = go.invoke({ handler: 'slow', method: 'GET', url: '/slow?ms=50' });
      const waiting = go.invoke({ handler: 'count', method: 'GET', timeoutMs: 200 });
      // The reply that frees the place is handled before the timer of the waiting call.
      const { socket } = (go as any).supervisor.current;
      socket.prependOnceListener('data', () => block(250));
      await assert.rejects(waiting, { status: 504 });
      assert.equal((await running).status, 200);
      assert.equal((await go.invoke({ handler: 'count', method: 'GET' })).json<any>().calls, 1);
    } finally {
      await t.close();
    }
  });

  it('does not send a call that expired or was cancelled in the turn that made it', async () => {
    const t = await startApp({ controllers });
    try {
      const go = t.app.get(GoClient, { strict: false });
      const count = (options: object) => go.invoke({ handler: 'count', method: 'GET', ...options });
      const stop = new AbortController();
      const refused = [
        assert.rejects(count({ timeoutMs: 100 }), { status: 504 }),
        assert.rejects(count({ signal: stop.signal }), { status: 499 }),
      ];
      stop.abort();
      block(150);
      await Promise.all(refused);
      assert.equal((await count({})).json<any>().calls, 1);
    } finally {
      await t.close();
    }
  });

  it('accepts a reply that came in time while Node.js was busy past the deadline', async () => {
    const t = await startApp({ controllers });
    try {
      const go = t.app.get(GoClient, { strict: false });
      const reply = go.invoke({ handler: 'count', method: 'GET', timeoutMs: 200 });
      // The call is sent now, and its expired timer runs before the reply is read.
      await new Promise(setImmediate);
      block(400);
      assert.equal((await reply).status, 200);
    } finally {
      await t.close();
    }
  });

  it('does not call handlers stuck before they hear that they are cancelled', async () => {
    const t = await startApp({ controllers }, { maxConcurrentCalls: 1 });
    try {
      const go = t.app.get(GoClient, { strict: false });
      const stop = new AbortController();
      const url = '/slow?ms=50000';
      const slow = go.invoke({ handler: 'slow', method: 'GET', url, signal: stop.signal });
      const refused = assert.rejects(slow, { status: 499 });
      await new Promise((r) => setTimeout(r, 100));
      logs.length = 0;
      stop.abort();
      block(400);
      await refused;
      const stats = await go.invoke({ handler: 'slow', method: 'POST' });
      assert.deepEqual(stats.json(), { started: 1, cancelled: 1 });
      assert.ok(!logs.some((l) => l.includes('have taken every place')), logs.join('\n'));
    } finally {
      await t.close();
    }
  });

  it('does not call handlers stuck that returned while Node.js was busy, or on shutdown', async () => {
    const t = await startApp({ controllers }, { maxConcurrentCalls: 1 });
    const giveUp = (ms: number) =>
      assert.rejects(
        go.invoke({ handler: 'busy', method: 'GET', url: `/busy?ms=${ms}`, timeoutMs: 50 }),
        { status: 504 },
      );
    const go = t.app.get(GoClient, { strict: false });
    logs.length = 0;
    try {
      await giveUp(150);
      // From here, expired timers run before the replies are read.
      await new Promise(setImmediate);
      block(500);
      assert.equal((await go.invoke({ handler: 'count', method: 'GET' })).status, 200);
      // The handler returns between the last two ticks of the count, unseen.
      await giveUp(275);
      await new Promise((r) => setTimeout(r, 215));
      await new Promise(setImmediate);
      block(150);
      assert.equal((await go.invoke({ handler: 'count', method: 'GET' })).status, 200);
      await giveUp(600);
    } finally {
      await t.close();
    }
    assert.ok(!logs.some((l) => l.includes('have taken every place')), logs.join('\n'));
  });

  it('answers 502 and starts over when Go sends bytes that are not frames', async () => {
    const binary = script(
      [
        `echo '{"protocol":${PROTOCOL_VERSION},"handlers":["GET count"]}' >&3`,
        'head -c 1 <&3 >/dev/null',
        `printf '\\377\\377\\377\\377\\377\\377\\377\\377\\377\\377\\377\\377' >&3`,
        'exec sleep 600',
      ].join('\n'),
    );
    const t = await startApp({}, { binary, shutdownGraceMs: 50, restart: { initialDelayMs: 10 } });
    try {
      const go = t.app.get(GoClient, { strict: false });
      const pid = (go as any).supervisor.current.pid;
      logs.length = 0;
      await assert.rejects(go.invoke({ handler: 'count', method: 'GET' }), { status: 502 });
      assert.ok(logs.some((l) => l.includes('sent an invalid frame')));
      await until(() => !isAlive(pid), 'the process is gone');
      await until(() => go.isReady(), 'another process is up');
    } finally {
      await t.close();
    }
  });

  it('replaces a process that closed its socket but lives on, once', async () => {
    // The first one closes it after a moment. The next one is the real executable.
    const flag = join(mkdtempSync(join(tmpdir(), 'go-routes-')), 'started');
    const binary = script(
      [
        `[ -e '${flag}' ] && exec '${fixtureBinary()}'`,
        `touch '${flag}'`,
        `echo '{"protocol":${PROTOCOL_VERSION},"handlers":["GET count"]}' >&3`,
        'sleep 0.3',
        'exec 3>&-',
        'exec sleep 600',
      ].join('\n'),
    );
    const t = await startApp(
      {},
      { binary, restart: { initialDelayMs: 100 }, shutdownGraceMs: 300 },
    );
    const go = t.app.get(GoClient, { strict: false });
    const first = (go as any).supervisor.current.pid;
    const count = () => go.invoke({ handler: 'count', method: 'GET' });
    logs.length = 0;
    try {
      assert.equal(go.isReady(), true);
      const asked = Date.now();
      await assert.rejects(count(), { status: 503 });
      assert.ok(Date.now() - asked < 2_000);
      assert.equal(go.isReady(), false);
      await assert.rejects(count(), { status: 503 });
      await until(() => !isAlive(first), 'the first process is gone');
      await until(() => go.isReady(), 'another process is up');
      assert.equal((await count()).status, 200);
      await new Promise((r) => setTimeout(r, 300));
    } finally {
      await t.close();
    }
    // Nothing was started for the close of the second one, which was asked to stop.
    assert.equal(logs.filter((l) => l.includes('is ready with')).length, 1, logs.join('\n'));
    assert.equal(logs.filter((l) => l.includes('stopped unexpectedly')).length, 1);
  });

  it('answers 503 after a crash, then restarts with backoff', async () => {
    const t = await startApp(
      { controllers },
      { restart: { initialDelayMs: 300 }, shutdownGraceMs: 100 },
    );
    logs.length = 0;
    try {
      const client = t.app.get(GoClient, { strict: false });
      const pid = await pidOf(t.port);
      assert.equal(client.isReady(), true);
      // The call that kills the process fails too, and is not retried.
      assert.equal((await call(t.port, '/die', { method: 'POST' })).status, 503);
      await until(() => !client.isReady(), 'the crash is noticed', 250);
      assert.equal((await call(t.port, '/count')).status, 503);
      await until(() => client.isReady(), 'the process is back');
      assert.notEqual(await pidOf(t.port), pid);
      // It took its socket along, so there was nothing left to kill.
      assert.ok(!logs.some((l) => l.includes('Killing')), logs.join('\n'));
    } finally {
      await t.close();
    }
  });

  it('stops restarting after maxAttempts with retryAfterMs: false', async () => {
    const restart = { maxAttempts: 1, initialDelayMs: 10, retryAfterMs: false } as const;
    const t = await startApp({ controllers }, { restart });
    try {
      const client = t.app.get(GoClient, { strict: false });
      const current = () => (client as any).supervisor.current?.pid as number | undefined;
      const first = current();
      await call(t.port, '/die', { method: 'POST' });
      // Just after the crash the old process may still look ready.
      await until(() => ![undefined, first].includes(current()), 'the first restart');
      logs.length = 0;
      await call(t.port, '/die', { method: 'POST' });
      await until(() => logs.some((l) => l.includes('Gave up')), 'the limit is reached');
      await new Promise((r) => setTimeout(r, 200));
      assert.equal(client.isReady(), false);
    } finally {
      await t.close();
    }
  });

  it('tries again every retryAfterMs after maxAttempts', async () => {
    const binary = join(mkdtempSync(join(tmpdir(), 'go-routes-')), 'app');
    copyFileSync(fixtureBinary(), binary);
    const restart = { maxAttempts: 1, initialDelayMs: 10, retryAfterMs: 300 };
    const t = await startApp({ controllers }, { binary, restart });
    const go = t.app.get(GoClient, { strict: false });
    const failed = () => logs.filter((l) => l.includes('Restart failed')).length;
    try {
      logs.length = 0;
      rmSync(binary);
      await call(t.port, '/die', { method: 'POST' });
      await until(() => failed() === 1, 'the first restart fails');
      const first = Date.now();
      await until(() => failed() === 3, 'two more fail');
      assert.ok(Date.now() - first > 500, 'they do not come at the quick pace');
      assert.equal(logs.filter((l) => l.includes('Trying again every')).length, 1);
      assert.equal(go.isReady(), false);
      copyFileSync(fixtureBinary(), binary);
      await until(() => go.isReady(), 'the process is back');
      assert.equal((await call(t.port, '/count')).status, 200);
    } finally {
      await t.close();
    }
  });

  it('replaces a process that hangs', async () => {
    const t = await startApp({ controllers });
    const go = t.app.get(GoClient, { strict: false });
    const pid = await pidOf(t.port);
    try {
      logs.length = 0;
      await pause(pid);
      await assert.rejects(go.invoke({ handler: 'count', method: 'GET', timeoutMs: 100 }), {
        status: 504,
      });
      await until(() => !go.isReady(), 'it does not count as ready', 2_500);
      assert.equal(isAlive(pid), true);
      await until(() => !isAlive(pid), 'the hanging process is gone', 8_000);
      await until(() => go.isReady(), 'a new process is ready');
      assert.equal((await call(t.port, '/count')).status, 200);
      assert.equal(logs.filter((l) => l.includes('does not answer')).length, 1, logs.join('\n'));
    } finally {
      await t.close();
    }
  });

  it('keeps a process whose handlers ignore their cancellation and take every place', async () => {
    const t = await startApp({ controllers }, { maxConcurrentCalls: 1 });
    const go = t.app.get(GoClient, { strict: false });
    const pid = await pidOf(t.port);
    try {
      const busy = { handler: 'busy', method: 'GET', url: '/busy?ms=6500', timeoutMs: 50 } as const;
      await assert.rejects(go.invoke(busy), { status: 504 });
      // It answers nothing for longer than a process that hangs may live.
      await new Promise((r) => setTimeout(r, 6_000));
      assert.equal(await pidOf(t.port), pid);
    } finally {
      await t.close();
    }
  });

  it('replaces a process that hangs later, while such handlers have every place', async () => {
    const t = await startApp({ controllers }, { maxConcurrentCalls: 1 });
    const go = t.app.get(GoClient, { strict: false });
    const pid = await pidOf(t.port);
    try {
      const busy = { handler: 'busy', method: 'GET', url: '/busy?ms=60000', timeoutMs: 50 };
      await assert.rejects(go.invoke(busy as Parameters<typeof go.invoke>[0]), { status: 504 });
      // It has answered a probe by now, and no call can reach it any more.
      await new Promise((r) => setTimeout(r, 1_200));
      await pause(pid);
      await until(() => !isAlive(pid), 'the hanging process is gone', 8_000);
      await until(() => go.isReady(), 'a new process is ready');
    } finally {
      await t.close();
    }
  });

  it('does not watch a process that owes nothing', async () => {
    const t = await startApp({ controllers });
    const go = t.app.get(GoClient, { strict: false });
    const pid = await pidOf(t.port);
    try {
      const busy = { handler: 'busy', method: 'GET', url: '/busy?ms=300', timeoutMs: 50 };
      await assert.rejects(go.invoke(busy as Parameters<typeof go.invoke>[0]), { status: 504 });
      await new Promise((r) => setTimeout(r, 1_200));
      await pause(pid);
      await new Promise((r) => setTimeout(r, 2_500));
      assert.equal(go.isReady(), true);
    } finally {
      process.kill(pid, 'SIGCONT');
      await t.close();
    }
  });

  it('stops watching a process that dies while a call is given up', async () => {
    // The first sleep holds the socket open, so that Node.js sees the exit before its end.
    const binary = script(
      `echo '{"protocol":${PROTOCOL_VERSION},"handlers":["GET count"]}' >&3; sleep 3 & sleep 0.3`,
    );
    const t = await startApp({}, { binary, restart: false });
    const go = t.app.get(GoClient, { strict: false });
    const { current } = (go as any).supervisor;
    try {
      const leaves = new AbortController();
      void current.exited.then(() => leaves.abort());
      await assert.rejects(go.invoke({ handler: 'count', method: 'GET', signal: leaves.signal }), {
        status: 499,
      });
      // A timer that is left keeps Node.js from exiting.
      assert.ok(!current.watchTimer);
    } finally {
      clearInterval(current.watchTimer);
      await t.close();
    }
  });

  it('waits for a process that hangs if none would follow it', async () => {
    const restart = { maxAttempts: 1, initialDelayMs: 10, retryAfterMs: false } as const;
    const t = await startApp({ controllers }, { restart });
    const go = t.app.get(GoClient, { strict: false });
    const first = await pidOf(t.port);
    process.kill(first, 'SIGKILL');
    await until(() => !isAlive(first) && go.isReady(), 'its only restart');
    const pid = await pidOf(t.port);
    try {
      logs.length = 0;
      await pause(pid);
      await assert.rejects(go.invoke({ handler: 'count', method: 'GET', timeoutMs: 50 }), {
        status: 504,
      });
      const noticed = () => logs.filter((l) => l.includes('does not answer')).length;
      await until(() => noticed() > 0, 'it is noticed', 8_000);
      await new Promise((r) => setTimeout(r, 1_200));
      assert.equal(noticed(), 1);
      process.kill(pid, 'SIGCONT');
      await until(() => go.isReady(), 'it answers again');
      assert.equal(await pidOf(t.port), pid);

      await pause(pid);
      await assert.rejects(go.invoke({ handler: 'count', method: 'GET', timeoutMs: 50 }), {
        status: 504,
      });
      await until(() => noticed() === 2, 'it is noticed again', 8_000);
      // As a minute after the last start: a restart is possible again.
      (go as unknown as { supervisor: { failures: number } }).supervisor.failures = 0;
      await until(() => !isAlive(pid) && go.isReady(), 'it is replaced');
    } finally {
      if (isAlive(pid)) process.kill(pid, 'SIGCONT');
      await t.close();
    }
  });

  it('does not take its own busy time for a process that hangs', async () => {
    const t = await startApp({ controllers });
    const go = t.app.get(GoClient, { strict: false });
    const pid = await pidOf(t.port);
    try {
      await pause(pid);
      await assert.rejects(go.invoke({ handler: 'count', method: 'GET', timeoutMs: 50 }), {
        status: 504,
      });
      block(5_500);
      await new Promise((r) => setTimeout(r, 300));
      process.kill(pid, 'SIGCONT');
      assert.equal(await pidOf(t.port), pid);
    } finally {
      await t.close();
    }
  });

  it('finishes running requests on shutdown and leaves no process', async () => {
    const t = await startApp({ controllers });
    const pid = await pidOf(t.port);
    const running = call(t.port, '/slow?ms=500');
    await until(
      async () => (await call(t.port, '/slow', { method: 'POST' })).json.started === 1,
      'the handler runs',
    );
    const closed = t.close();
    const res = await running;
    assert.deepEqual([res.status, res.json], [200, { finished: true }]);
    await closed;
    assert.equal(isAlive(pid), false);
  });

  it('kills a process that does not stop within the grace period', async () => {
    // Reports ready, then ignores its stdin closing.
    const binary = script(
      `echo '{"protocol":${PROTOCOL_VERSION},"handlers":[]}' >&3; exec sleep 600`,
    );
    const t = await startApp({}, { binary, shutdownGraceMs: 50 });
    const pid = (t.app.get(GoClient, { strict: false }) as any).supervisor.current.pid;
    assert.equal(isAlive(pid), true);
    await t.close();
    assert.equal(isAlive(pid), false);
  });

  it('leaves no process when Node.js is killed', async () => {
    const child = spawn(process.execPath, [join(__dirname, 'standalone.js'), fixtureBinary()], {
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    const port = await new Promise<number>((resolve) =>
      child.stdout.once('data', (d) => resolve(Number(d))),
    );
    const pid = await pidOf(port);
    assert.equal(isAlive(pid), true);
    child.kill('SIGKILL');
    await until(() => !isAlive(pid), 'the Go process is gone');
  });

  it('swaps in a rebuilt executable without dropping a running request', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'go-routes-'));
    const binary = join(dir, 'app');
    const replace = (source: string) => {
      copyFileSync(source, join(dir, 'next'));
      renameSync(join(dir, 'next'), binary);
    };
    replace(fixtureBinary());
    const t = await startApp({ controllers }, { binary, watch: true });
    try {
      const pid = await pidOf(t.port);
      const running = call(t.port, '/slow?ms=1500');
      await until(
        async () => (await call(t.port, '/slow', { method: 'POST' })).json.started === 1,
        'the handler runs',
      );
      replace(fixtureBinary());
      await until(async () => (await pidOf(t.port)) !== pid, 'the new process serves');
      assert.deepEqual((await running).json, { finished: true });
      await until(() => !isAlive(pid), 'the old process is gone');

      const good = await pidOf(t.port);
      logs.length = 0;
      replace(script('exit 1'));
      await until(() => logs.some((l) => l.includes('Keeping the previous')), 'the bad one fails');
      assert.equal(await pidOf(t.port), good);
    } finally {
      await t.close();
    }
  });
});

describe('startup failures', () => {
  const fails = (options: object, message: RegExp) =>
    assert.rejects(startApp({ controllers }, options), message);

  it('names a missing executable and the command that builds it', () =>
    fails(
      { binary: '/nonexistent/app' },
      /does not exist.*nestjs-go-routes build --out .*nonexistent\/app"/,
    ));
  it('names an executable that cannot run', async () => {
    const binary = join(mkdtempSync(join(tmpdir(), 'go-routes-')), 'app');
    writeFileSync(binary, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0, 1, 2, 3]));
    chmodSync(binary, 0o644);
    await fails({ binary }, /go-routes-.*app failed to start: it could not be started/);
    // Linux with glibc tries such a file as a shell script first.
    chmodSync(binary, 0o755);
    await fails({ binary }, /go-routes-.*app failed to start: it (could not|exited with code 12)/);
  });
  it('reports an executable that exits', () =>
    fails({ binary: script('exit 7') }, /exited with code 7/));
  it('reports an executable that never becomes ready', () =>
    fails({ binary: script('exec sleep 60'), startupTimeoutMs: 200 }, /not ready within 200 ms/));
  it('reports an invalid readiness message', () =>
    fails({ binary: script('echo nonsense >&3; exec sleep 60') }, /invalid readiness/));
  it('reports another protocol version', () =>
    fails(
      { binary: script(`echo '{"protocol":99,"handlers":[]}' >&3; exec sleep 60`) },
      /speaks protocol 99/,
    ));

  it('starts without Go if it is not required, and uses it as soon as it works', async () => {
    const binary = join(mkdtempSync(join(tmpdir(), 'go-routes-')), 'app');
    logs.length = 0;
    const restart = { initialDelayMs: 1_000 };
    const t = await startApp({ controllers }, { binary, required: false, restart, watch: true });
    const go = t.app.get(GoClient, { strict: false });
    try {
      assert.ok(
        logs.some((l) => l.includes('Starting without Go') && l.includes('does not exist')),
        logs.join('\n'),
      );
      assert.equal(go.isReady(), false);
      assert.equal((await call(t.port, '/count')).status, 503);
      copyFileSync(script('exit 1'), binary);
      await until(() => logs.some((l) => l.includes('Still without Go')), 'a bad one is tried');
      copyFileSync(fixtureBinary(), binary);
      await until(() => go.isReady(), 'Go is there');
      assert.equal((await call(t.port, '/count')).status, 200);
    } finally {
      await t.close();
    }
  });

  it('forgets a planned restart when a rebuild was faster', async () => {
    const binary = join(mkdtempSync(join(tmpdir(), 'go-routes-')), 'app');
    const restart = { maxAttempts: 1, initialDelayMs: 2_000, retryAfterMs: false } as const;
    const t = await startApp({ controllers }, { binary, required: false, restart, watch: true });
    const go = t.app.get(GoClient, { strict: false });
    try {
      copyFileSync(fixtureBinary(), binary);
      await until(() => go.isReady(), 'the rebuilt one is there');
      const killed = performance.now();
      process.kill(await pidOf(t.port), 'SIGKILL');
      await until(() => !go.isReady(), 'it is gone');
      // Its only restart: the planned one never ran, so it does not count.
      await until(() => go.isReady(), 'its own restart');
      assert.ok(performance.now() - killed > 1_950, 'that is the planned one');
    } finally {
      await t.close();
    }
  });

  it('starts without Go also when restarts are off, or a handler is missing', async () => {
    const other = script(`echo '{"protocol":${PROTOCOL_VERSION},"handlers":[]}' >&3; cat`);
    for (const binary of ['/nonexistent/app', other]) {
      const t = await startApp({ controllers }, { binary, required: false, restart: false });
      assert.equal((await call(t.port, '/count')).status, 503);
      await t.close();
    }
  });
});

describe('GoClient', () => {
  class CreateDto {
    @IsInt() amount!: number;
  }

  @Controller()
  class ValidatedController {
    constructor(private readonly go: GoClient) {}

    @Post('validated')
    async create(@Body(new ValidationPipe()) dto: CreateDto) {
      const res = await this.go.invoke({ handler: 'echo', method: 'POST', body: dto });
      return { seen: JSON.parse(res.json<{ body: string }>().body), status: res.status };
    }
  }

  it('calls Go after a DTO was validated', async () => {
    const t = await startApp({ controllers: [ValidatedController] });
    try {
      const good = await postJson(t.port, '/validated', { amount: 3 });
      assert.deepEqual([good.status, good.json], [201, { seen: { amount: 3 }, status: 200 }]);
      assert.equal((await postJson(t.port, '/validated', { amount: 'x' })).status, 400);
    } finally {
      await t.close();
    }
  });

  // The README warns about this: Go matches "AMOUNT" to a field named "amount".
  it('sends unknown DTO properties to Go unless they are stripped or left out', async () => {
    @Controller()
    class StrictController {
      constructor(private readonly go: GoClient) {}

      private async seen(body: object) {
        const res = await this.go.invoke({ handler: 'echo', method: 'POST', body });
        return JSON.parse(res.json<{ body: string }>().body);
      }
      @Post('bare') bare(@Body(new ValidationPipe()) dto: CreateDto) {
        return this.seen(dto);
      }
      @Post('whitelist') whitelist(@Body(new ValidationPipe({ whitelist: true })) dto: CreateDto) {
        return this.seen(dto);
      }
      @Post('named') named(@Body(new ValidationPipe()) dto: CreateDto) {
        return this.seen({ amount: dto.amount });
      }
    }
    const t = await startApp({ controllers: [StrictController] });
    try {
      const sent = { amount: 1, AMOUNT: 2 };
      assert.deepEqual((await postJson(t.port, '/bare', sent)).json, sent);
      assert.deepEqual((await postJson(t.port, '/whitelist', sent)).json, { amount: 1 });
      assert.deepEqual((await postJson(t.port, '/named', sent)).json, { amount: 1 });
    } finally {
      await t.close();
    }
  });

  it('carries large bodies both ways while small calls pass', async () => {
    const t = await startApp({}, { maxRequestBytes: 4_000_000, maxResponseBytes: 9_000_000 });
    try {
      const go = t.app.get(GoClient, { strict: false });
      const text = 'дуу'.repeat(500_000);
      const echo = async (body: string) =>
        JSON.parse((await go.invoke({ handler: 'echo', method: 'POST', body })).json<any>().body);
      const sizes = Array.from({ length: 50 }, (_, i) => `${i}`.repeat(i * 100));
      const [large, ...small] = await Promise.all([echo(text), ...sizes.map(echo)]);
      assert.ok(large === text);
      assert.deepEqual(small, sizes);
    } finally {
      await t.close();
    }
  });

  it('blames the caller, not Go, for metadata that cannot be sent', async () => {
    const t = await startApp({});
    try {
      const go = t.app.get(GoClient, { strict: false });
      const send = (identity: unknown) => go.invoke({ handler: 'echo', method: 'GET', identity });
      await assert.rejects(send(1n), TypeError);
      await assert.rejects(send('x'.repeat(2 ** 20)), /too large/);
      const rawBody = '{}' as unknown as Buffer;
      await assert.rejects(go.invoke({ handler: 'echo', method: 'POST', rawBody }), TypeError);
      assert.equal((await send('ok')).status, 200);
    } finally {
      await t.close();
    }
  });

  it('rejects unknown handlers and reserved headers before it calls Go', async () => {
    const t = await startApp({});
    try {
      const go = t.app.get(GoClient, { strict: false });
      await assert.rejects(go.invoke({ handler: 'nope', method: 'GET' }), /no handler "GET nope"/);
      for (const timeoutMs of [0, 1.5, NaN, Infinity, 2 ** 31]) {
        await assert.rejects(go.invoke({ handler: 'echo', method: 'GET', timeoutMs }), /timeoutMs/);
      }
      await assert.rejects(go.invoke({ handler: '../x', method: 'GET' }), /Invalid Go handler ID/);
      for (const name of ['X-Nest-Identity', 'Transfer-Encoding', 'Connection']) {
        await assert.rejects(
          go.invoke({ handler: 'echo', method: 'GET', headers: { [name]: 'x' } }),
          /cannot be forwarded/,
        );
      }
    } finally {
      await t.close();
    }
  });
});
