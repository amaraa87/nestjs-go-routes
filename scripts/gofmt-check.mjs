import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';

const out = execFileSync(
  'gofmt',
  ['-l', 'cmd', 'internal', 'test/fixtures', 'examples/basic/go', 'bench'],
  { cwd: resolve(import.meta.dirname, '..'), encoding: 'utf8' },
);
if (out) {
  console.error(`gofmt needed:\n${out}`);
  process.exit(1);
}
