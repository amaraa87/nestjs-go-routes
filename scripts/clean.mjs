import { rmSync } from 'node:fs';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
for (const dir of process.argv.slice(2)) {
  if (!['dist', '.test-dist'].includes(dir)) throw new Error(`refusing to delete ${dir}`);
  rmSync(join(root, dir), { recursive: true, force: true });
}
