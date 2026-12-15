// Turns a results file into tables: node bench/report.mjs bench/results/x.json
import { readFileSync } from 'node:fs';

const NAMES = { 'nest-ts': 'Nest, TypeScript', 'nest-go': 'Nest, Go route', 'pure-go': 'Go only' };

const format = (n) =>
  n >= 100 ? String(Math.round(n)) : n >= 10 ? n.toFixed(1) : n >= 1 ? n.toFixed(2) : n.toFixed(3);

/** Median, with the range over all trials. */
function summary(samples, pick) {
  const list = samples.map(pick).toSorted((a, b) => a - b);
  const mid = format(list[Math.floor(list.length / 2)]);
  return list.length === 1 ? mid : `${mid} (${format(list[0])}–${format(list.at(-1))})`;
}

function table(cell) {
  const mixed = cell.kind === 'mixed';
  const lines = [
    `| | req/s | CPU ms/req | p50 ms | p95 ms | p99 ms | loop delay p99 ms | RSS MB | failed |${mixed ? ' heavy req/s |' : ''}`,
    `|---|---|---|---|---|---|---|---|---|${mixed ? '---|' : ''}`,
  ];
  for (const [name, samples] of Object.entries(cell.samples)) {
    const failed = samples.reduce((sum, s) => sum + s.errors + s.timeouts, 0);
    const row = [
      NAMES[name],
      summary(samples, (s) => s.rps),
      // In the mixed workload most of the CPU goes to the other route.
      mixed ? '–' : summary(samples, (s) => s.cpuMsPerRequest),
      summary(samples, (s) => s.p50),
      summary(samples, (s) => s.p95),
      summary(samples, (s) => s.p99),
      samples[0].eventLoopDelayMs ? summary(samples, (s) => s.eventLoopDelayMs.p99) : '–',
      summary(samples, (s) => s.peakRssMb),
      failed,
      ...(mixed ? [summary(samples, (s) => s.heavyRps)] : []),
    ];
    lines.push(`| ${row.join(' | ')} |`);
  }
  return lines.join('\n');
}

const title = (c) =>
  ({
    saturation: `${c.workload}, ${c.concurrency} client(s), as fast as possible`,
    'equal-load': `${c.workload}, fixed at ${c.rate} req/s`,
    mixed: `light TypeScript route at ${c.rate} req/s, while 4 clients run sieve`,
  })[c.kind];

export function toMarkdown({ environment, cells }) {
  const env = Object.entries(environment).map(([k, v]) => `| ${k} | ${v} |`);
  return [
    'Each figure is the median over the trials, with the range in parentheses.',
    ['| | |', '|---|---|', ...env].join('\n'),
    ...cells.map((c) => `### ${title(c)}\n\n${table(c)}`),
    '',
  ].join('\n\n');
}

if (process.argv[1] === import.meta.filename) {
  console.log(toMarkdown(JSON.parse(readFileSync(process.argv[2], 'utf8'))));
}
