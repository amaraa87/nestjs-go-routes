# Benchmarks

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
