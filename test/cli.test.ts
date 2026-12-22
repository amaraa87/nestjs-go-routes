import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { CLI, until } from './support.js';

const GOOD = `package route
import "net/http"
func GET(w http.ResponseWriter, r *http.Request) { w.Write([]byte("{}")) }
`;

function project(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'go-routes-'));
  const all = { 'go/go.mod': 'module example.test/cli\n\ngo 1.24\n', ...files };
  for (const [name, text] of Object.entries(all)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  return dir;
}
const cli = (cwd: string, args = ['build'], env = {}) =>
  spawnSync(process.execPath, [CLI, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });

describe('CLI', () => {
  it('builds and generates the same source every time', () => {
    const dir = project({ 'go/routes/b/route.go': GOOD, 'go/routes/a-x/y_z/route.go': GOOD });
    const first = cli(dir);
    assert.equal(first.status, 0, first.stderr);
    assert.match(first.stdout, /GET {4}a-x\/y_z\nGET {4}b\n/);
    const main = join(dir, 'go/.nestjs-go-routes/main.go');
    const text = readFileSync(main, 'utf8');
    assert.equal(cli(dir).status, 0);
    assert.equal(readFileSync(main, 'utf8'), text);
  });

  it('compiles for another platform', () => {
    const dir = project({ 'go/routes/a/route.go': GOOD });
    const res = cli(dir, ['build'], {
      GOOS: 'linux',
      GOARCH: 'amd64',
      CGO_ENABLED: '0',
      CC: 'no-such-compiler',
    });
    assert.equal(res.status, 0, res.stderr);
    const magic = readFileSync(join(dir, 'dist/go-routes')).subarray(0, 4).toString('latin1');
    assert.equal(magic, '\x7fELF');
  });

  it('refuses to run the executable by hand', () => {
    const dir = project({ 'go/routes/a/route.go': GOOD });
    assert.equal(cli(dir).status, 0);
    const res = spawnSync(join(dir, 'dist/go-routes'), { encoding: 'utf8', input: '' });
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /started by nestjs-go-routes|start configuration/);
  });

  it('explains a missing Go toolchain and a missing module', () => {
    const dir = project({ 'go/routes/a/route.go': GOOD });
    const res = cli(dir, ['build'], { PATH: '/nonexistent' });
    assert.equal(res.status, 1);
    assert.match(res.stderr, /Go was not found on PATH/);
    assert.match(cli(dir, ['build', '--module', 'x']).stderr, /go\.mod does not exist/);
  });

  it('keeps the last good executable when a build fails', () => {
    const dir = project({ 'go/routes/a/route.go': GOOD });
    assert.equal(cli(dir).status, 0);
    const before = statSync(join(dir, 'dist/go-routes')).mtimeMs;
    // Valid syntax with the right shape, so that only the compiler can object.
    writeFileSync(
      join(dir, 'go/routes/a/route.go'),
      'package route\nfunc GET(a string, b int) {}\n',
    );
    const res = cli(dir);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /http\.HandlerFunc/);
    assert.equal(statSync(join(dir, 'dist/go-routes')).mtimeMs, before);
  });

  it('rebuilds in dev mode, and survives a compile error', async () => {
    const dir = project({ 'go/routes/a/route.go': GOOD, 'go/routes/a/data.sql': 'a' });
    const child = spawn(process.execPath, [CLI, 'dev'], { cwd: dir });
    let output = '';
    child.stdout.on('data', (d) => (output += d));
    child.stderr.on('data', (d) => (output += d));
    const count = (text: string) => output.split(text).length - 1;
    try {
      await until(() => output.includes('Watching'), 'it watches', 60_000);
      writeFileSync(join(dir, 'go/routes/a/route.go'), 'package route\nfunc GET(');
      await until(() => count('Keeping the last working') === 1, 'it reports the error', 60_000);
      writeFileSync(join(dir, 'go/routes/a/route.go'), `${GOOD}// changed\n`);
      await until(() => count('Built') >= 2, 'it rebuilds', 60_000);
      const before = count('Built');
      writeFileSync(join(dir, 'go/routes/a/data.sql'), 'b');
      await until(() => count('Built') > before, 'it rebuilds for embedded files', 60_000);
    } finally {
      child.kill();
    }
  });
});
