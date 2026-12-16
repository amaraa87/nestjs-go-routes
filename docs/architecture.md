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
   stdin: start config,    │ fd 3: one socket pair,
   open while Node lives   │ ready message, then
                           │ frames of many calls
┌──────────────────────────▼─────────────────┐
│ Go: one process, one goroutine per call    │
│ look up "GET reports/export"               │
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
2. Start the executable and write one line of JSON to its standard input: protocol version and
   limits.
3. Read one line of JSON from its file descriptor 3: protocol version and the list of handlers. From
   then on, this socket carries frames.
4. Check that each route has its handler. If not, startup fails.

With `required: false`, a failure in steps 2 to 4 is logged, and the same steps are tried again like
after a crash. What step 1 finds still stops the application, because it would never go away.

## One call

Both sides send frames. All numbers are little-endian:

| Bytes | Content                                           |
| ----- | ------------------------------------------------- |
| 4     | Call number, chosen by Node.js                    |
| 4     | Length of the metadata. At most 1 MiB             |
| 4     | Length of the body. At most 64 KiB in a reply     |
| …     | Metadata: JSON                                    |
| …     | Body: JSON from the client, or bytes from handler |

| Direction | Metadata                                                        | Meaning                                             |
| --------- | --------------------------------------------------------------- | --------------------------------------------------- |
| To Go     | handler ID, method, URL, parameters, headers, identity, timeout | A call                                              |
| To Go     | none                                                            | Cancel this call                                    |
| To Node   | none                                                            | A part of the response body. More follows           |
| To Node   | status, whether the handler set it, headers                     | The last or only part of the response               |
| To Node   | `error`: a short code                                           | The call failed. Details go to standard error of Go |

The handler ID comes from the decorator and never from the request. Go builds a new `http.Request`
from the metadata. It buffers the response up to `maxResponseBytes`, validates it, and sends it in
parts, so that small replies can go in between. Frames that are ready at the same time share one
system call, on both sides.

Each side checks the lengths in a frame before it sets memory aside. Go refuses a call that is too
large and keeps going. If Node.js receives something that cannot be a frame, the running calls get
502 and the process is replaced.

Calls wait in Node.js until there is a place in `maxConcurrentCalls`. They also wait while the socket
is full, so a process that stops reading does not make Node.js buffer more and more. Cancellations
are still written then: each is 12 bytes, and there is at most one per running call. How many calls
and bytes may wait is limited by `maxQueuedCalls` and `maxQueuedBytes`.

Any incompatible change to this must increase the protocol version in both `src/protocol.ts` and
`internal/bridge/server.go`.

## Cancellation and shutdown

- The deadline and a client disconnect both send a frame that cancels `r.Context()`. A handler that
  ignores its context keeps running until it returns, and counts towards `maxConcurrentCalls` until
  then.
- Both sides keep the deadline. Go gets the time that is left when the call is sent, and a call with
  no time left is not sent. If Go notices the deadline first, it reports that, so that nobody takes
  the empty response of a cancelled handler for an answer. If Node.js was busy past the deadline, it
  first reads what has arrived, so a short reply still counts. Part of a reply
  larger than the socket's buffer may still be in Go then, and the call can fail with 504.
- If the socket closes while the process lives on, the running calls get 503 and `isReady()` turns
  false at once. The process has `shutdownGraceMs` to stop by itself and is then killed. Its exit
  starts the usual restart.
- A process can live on without doing anything, for example when it is paused or out of memory. While
  a call that was given up has no answer, Node.js checks twice a second whether Go has sent anything.
  The first time it has not, Node.js calls a handler that cannot exist, which a healthy process
  answers even while its own handlers run on. A second later `isReady()` turns false. After five
  seconds of silence the process is killed and its exit starts the usual restart. If no restart would
  follow, it is left alone for as long as that is so.
- Go stops when its standard input closes. From then on it starts no further calls. The operating system closes it if Node dies, even with
  `SIGKILL`, so no process is left behind.
- Go ignores `SIGINT` and `SIGTERM`. Process managers often signal the whole group, and Node must be
  able to finish its requests first.
- On `app.close()`, Nest first closes the HTTP server and waits for its requests. Then the module
  waits for the calls that are left, closes Go's standard input, and kills the process if it is still
  there after `shutdownGraceMs`.

## Decisions

**A full queue refuses instead of waiting.** The TypeScript routes share their memory and event loop
with the bridge. Without a limit, a slow Go route would let waiting bodies pile up until those routes
suffer too. A call that is larger than `maxQueuedBytes` can still wait if it is the only one, so that
this option never forbids a body that `maxRequestBytes` allows.

**One deadline for the identity and the call.** `timeoutMs` is how long a Go route may take. A slow
lookup in `identity` uses up a part of it instead of adding to it.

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

**One inherited socket instead of loopback HTTP.** The first version sent HTTP requests to a port on
127.0.0.1 and needed a secret, because other local processes could connect too. A socket pair has no
address, so there is nothing to connect to and nothing to keep secret. It is also faster: a tiny
route went from 35,000 to 59,000 requests per second, because most of the cost was the HTTP client of
Node.js and one system call per request. The price is that we do framing and cancellation ourselves,
and that calls share one stream: four clients that constantly moved 3 MB bodies raised the median of
a small call from 0.7 to 1.1 ms, with the same p99.

## Trust

Only the two processes hold an end of the socket. Go does not listen on a port, and programs that a
handler starts do not inherit the socket. The bridge does not protect Node and Go from each other, or
from someone who can control or read the memory of either. The Go process has the same user and, by
default, the same environment variables as Node.
