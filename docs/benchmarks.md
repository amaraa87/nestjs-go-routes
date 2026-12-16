# Benchmarks

## Results

Apple M6 with 12 cores and 32 GB, macOS 27.2, Node.js 24.24, Go 1.27.5, NestJS 11.2.12 on Express
5.2.1, 15 December 2026. Medians of five 10-second trials after 5 seconds of warmup. These trials are
shorter than the script's default of 30 seconds.
[All tables](../bench/results/mac-m6-2026-12-15-v2.md) ·
[raw data](../bench/results/mac-m6-2026-12-15-v2.json)

| Workload, clients | Requests/s, TypeScript → Go route | CPU ms per request | p95 latency, ms |
| ----------------- | --------------------------------- | ------------------ | --------------- |
| `tiny`, 1         | 34,254 → 19,188 (0.56×)           | 0.015 → 0.045      | 0.038 → 0.064   |
| `tiny`, 10        | 94,808 → 59,234 (0.62×)           | 0.010 → 0.032      | 0.187 → 0.279   |
| `sieve`, 1        | 104 → 149 (1.4×)                  | 10.2 → 6.83        | 10.8 → 6.99     |
| `sieve`, 10       | 103 → 840 (8.2×)                  | 10.3 → 11.2        | 103 → 18.3      |
| `csv`, 1          | 87.7 → 190 (2.2×)                 | 12.0 → 6.28        | 13.7 → 5.53     |
| `csv`, 10         | 89.2 → 804 (9.0×)                 | 11.7 → 11.5        | 201 → 14.6      |

A small TypeScript route, at 50 requests/s while four clients keep the sieve busy:

| The sieve runs in | p50, ms | p95, ms |
| ----------------- | ------- | ------- |
| TypeScript        | 44.8    | 61.9    |
| Go                | 2.14    | 2.30    |

The results are from commit `c413b5a`. The next two commits changed how calls are counted. In a shorter
comparison of `tiny` it was up to 3% slower with 1 and 10 clients, and the same with 50.

### What this says

- **The bridge costs 0.02 to 0.03 ms of CPU per call.** A route that does nothing else handles 38%
  fewer requests through it.
- **Go saved at most 1.9× in CPU time**, for `csv` with one client. For `sieve` it was 1.5×. With 10
  clients on 12 cores there was no saving, and the sieve used 9% more. We did not look into why;
  slower efficiency cores and shared memory bandwidth are likely reasons. Do not expect a smaller CPU
  bill from these workloads.
- **The throughput comes from using more cores.** One Node.js process computes on one core. Several
  Node.js processes or worker threads would also use more of them; that is not measured here.
- **The other routes gain the most.** Heavy work no longer blocks the event loop.
- **Memory goes up.** Node.js and Go together used 431 MB in `sieve` with 10 clients, against 302 MB
  for Node.js alone.
- With 50 clients, 54 requests to the TypeScript version hit the 10-second limit of the load
  generator, over all trials of `sieve` and `csv`. None did with Go.

### What the socket changed

Until commit `7eea047` the bridge sent HTTP requests over loopback TCP. Measured the same way on the
same day ([tables](../bench/results/mac-m6-2026-12-15.md)), Go route only:

| `tiny`, clients | HTTP, requests/s | Socket, requests/s | CPU ms per request |
| --------------- | ---------------- | ------------------ | ------------------ |
| 1               | 13,082           | 19,188 (1.5×)      | 0.068 → 0.045      |
| 10              | 35,000           | 59,234 (1.7×)      | 0.058 → 0.032      |
| 50              | 35,631           | 60,887 (1.7×)      | 0.057 → 0.026      |

Requests per second of the heavy workloads changed by less than 2%. The bridge is a small part of them.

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
- Requests that fail count as the slowest ones. The results above are from before this was so: their
  latencies are those of successful requests only.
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
