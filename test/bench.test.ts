import assert from 'node:assert/strict';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, it } from 'node:test';
import { ROOT } from './support.js';

describe('benchmark report', () => {
  const sample = { rps: 50, p50: 1, p95: 2, p99: 3, errors: 0, timeouts: 0, peakRssMb: 100 };
  const table = async (samples: object[]): Promise<string[]> => {
    const { toMarkdown } = await import(pathToFileURL(join(ROOT, 'bench/report.mjs')).href);
    const cells = [{ kind: 'mixed', workload: 'light', rate: 50, samples: { 'nest-ts': samples } }];
    const lines = (toMarkdown({ environment: {}, cells }) as string).split('\n');
    const cellsOf = (line?: string) => line?.split('|').map((c) => c.trim()) ?? [];
    const [head, , row] = lines.slice(lines.findIndex((l) => l.includes('req/s |')));
    return cellsOf(head).map((name, i) => `${name}: ${cellsOf(row)[i]}`);
  };

  it('counts the failures of the light and of the heavy route separately', async () => {
    const heavy = { ...sample, rps: 4, p95: 900, errors: 3, timeouts: 1 };
    const row = await table([{ ...sample, heavy }]);
    for (const expected of ['failed: 0', 'heavy req/s: 4.00', 'heavy failed: 4']) {
      assert.ok(row.includes(expected), `${expected} in ${row.join(', ')}`);
    }
    assert.ok(row.includes('heavy p95 ms: 900'), row.join(', '));
  });

  it('does not invent the failures of a file that did not keep them', async () => {
    const row = await table([{ ...sample, heavyRps: 4 }]);
    assert.ok(row.includes('heavy req/s: 4.00'), row.join(', '));
    assert.ok(row.includes('heavy failed: –'), row.join(', '));
  });
});
