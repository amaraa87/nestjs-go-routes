# Architecture

```
            client
              │ HTTP
┌─────────────▼──────────────────────────────┐
│ Node.js                                    │
│ middleware → guards → interceptors         │
│                          │                 │
│         TypeScript route │ @GoHandler route│
│         controller method│ GoHandlerInter- │
│                          │ ceptor          │
└──────────────────────────┼─────────────────┘
   stdin: start config,    │ HTTP on 127.0.0.1,
   open while Node lives   │ pooled, with a
   fd 3: ready + manifest  │ secret per process
┌──────────────────────────▼─────────────────┐
│ Go: one process, net/http                  │
│ check secret → look up "GET reports/export"│
│ → your handler → validate → reply          │
└────────────────────────────────────────────┘
```

## Build

`nestjs-go-routes build` does two things:

1. `cmd/nestjs-go-routes-gen` parses every `route.go` below the routes directory. It checks folder
   names, methods and signatures, and writes a main package to `.nestjs-go-routes/` in your Go
   module. That package has a sorted dispatch table and a copy of `internal/bridge/server.go`.
2. `go build` compiles it. The table assigns each function to an `http.HandlerFunc`, so the compiler
   checks the types. The executable is built under a temporary name and then renamed.

Your Go module gets no new dependency, and no version to keep in step with the npm package.

## Startup

`GoRoutesModule` does this in `onModuleInit`, which Nest finishes before it listens:

1. Find every `@GoHandler()` and check that nothing on those routes would be skipped silently.
2. Start the executable and write one line of JSON to its standard input: protocol version, a random
   256-bit secret, and limits.
3. Read one line of JSON from its file descriptor 3: protocol version, port, and the list of
   handlers.
4. Check that each route has its handler. If not, startup fails.

## One call

The Node side sends `POST /invoke`:

| Part                  | Content                                                                         |
| --------------------- | ------------------------------------------------------------------------------- |
| `X-Bridge-Capability` | The secret. Go compares it in constant time before it looks at anything else    |
| `X-Bridge-Meta`       | base64url JSON: handler ID, method, URL, parameters, headers, identity, timeout |
| body                  | The JSON body of the client, or nothing                                         |

The handler ID comes from the decorator and never from the request. Go builds a new `http.Request`
from the metadata, so bridge headers cannot leak into it. It buffers the response up to
`maxResponseBytes`, validates it, and answers:

| Part             | Content                                                                        |
| ---------------- | ------------------------------------------------------------------------------ |
| `X-Bridge-Meta`  | base64url JSON: status, whether the handler set it, headers                    |
| `X-Bridge-Error` | Instead of the metadata if the call failed: a short code. Details go to stderr |
| body             | The bytes that the handler wrote                                               |

Any incompatible change to this must increase the protocol version in both `src/protocol.ts` and
`internal/bridge/server.go`.

## Cancellation and shutdown

- The deadline and a client disconnect both destroy the loopback connection. `net/http` then cancels
  `r.Context()`. A handler that ignores its context keeps running until it returns.
- Go stops when its standard input closes. The operating system closes it if Node dies, even with
  `SIGKILL`, so no process is left behind.
- Go ignores `SIGINT` and `SIGTERM`. Process managers often signal the whole group, and Node must be
  able to finish its requests first.
- On `app.close()`, Nest first closes the HTTP server and waits for its requests. Then the module
  closes Go's standard input, waits up to `shutdownGraceMs`, and kills the process if needed.

## Decisions

**A method-level interceptor, not a global one.** `@GoHandler()` adds its own interceptor to the
method. Global and controller interceptors run around it, TypeScript routes have no extra step, and
an application that forgets to import the module fails at startup.

**Fail at startup rather than skip quietly.** An interceptor that answers by itself skips parameter
pipes. A `@Body() dto: CreateDto` on such a route would look validated and not be. These routes are
refused, with a pointer to `GoClient`.

**Response bytes are passed on, not decoded.** Go checks that the body is valid JSON, and Nest sends
it as a string. This keeps 64-bit integers intact and keeps the work off the event loop. The price
is that interceptors see a string, so one that wraps every response in an envelope will not work as
intended on Go routes.

**`text/plain` is allowed next to JSON.** `http.Error` is the usual way to fail in Go and it writes
text.

**The status is Nest's unless Go sets one.** Without a call to `WriteHeader`, `@HttpCode()` or the
default 201 for POST applies.

**Loopback HTTP.** It works the same on macOS and Linux, and cancellation comes with it. A Unix
socket could be cheaper, but that has not been measured.

## Trust

The bridge protects against other local users and processes that can reach the port. It does not
protect Node and Go from each other, or from someone who can read the memory of either. The Go
process has the same user and, by default, the same environment variables as Node.
