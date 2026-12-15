// The TypeScript half of the workloads in bench/go/routes. Both halves use the
// same algorithm and neither is tuned beyond what one would normally write.
import { readFileSync } from 'node:fs';

const LIMIT = 5_000_000;

export function sieve() {
  const composite = new Uint8Array(LIMIT + 1);
  let count = 0;
  let checksum = 0;
  for (let i = 2; i <= LIMIT; i++) {
    if (composite[i] !== 0) continue;
    count++;
    checksum = (checksum * 31 + i) % 1_000_003;
    for (let j = i * i; j <= LIMIT; j += i) composite[j] = 1;
  }
  return { limit: LIMIT, count, checksum };
}

const data = readFileSync(process.env.BENCH_CSV as string, 'utf8');

interface Group {
  key: string;
  orders: number;
  quantity: number;
  cents: number;
}

export function aggregate() {
  const groups = new Map<string, Group>();
  let rows = 0;
  for (const [i, line] of data.split('\n').entries()) {
    if (i === 0 || line === '') continue;
    const f = line.split(',') as [string, string, string, string, string, string];
    const quantity = Number(f[4]);
    const cents = Number(f[5]);
    const key = `${f[2]}/${f[3]}`;
    let g = groups.get(key);
    if (!g) groups.set(key, (g = { key, orders: 0, quantity: 0, cents: 0 }));
    g.orders++;
    g.quantity += quantity;
    g.cents += quantity * cents;
    rows++;
  }
  const sorted = [...groups.values()].sort((a, b) => (a.key < b.key ? -1 : 1));
  return { rows, groups: sorted };
}
