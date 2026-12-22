# nestjs-go-routes

Write individual NestJS routes in Go. Your guards, routing, TypeScript controllers and deployment
stay as they are.

```ts
@Controller('reports')
@UseGuards(ReportsGuard) // still runs in Nest, before Go
export class ReportsController {
  @Get('export')
  @GoHandler('reports/export') // answered by go/routes/reports/export/route.go
  exportReport() {
    throw new Error('Go handler was not bound');
  }

  @Get('history') // an ordinary TypeScript route
  history() {
    return { runtime: 'typescript' };
  }
}
```

```go
// go/routes/reports/export/route.go
package route

import (
	"encoding/json"
	"net/http"
)

func GET(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(map[string]string{"runtime": "go"})
}
```

All handlers are compiled into one executable. Nest starts it once, keeps it running, and calls it
over a private socket. You deploy Node.js and that executable. Go itself is only needed
to build.

> **Status: young.** It has run in one production application since December 2026, for one report.
> Before 1.0, a minor version may change the API: see the [changelog](CHANGELOG.md). It is not on npm
> yet.

## Is it worth it?

Often not. On an Apple M6 with 12 cores we measured:

| Route                                    | TypeScript   | Go route     |                  |
| ---------------------------------------- | ------------ | ------------ | ---------------- |
| Tiny JSON, 10 clients                    | 94,808 req/s | 59,234 req/s | **1.6× slower**  |
| CSV aggregation, 1 client                | 12.0 ms CPU  | 6.3 ms CPU   | 1.9× less CPU    |
| CSV aggregation, 10 clients              | 89 req/s     | 804 req/s    | 9× more requests |
| CSV aggregation, 10 clients              | 11.7 ms CPU  | 11.5 ms CPU  | no CPU saving    |
| Small TypeScript route during heavy work | 44.8 ms p50  | 2.1 ms p50   | event loop free  |

Go helps a route that keeps the CPU busy, mostly because the work leaves the event loop of Node.js
and can use other cores. Routes that return small JSON or wait for a few
database rows get slower. A handler that reads many rows itself and returns a small result can gain,
because Node.js then never sees the rows. Measure
your own route first. See [the benchmarks](docs/benchmarks.md) for everything, including the limits
of these numbers.

## Try the demo

You need Node.js 22.12 or newer and Go 1.24 or newer. In the repository root:

```sh
git clone https://github.com/amaraa87/nestjs-go-routes
cd nestjs-go-routes
npm ci
npm run demo
```

In another terminal:

```sh
curl -i localhost:3000/health           # TypeScript
curl -i localhost:3000/reports/export   # 401 from the Nest guard, Go is not called
curl -i -H 'Authorization: Bearer demo-token' 'localhost:3000/reports/export?month=1&month=2'
```

The source is in [`examples/basic`](examples/basic).

## Add it to your application

1. Install it. Until it is on npm, build a tarball and install that:

   ```sh
   # in a clone of this repository
   npm ci && npm pack
   # in your application
   npm install ../nestjs-go-routes/nestjs-go-routes-0.4.0.tgz
   ```

   If you commit that file, check its version number when you replace it: pnpm keeps the installed
   package if the file name is the same.

2. Create a Go module next to `src`, and a handler in it:

   ```sh
   mkdir -p go/routes/reports/export
   (cd go && go mod init example.com/my-app)
   # write go/routes/reports/export/route.go, as above
   ```

3. Import the module once, in your root module. It is global.

   ```ts
   @Module({
     imports: [GoRoutesModule.forRoot({ binary: './dist/go-routes', timeoutMs: 5000 })],
   })
   export class AppModule {}
   ```

4. Build Go after Nest, because `nest build` can empty `dist`:

   ```json
   { "scripts": { "build": "nest build && nestjs-go-routes build" } }
   ```

5. Call `app.enableShutdownHooks()` in `main.ts`, or call `app.close()` yourself on `SIGTERM`, so
   that running requests can finish.

The handler ID is the folder of `route.go` below `go/routes`. Folder names may have lowercase
letters, digits, `-` and `_`. A file can export `GET`, `POST`, `PUT`, `PATCH` and `DELETE`. `GET`
also answers `HEAD`, and is the only one that refuses a request body. A handler has no URL of its own:
only a Nest route can expose it.

## Validate with DTOs, then call Go

`@GoHandler()` replaces the whole method, so parameter pipes would not run. Routes that have
parameters are therefore refused at startup. Keep the method and call Go from it instead:

```ts
constructor(private readonly go: GoClient) {}

@Post('forecast')
async forecast(@Body() dto: ForecastDto, @Req() req: AuthenticatedRequest) {
  const result = await this.go.invoke({
    handler: 'reports/forecast',
    method: 'POST',
    body: { year: dto.year }, // named fields, so that nothing unexpected reaches Go
    identity: req.user, // the module's `identity` option does not apply here
  });
  if (result.status >= 400) throw new HttpException(result.text, result.status);
  return result.json();
}
```

`invoke()` resolves for every status that the handler chose, so check `result.status`. It throws an
`HttpException` in the cases under [Failures](#failures). After a 499, 500, 502, 503 or 504 the
handler may already have done its work, so do not simply call it again. Only a `GoOverloadedException`
(503) says for certain that it never ran. An unknown handler ID throws a plain
`Error`, and only when it is called: the check at startup covers `@GoHandler()` routes alone.

## What a Go handler receives

This is what `@GoHandler()` routes send. `GoClient.invoke()` takes nothing from the current
request, not even its cancellation, and ignores the options `identity`, `forwardRequestHeaders` and
`forwardRawBody`. Pass what Go needs: the `GoInvocation` type in
[`src/go-client.ts`](src/go-client.ts) documents every field, including `signal` and `rawBody`.

| In Go                             | Value                                                                    |
| --------------------------------- | ------------------------------------------------------------------------ |
| `r.Method`, `r.URL`               | As the client sent them, with repeated query keys                        |
| `r.PathValue("id")`               | Parameters of the Nest route, decoded                                    |
| `r.Body`                          | The JSON body, see below                                                 |
| `r.Header`                        | `Accept`, `Accept-Language`, `X-Request-Id`, trace headers, and your own |
| `r.Header.Get("X-Nest-Identity")` | JSON from the `identity` option. A client cannot set it                  |
| `r.Context()`                     | Ends at the deadline or when the client disconnects                      |

Cookies and `Authorization` are not forwarded by default. Tell Go who the caller is like this:

```ts
GoRoutesModule.forRoot({
  binary: './dist/go-routes',
  identity: (context) => context.switchToHttp().getRequest().user, // set by your guard
});
```

It may return a promise. The time that takes counts towards `timeoutMs`, and Go is not called if the
deadline passes or the client leaves in the meantime.

Nest has already parsed the body, so Go receives it serialized again: whitespace and duplicate keys
are lost and **integers above 2^53 are rounded**. If that matters, set `forwardRawBody: true` and
create the application with `{ rawBody: true }`.

**Do not authorize on a body that Go reads again.** `encoding/json` ignores the case of field names
and the last one wins. For `{"accountId":1,"ACCOUNTID":2}` a guard sees account 1 in
`req.body.accountId`, and a Go struct gets account 2. This happens at any depth, and
validating a DTO does not prevent it by default. Let Go take everything that decides access from
`X-Nest-Identity`, and treat the body as untrusted input. If you call `GoClient` yourself, build its
`body` from single values such as `{ accountId: dto.accountId }`, not from whole objects.

## What Nest still does

| Runs                                             | Does not run                                                 |
| ------------------------------------------------ | ------------------------------------------------------------ |
| Middleware, CORS, body parser                    | The controller method                                        |
| Global, controller and method guards             | Parameter pipes: refused at startup                          |
| Global and controller interceptors               | Method interceptors above `@GoHandler()`: refused at startup |
| `@HttpCode()`, if Go does not call `WriteHeader` | `@Redirect()`, `@Render()`, `@Sse()`: refused at startup     |
| Exception filters, for failures of the bridge    | Exception filters, for a 4xx or 5xx that Go wrote            |

Interceptors see the response of Go as a JSON string, not as an object. Swagger cannot see Go types,
and Go cannot inject Nest providers.

## Failures

| What happened                                               | Client gets |
| ----------------------------------------------------------- | ----------- |
| Request body is not `application/json`                      | 415         |
| Request body is over `maxRequestBytes`                      | 413         |
| Handler panicked                                            | 500         |
| Response is too large, invalid JSON, or an unsupported type | 502         |
| Go process is down                                          | 503         |
| Too many calls wait for a place: see `maxQueuedCalls`       | 503         |
| Handler and `identity` took longer than `timeoutMs`         | 504         |
| Client disconnected, or the `signal` of `invoke()` aborted  | 499         |

Details go to the log and never to the client. Calls are never retried. After a crash the process is
started again, five times with increasing delays and then once a minute. A process that stops
answering is killed about five seconds after a call to it timed out, and replaced the same way. With
restarts switched off it is not killed, because nothing would replace it.

A panic in a handler fails that call alone. As in any Go server, a panic in a goroutine that the
handler started ends the process instead, and every running call gets 503. Recover in those
goroutines.

By default the application does not start without a working Go process. With `required: false` it
does: the Go routes answer 503 and the process is tried again as after a crash. That suits an
application whose other routes matter more, or that can do the work without Go:

```ts
if (this.go.isReady()) {
  try {
    const res = await this.go.invoke({ handler: 'report', method: 'GET' });
    if (res.status === 200) return res.json();
  } catch {
    // Go is down or too slow.
  }
}
return this.slowerReport(); // Only for work that is safe to do twice.
```

Pass `r.Context()` to everything that can block. A handler that ignores it keeps running after the
504 and keeps its place in `maxConcurrentCalls`. `GoClient.isReady()`, for use in a readiness check,
is false while the process is down or has lost its connection, while such handlers have taken every
place, and from about 1.5 seconds after a call timed out until the process answers again. A process
that hangs while nothing calls it is not noticed.

## Options

| Option                   | Default        |                                                                   |
| ------------------------ | -------------- | ----------------------------------------------------------------- |
| `binary`                 | required       | Path of the executable, relative to the working directory         |
| `required`               | `true`         | Whether the application must not start without Go                 |
| `timeoutMs`              | 5000           | Deadline of one call                                              |
| `startupTimeoutMs`       | 10000          | How long the process may take to become ready                     |
| `shutdownGraceMs`        | 5000           | How long running handlers may take at shutdown                    |
| `maxRequestBytes`        | 1 MiB          | Nest has its own limit too: 100 kB on Express, 1 MiB on Fastify   |
| `maxResponseBytes`       | 4 MiB          |                                                                   |
| `maxConcurrentCalls`     | 128            | Handlers that run at once. Further calls wait                     |
| `maxQueuedCalls`         | 1024           | Calls that may wait. Further calls get 503 at once                |
| `maxQueuedBytes`         | 64 MiB         | What waiting calls may hold together, in the memory of Node.js    |
| `identity`               | none           | What `@GoHandler()` routes tell Go about the caller. May be async |
| `forwardRequestHeaders`  | `[]`           | More request headers for Go                                       |
| `forwardResponseHeaders` | `[]`           | More response headers for clients, such as `Set-Cookie`           |
| `forwardRawBody`         | `false`        | Send the original bytes of the body                               |
| `restart`                | 5, from 200 ms | `{ maxAttempts, initialDelayMs, retryAfterMs }`, or `false`       |
| `watch`                  | `false`        | Development: swap the process when the executable changes         |
| `env`                    | `process.env`  | Environment of the Go process                                     |

`GoRoutesModule.forRootAsync({ imports, inject, useFactory })` takes them from a factory.

## Development

Run `nestjs-go-routes dev` next to `nest start --watch`, and set `watch: true` outside production.
When a file in the Go module changes, the executable is rebuilt, a new process starts, and the old
one finishes its requests and stops. After a compile error the last working version stays.

Only files inside the Go module are watched. With `deleteOutDir` in `nest-cli.json`, put the
executable outside `dist` in development, with `--out` and `binary`.

```
nestjs-go-routes build|dev [--module ./go] [--routes routes] [--out ./dist/go-routes]
```

## Deployment

Deploy `dist`, which contains the executable, together with `node_modules`. `binary` must resolve from
the directory you start Node.js in. Build for the target platform:

```sh
GOOS=linux GOARCH=amd64 CGO_ENABLED=0 npx nestjs-go-routes build
```

[`examples/basic/Dockerfile`](examples/basic/Dockerfile) is a multi-stage build whose final image has
no Go toolchain.

Each Node.js process starts its own Go process. With the cluster module or PM2, count the memory and
the database connections of the Go handlers once per worker.

## Supported versions

Tested in CI on Linux (x64) and macOS (arm64), with Node.js 22, 24 and 26, NestJS 11 and 12 on Express
and Fastify, and Go 1.24 and the latest stable release. Windows is not supported.

On Fastify, a wildcard has no name: read it with `r.PathValue("*")`. Fastify itself answers 400 to an
empty body that is announced as JSON. It cannot send a status above 599: a `@GoHandler()` route
answers 502 then, and after `invoke()` you have to check for it. HTTP/2 works.

## Troubleshooting

**"does not exist. Build it with nestjs-go-routes build"**: `binary` is relative to the directory you
start Node in. If `nest build` ran last, it may have deleted the file.

**"lacks handler(s) that routes are bound to"**: the executable is older than your routes. Build it
again. The message lists the handlers it has.

**Nest cannot resolve dependencies of `GoHandlerInterceptor`**: `GoRoutesModule.forRoot()` is not
imported in the root module.

**502 and "returned an unsupported response" in the log**: a handler wrote something other than JSON
or `text/plain`, or JSON that is not valid.

**`unrecognized configuration parameter "schema"` from Postgres**: Prisma's `?schema=public` is not a
Postgres setting. Remove it from the URL before you give it to a Go driver.

## Not there yet

Streaming, multipart and raw bodies, routes generated from folders, and Swagger types.

## More

- [Architecture](docs/architecture.md): the protocol, the process life cycle, and why it is built
  this way
- [Benchmarks](docs/benchmarks.md): method, all results, and how to run them
- [Changelog](CHANGELOG.md)
- [Contributing](CONTRIBUTING.md), and how to [report a vulnerability](SECURITY.md)

The idea of a `route.go` next to a JavaScript application comes from
[Native Languages in Next.js](https://nextjs.org/blog/native-languages-in-nextjs).

## License

[MIT](LICENSE)
