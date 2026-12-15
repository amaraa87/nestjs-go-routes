// Installs the packed library into examples/basic, as a user would install it,
// then runs the application.
//
//   node scripts/example.mjs demo    start it on port 3000
//   node scripts/example.mjs smoke   start it without Go on PATH and check it
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { accessSync, constants, mkdirSync } from 'node:fs';
import { delimiter, join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const example = join(root, 'examples/basic');
const artifacts = join(root, 'artifacts');
const mode = process.argv[2];
const port = process.env.PORT ?? (mode === 'smoke' ? '3107' : '3000');

const npm = (args, cwd) =>
  execFileSync('npm', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });

mkdirSync(artifacts, { recursive: true });
const [{ filename }] = JSON.parse(
  npm(['pack', '--json', '--silent', '--pack-destination', artifacts], root).replace(
    /^[^[]*(?=\[\s*\{)/,
    '',
  ),
);
npm(['ci', '--no-audit', '--no-fund'], example);
npm(['install', '--no-save', '--no-audit', '--no-fund', join(artifacts, filename)], example);
console.log(npm(['run', 'build'], example));

if (mode === 'demo') {
  console.log(`Try these in another terminal:

  curl -i localhost:${port}/health
  curl -i localhost:${port}/reports/export
  curl -i -H 'Authorization: Bearer demo-token' 'localhost:${port}/reports/export?month=1&month=2'
  curl -i -H 'Authorization: Bearer demo-token' --json '{"amounts":[1,2.5]}' localhost:${port}/reports/summary
`);
  const app = start(process.env.PATH, 'inherit');
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => app.kill('SIGTERM'));
  app.on('exit', (code) => process.exit(code ?? 0));
} else if (mode === 'smoke') {
  await smoke();
} else {
  throw new Error('usage: node scripts/example.mjs demo|smoke');
}

function start(path, stdio) {
  return spawn(process.execPath, ['dist/main.js'], {
    cwd: example,
    env: { ...process.env, PATH: path, PORT: port },
    stdio,
  });
}

async function smoke() {
  const hasGo = (dir) => {
    try {
      accessSync(join(dir, 'go'), constants.X_OK);
      return true;
    } catch {
      return false;
    }
  };
  const pathWithoutGo = process.env.PATH.split(delimiter)
    .filter((dir) => !hasGo(dir))
    .join(delimiter);
  const app = start(pathWithoutGo, ['ignore', 'pipe', 'inherit']);
  const exited = new Promise((r) => app.once('exit', (code, signal) => r({ code, signal })));
  const base = `http://127.0.0.1:${port}`;
  const auth = { authorization: 'Bearer demo-token' };
  const read = async (path, init) => {
    const res = await fetch(base + path, init);
    return [res.status, await res.json()];
  };
  try {
    const deadline = Date.now() + 20_000;
    while (!(await fetch(`${base}/health/ready`).catch(() => undefined))?.ok) {
      if (app.exitCode !== null || Date.now() > deadline) throw new Error('did not start');
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.deepEqual(await read('/health'), [200, { status: 'ok', runtime: 'typescript' }]);
    assert.equal((await read('/reports/export'))[0], 401);
    assert.deepEqual(await read('/reports/export?month=1&month=2', { headers: auth }), [
      200,
      { runtime: 'go', requestedBy: 'Demo User', months: ['1', '2'] },
    ]);
    const post = (body) => ({
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    assert.deepEqual(await read('/reports/summary', post({ amounts: [1, 2.5] })), [
      201,
      { runtime: 'go', count: 2, total: 3.5 },
    ]);
    assert.equal((await read('/reports/summary', post({})))[0], 422);
    assert.deepEqual(await read('/reports/forecast/2026', { headers: auth }), [
      200,
      { requestedYear: 2026, forecast: { runtime: 'go', from: 2026, to: 2030 } },
    ]);
    const status = async (path, init) => (await fetch(base + path, init)).status;
    assert.equal(await status('/reports/summary', post({ amounts: [1e308, 1e308] })), 422);
    assert.equal(await status(`/reports/forecast/${'9'.repeat(20)}`, { headers: auth }), 400);
    assert.equal((await read('/reports/forecast/soon', { headers: auth }))[0], 400);
    assert.deepEqual(await read('/reports/history', { headers: auth }), [
      200,
      { runtime: 'typescript' },
    ]);
  } finally {
    app.kill('SIGTERM');
  }
  const { code, signal } = await exited;
  assert.ok(code === 0 || signal === 'SIGTERM', `exit code ${code}`);
  console.log('Example passed: packed tarball, production start, no Go on PATH.');
}
