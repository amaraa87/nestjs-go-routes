# Benchmarks

## Results

Apple M6 with 12 cores and 32 GB, macOS 27.2, Node.js 24.24, Go 1.27.5, NestJS 11.2.12 on Express
5.2.1, 15 December 2026. Medians of five 10-second trials after 5 seconds of warmup. These trials are
shorter than the script's default of 30 seconds.
[All tables](../bench/results/mac-m6-2026-12-15.md) ·
[raw data](../bench/results/mac-m6-2026-12-15.json)

| Workload, clients | Requests/s, TypeScript → Go route | CPU ms per request | p95 latency, ms |
| ----------------- | --------------------------------- | ------------------ | --------------- |
| `tiny`, 1         | 33,258 → 13,082 (0.39×)           | 0.016 → 0.068      | 0.039 → 0.093   |
| `tiny`, 10        | 88,842 → 35,000 (0.39×)           | 0.011 → 0.058      | 0.196 → 0.446   |
| `sieve`, 1        | 104 → 149 (1.4×)                  | 10.1 → 6.87        | 10.5 → 7.07     |
| `sieve`, 10       | 103 → 848 (8.2×)                  | 10.2 → 11.2        | 103 → 17.5      |
| `csv`, 1          | 86.5 → 189 (2.2×)                 | 12.2 → 6.43        | 13.8 → 5.60     |
| `csv`, 10         | 89.2 → 814 (9.1×)                 | 11.7 → 11.4        | 200 → 14.6      |

A small TypeScript route, at 50 requests/s while four clients keep the sieve busy:

| The sieve runs in | p50, ms | p95, ms |
| ----------------- | ------- | ------- |
| TypeScript        | 45.6    | 61.9    |
| Go                | 2.17    | 2.29    |

### What this says

- **The bridge costs about 0.05 ms of CPU per call.** A route that does nothing else handles 61%
  fewer requests through it.
- **Go saved at most 1.9× in CPU time**, for `csv` with one client. For `sieve` it was 1.5×. With 10
  clients on 12 cores there was no saving, and the sieve used 10% more. We did not look into why;
  slower efficiency cores and shared memory bandwidth are likely reasons. Do not expect a smaller CPU bill from these workloads.
- **The throughput comes from using more cores.** One Node.js process computes on one core. Several
  Node.js processes or worker threads would also use more of them; that is not measured here.
- **The other routes gain the most.** Heavy work no longer blocks the event loop.
- **Memory goes up.** Node.js and Go together used 418 MB in `sieve` with 10 clients, against 301 MB
  for Node.js alone.
- With 50 clients, 55 requests to the TypeScript version hit the 10-second limit of the load
  generator, over all trials of `sieve` and `csv`. None did with Go.

These are two synthetic workloads on one Mac that also ran the load generator and
some light work. A route that mostly waits for a database will look more like `tiny`.

## Method

`npm run bench` starts three servers that run the same workloads with the same algorithms:

- **Nest, TypeScript**: an ordinary Nest controller on Express
- **Nest, Go route**: the same application, with `@GoHandler()` on the same routes
- **Go only**: the same Go handlers on `net/http`, without Nest

| Workload | What it does                                                                |
| -------- | --------------------------------------------------------------------------- |
| `tiny`   | Returns `{"status":"ok"}`. What remains is the cost of the bridge           |
| `sieve`  | Counts the primes up to 5,000,000                                           |
| `csv`    | Splits 50,000 CSV rows, 2 MB in memory, and aggregates them into 200 groups |

Both Nest applications have a guard on these routes. The run stops if the three servers do not
return exactly the same bytes. Each workload is measured as fast as possible with 1, 10 and 50
clients, and at a fixed rate that is half of what the TypeScript version can do. A last, mixed
workload measures a small TypeScript route while the sieve keeps the server busy.

- CPU time is what the operating system reports for the server processes, Node.js and Go together.
  The load generator is not included.
- At a fixed rate, latency counts from the moment a request was due, so a queue cannot hide.
- The order of the servers rotates between trials.
- The load generator runs on the same machine and competes for its cores. This matters most for
  `tiny` and for 50 clients.

## Run it

In the repository root, with Node.js and Go installed:

```sh
npm ci
npm run bench -- --trials 5 --duration 30 --warmup 10 --name my-machine
```

It writes `bench/results/my-machine.json` with every trial, and `my-machine.md` with tables. This
takes about two hours. With `--duration 10 --warmup 5` it takes about 40 minutes.
