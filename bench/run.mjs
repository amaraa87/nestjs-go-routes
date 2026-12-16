// Compares plain Nest, Nest with Go routes, and plain Go. See docs/benchmarks.md.
//
//   npm run bench -- [--trials 5] [--duration 30] [--warmup 10] [--name my-machine]
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { toMarkdown } from './report.mjs';

const { values: args } = parseArgs({
  options: {
    trials: { type: 'string', default: '5' },
    duration: { type: 'string', default: '30' },
    warmup: { type: 'string', default: '10' },
    name: { type: 'string', default: 'latest' },
  },
});
const trials = Number(args.trials);
const duration = Number(args.duration);
const warmup = Number(args.warmup);

const root = resolve(import.meta.dirname, '..');
const work = join(root, 'bench/.work');
const goDir = join(root, 'bench/go');
const IMPLEMENTATIONS = ['nest-ts', 'nest-go', 'pure-go'];
const WORKLOADS = ['tiny', 'sieve', 'csv'];
const CONCURRENCY = [1, 10, 50];
const PORTS = { 'nest-ts': 4601, 'nest-go': 4602, 'pure-go': 4603 };

const run = (cmd, argv, cwd = root) =>
  execFileSync(cmd, argv, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim();

// Build.
mkdirSync(work, { recursive: true });
run('npm', ['run', 'build']);
run(process.execPath, ['node_modules/typescript/bin/tsc', '-p', 'bench/tsconfig.json']);
const binary = join(work, 'go-routes');
run(process.execPath, ['dist/cli.js', 'build', '--module', goDir, '--out', binary]);
run('go', ['build', '-trimpath', '-o', join(work, 'pure'), './pure'], goDir);
run('go', ['build', '-trimpath', '-o', join(work, 'load'), './load'], goDir);

// A fixed data set: the same seed gives the same file everywhere.
const csv = join(work, 'orders.csv');
{
  let seed = 42;
  const next = (n) => (seed = (seed * 48271) % 2147483647) % n;
  const regions = ['north', 'south', 'east', 'west', 'central'];
  const lines = ['id,date,region,product,quantity,cents'];
  for (let i = 1; i <= 50_000; i++) {
    const date = `2026-${String(next(12) + 1).padStart(2, '0')}-${String(next(28) + 1).padStart(2, '0')}`;
    lines.push(
      `${i},${date},${regions[next(5)]},product-${next(40)},${next(20) + 1},${next(50_000)}`,
    );
  }
  writeFileSync(csv, lines.join('\n') + '\n');
}

// Start all three. The ones that are not being measured are idle.
const children = [];
function start(name, cmd, argv, env) {
  const child = spawn(cmd, argv, {
    cwd: root,
    stdio: 'inherit',
    env: {
      ...process.env,
      NODE_ENV: 'production',
      BENCH_CSV: csv,
      BENCH_BINARY: binary,
      PORT: String(PORTS[name]),
      ...env,
    },
  });
  children.push(child);
  return child;
}
const servers = {
  'nest-ts': start('nest-ts', process.execPath, ['bench/.work/app/main.js'], { BENCH_MODE: 'ts' }),
  'nest-go': start('nest-go', process.execPath, ['bench/.work/app/main.js'], { BENCH_MODE: 'go' }),
  'pure-go': start('pure-go', join(work, 'pure'), [], {}),
};
process.on('exit', () => children.forEach((c) => c.kill()));
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => process.exit(1));

const url = (name, path) => `http://127.0.0.1:${PORTS[name]}/${path}`;
const pids = {};
for (const name of IMPLEMENTATIONS) {
  for (let i = 0; !(await fetch(url(name, 'light')).catch(() => undefined))?.ok; i++) {
    if (i > 100) throw new Error(`${name} did not start`);
    await sleep(100);
  }
  pids[name] = [servers[name].pid];
}
pids['nest-go'].push(Number(run('pgrep', ['-P', String(servers['nest-go'].pid)])));

// No comparison means anything unless all three give the same answer.
for (const workload of WORKLOADS) {
  const bodies = await Promise.all(
    IMPLEMENTATIONS.map(async (name) => (await fetch(url(name, workload))).text()),
  );
  assert.equal(new Set(bodies).size, 1, `${workload}: responses differ`);
  console.log(`${workload}: ${bodies[0].slice(0, 90)}`);
}

/** CPU seconds and resident bytes of each process, as the OS reports them. */
function usage(list) {
  if (process.platform === 'linux') {
    const ticks = 100;
    return list.map((pid) => {
      const f = readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1].split(' ');
      return { cpu: (Number(f[11]) + Number(f[12])) / ticks, rss: Number(f[21]) * 4096 };
    });
  }
  return list.map((pid) => {
    const [time, rss] = run('ps', ['-o', 'time=,rss=', '-p', String(pid)]).split(/\s+/);
    const cpu = time.split(':').reduce((total, part) => total * 60 + Number(part), 0);
    return { cpu, rss: Number(rss) * 1024 };
  });
}

function load(name, path, { concurrency, seconds, rate = 0 }) {
  const child = spawn(
    join(work, 'load'),
    ['-url', url(name, path), '-c', concurrency, '-d', `${seconds}s`, '-rate', rate].map(String),
    { stdio: ['ignore', 'pipe', 'inherit'] },
  );
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  return new Promise((r, reject) =>
    // Unlike 'exit', 'close' comes after all output has been read.
    child.on('close', (code) => {
      try {
        if (code !== 0) throw new Error(`load exited with code ${code}`);
        r(JSON.parse(out));
      } catch (err) {
        reject(err);
      }
    }),
  );
}

const loopDelay = async (name) =>
  name === 'pure-go' ? undefined : (await fetch(url(name, 'loop'))).json();

async function measure(name, body) {
  await loopDelay(name);
  const before = usage(pids[name]);
  let peak = 0;
  const sampler = setInterval(() => {
    peak = Math.max(
      peak,
      usage(pids[name]).reduce((sum, u) => sum + u.rss, 0),
    );
  }, 500);
  const result = await body();
  clearInterval(sampler);
  const after = usage(pids[name]);
  const cpu = after.map((u, i) => u.cpu - before[i].cpu);
  return {
    ...result,
    cpuSeconds: name === 'nest-go' ? { node: cpu[0], go: cpu[1] } : { total: cpu[0] },
    cpuMsPerRequest: (cpu.reduce((a, b) => a + b) * 1000) / result.success,
    peakRssMb: peak / 1024 / 1024,
    eventLoopDelayMs: await loopDelay(name),
  };
}

const cells = [];
async function cell(info, body, warm) {
  const samples = Object.fromEntries(IMPLEMENTATIONS.map((name) => [name, []]));
  for (const name of IMPLEMENTATIONS) await warm(name);
  for (let trial = 0; trial < trials; trial++) {
    // Rotate the order so that heat or background work does not favour one.
    for (let i = 0; i < IMPLEMENTATIONS.length; i++) {
      const name = IMPLEMENTATIONS[(i + trial) % IMPLEMENTATIONS.length];
      await sleep(300);
      samples[name].push(await measure(name, () => body(name)));
    }
  }
  cells.push({ ...info, samples });
  console.log(`done: ${JSON.stringify(info)}`);
}

const environment = {
  date: new Date().toISOString(),
  command: `npm run bench -- --trials ${trials} --duration ${duration} --warmup ${warmup} --name ${args.name}`,
  commit: run('git', ['rev-parse', 'HEAD']),
  uncommittedChanges: run('git', ['status', '--porcelain']) !== '',
  os: `${os.type()} ${os.release()}`,
  arch: os.arch(),
  cpu: os.cpus()[0].model,
  cores: os.availableParallelism(),
  memoryGb: Math.round(os.totalmem() / 2 ** 30),
  loadAverageAtStart: os.loadavg().map((n) => Number(n.toFixed(2))),
  node: process.version,
  go: run('go', ['env', 'GOVERSION']),
  ...Object.fromEntries(
    ['@nestjs/core', 'express'].map((name) => [
      name,
      createRequire(join(root, 'package.json'))(`${name}/package.json`).version,
    ]),
  ),
  trials,
  duration,
  warmup,
  loadGenerator: 'bench/go/load, on the same machine',
  latencies: 'of all requests, failed ones as the slowest',
};

const median = (list) => list.toSorted((a, b) => a - b)[Math.floor(list.length / 2)];

for (const workload of WORKLOADS) {
  for (const concurrency of CONCURRENCY) {
    await cell(
      { kind: 'saturation', workload, concurrency },
      (name) => load(name, workload, { concurrency, seconds: duration }),
      (name) => load(name, workload, { concurrency, seconds: warmup }),
    );
  }
  // Equal load: half of what the TypeScript version can do.
  const ten = cells.find((c) => c.workload === workload && c.concurrency === 10);
  const rate = Math.max(1, Math.round(median(ten.samples['nest-ts'].map((s) => s.rps)) / 2));
  await cell(
    { kind: 'equal-load', workload, rate },
    (name) => load(name, workload, { concurrency: 50, seconds: duration, rate }),
    (name) => load(name, workload, { concurrency: 50, seconds: warmup, rate }),
  );
}

// A light TypeScript route while four clients keep the heavy one busy.
const mixed = async (name, seconds) => {
  const heavy = load(name, 'sieve', { concurrency: 4, seconds });
  const light = await load(name, 'light', { concurrency: 20, seconds, rate: 50 });
  return { ...light, heavy: await heavy };
};
await cell(
  { kind: 'mixed', workload: 'light', rate: 50 },
  (name) => mixed(name, duration),
  (name) => mixed(name, warmup),
);

const results = { environment, cells };
const base = join(root, 'bench/results', args.name);
mkdirSync(join(root, 'bench/results'), { recursive: true });
writeFileSync(`${base}.json`, `${JSON.stringify(results, null, 1)}\n`);
writeFileSync(`${base}.md`, toMarkdown(results));
console.log(`Wrote bench/results/${args.name}.json and .md`);
process.exit(0);
