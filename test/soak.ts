// Mixed load with disconnects, timeouts, panics and killed processes. Checks that
// every caller gets its own answer and that nothing is left behind.
//
//   npm run test:soak -- [--seconds 180] [--platform express|fastify] [--no-kill]
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomInt } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { Agent, request } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { Controller, Delete, Get, Patch, Post, Put } from '@nestjs/common';
import { GoClient, GoHandler } from '../src/index.js';
import { isAlive, logs, startApp, until, type Platform } from './support.js';

const { values: args } = parseArgs({
  options: {
    seconds: { type: 'string', default: '180' },
    platform: { type: 'string', default: 'express' },
    'no-kill': { type: 'boolean', default: false },
  },
});
const seconds = Number(args.seconds);
const platform = args.platform as Platform;
const WORKERS = 60;
const WARM_UP_MS = 15_000;
/** Longer than a process must live until the restart delays start over. */
const KILL_EVERY_MS = 65_000;

@Controller()
class SoakController {
  @Get('echo') @GoHandler('echo') a() {}
  @Post('echo') @GoHandler('echo') b() {}
  @Put('echo') @GoHandler('echo') c() {}
  @Patch('echo') @GoHandler('echo') d() {}
  @Delete('echo') @GoHandler('echo') e() {}
  @Get('slow') @GoHandler('slow') f() {}
  @Get('panics') @GoHandler('panics') g() {}
  @Get('big') @GoHandler('big') h() {}
}

const agent = new Agent({ keepAlive: true, maxSockets: WORKERS });
const counts: Record<string, number> = {};
/** From when to when Go was down, because this script killed it. */
const outages: { from: number; to: number }[] = [];

interface Answer {
  status: number;
  text: string;
}

/** Resolves with undefined if the request was destroyed after `leaveAfterMs`. */
function send(port: number, method: string, path: string, body?: string, leaveAfterMs?: number) {
  return new Promise<Answer | undefined>((resolve, reject) => {
    let left = false;
    const headers = body === undefined ? {} : { 'content-type': 'application/json' };
    const framing = body === undefined ? {} : { 'content-length': Buffer.byteLength(body) };
    const req = request(
      { host: '127.0.0.1', port, method, path, agent, headers: { ...headers, ...framing } },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => (text += chunk));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, text }));
        res.on('error', (err) => (left ? resolve(undefined) : reject(err)));
      },
    );
    req.on('error', (err) => (left ? resolve(undefined) : reject(err)));
    req.setTimeout(10_000, () => req.destroy(new Error(`no answer to ${method} ${path}`)));
    if (leaveAfterMs !== undefined) {
      setTimeout(() => {
        left = true;
        req.destroy();
        resolve(undefined);
      }, leaveAfterMs);
    }
    req.end(body);
  });
}

async function one(port: number, id: string): Promise<void> {
  const dice = randomInt(100);
  const from = Date.now();
  const check = async (kind: string, status: number, answer: Promise<Answer | undefined>) => {
    const got = await answer;
    if (!got) return void (counts['left'] = (counts['left'] ?? 0) + 1);
    const during = outages.some((o) => o.from <= Date.now() && o.to >= from);
    if (got.status === 503 && during) return void (counts['down'] = (counts['down'] ?? 0) + 1);
    assert.equal(got.status, status, `${kind}: ${got.text}`);
    counts[kind] = (counts[kind] ?? 0) + 1;
    return got;
  };
  if (dice < 65) {
    const method = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'][randomInt(5)] as string;
    const body =
      method === 'GET' ? undefined : JSON.stringify({ id, pad: 'я'.repeat(randomInt(20_000)) });
    const status = method === 'POST' ? 201 : 200;
    const got = await check('echo', status, send(port, method, `/echo?id=${id}`, body));
    if (!got) return;
    const echo = JSON.parse(got.text);
    assert.deepEqual([echo.method, echo.query.id, echo.body], [method, [id], body ?? '']);
  } else if (dice < 89) {
    await check('slow', 200, send(port, 'GET', `/slow?ms=${randomInt(20)}`));
  } else if (dice < 92) {
    // Few, because each one takes a port of this computer for up to a minute.
    await check('left', 0, send(port, 'GET', '/slow?ms=50000', undefined, randomInt(100)));
  } else if (dice < 94) {
    await check('timeout', 504, send(port, 'GET', '/slow?ms=50000'));
  } else if (dice < 97) {
    await check('panic', 500, send(port, 'GET', '/panics'));
  } else {
    await check('too large', 502, send(port, 'GET', '/big'));
  }
}

const memory = () => {
  assert.ok(global.gc, 'run with --expose-gc');
  logs.length = 0;
  global.gc();
  return Math.round(process.memoryUsage().heapUsed / 1024 / 102.4) / 10;
};
const openFiles = () => readdirSync('/dev/fd').length;
const goMb = (pid: number) =>
  Math.round(Number(execFileSync('ps', ['-o', 'rss=', '-p', String(pid)])) / 1024);

async function main() {
  const t = await startApp(
    { controllers: [SoakController] },
    { timeoutMs: 1_000, maxResponseBytes: 100_000 },
    // Fastify allows 1 MiB by itself.
    (app) => {
      if (platform === 'express') (app as any).useBodyParser('json', { limit: '1mb' });
    },
    { bodyParser: platform === 'fastify' },
    platform,
  );
  const go = t.app.get(GoClient, { strict: false }) as any;
  const pids: number[] = [go.supervisor.current.pid];
  const files = openFiles();
  const end = Date.now() + seconds * 1_000;
  let id = 0;
  const load = Promise.all(
    Array.from({ length: WORKERS }, async () => {
      while (Date.now() < end) await one(t.port, String(++id));
    }),
  );
  const finished = load.then(
    () => true,
    () => true,
  );

  await sleep(WARM_UP_MS);
  const before = { heapMb: memory(), files, goMb: goMb(pids[0] as number) };
  while (!(await Promise.race([finished, sleep(KILL_EVERY_MS, false, { ref: false })]))) {
    if (args['no-kill'] || end - Date.now() < 10_000) continue;
    const outage = { from: Date.now(), to: Infinity };
    outages.push(outage);
    process.kill(pids.at(-1) as number, 'SIGKILL');
    await until(() => !go.isReady(), 'the exit is noticed');
    await until(() => go.isReady(), 'Go is back', 10_000);
    outage.to = Date.now();
    pids.push(go.supervisor.current.pid);
  }
  await load;

  const { current } = go.supervisor;
  await until(() => current.running.size === 0, 'every handler has returned', 10_000);
  const left = [current.calls.size, current.queue.size, current.queuedBytes, current.abandoned];
  assert.deepEqual(left, [0, 0, 0, 0], 'calls, queued calls, queued bytes and abandoned calls');
  agent.destroy();
  await sleep(1_000);
  const after = { heapMb: memory(), files: openFiles(), goMb: goMb(pids.at(-1) as number) };
  await t.close();
  await until(() => pids.every((pid) => !isAlive(pid)), 'no Go process is left');
  console.log(JSON.stringify({ platform, seconds, requests: id, counts, before, after, processes: pids.length })); // prettier-ignore
  assert.ok(after.heapMb - before.heapMb < 5, 'the heap grew');
  assert.ok(after.goMb - before.goMb < 20, 'the memory of Go grew');
  assert.ok(after.files <= before.files, 'files or sockets were left open');
  // One that is left keeps Node.js from exiting.
  assert.ok(!process.getActiveResourcesInfo().includes('Timeout'), 'a timer is left');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
