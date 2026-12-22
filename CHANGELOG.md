# Changelog

Before 1.0, a minor version may change the API.

## 0.4.0 (2026-12-22)

- Go handlers for `PUT`, `PATCH` and `DELETE`. The executable must be built again to have them.
- Fastify, next to Express. Before, an application on Fastify was refused at startup.
- A variable or constant with one of these names in a `route.go` is now refused, as it already was for
  `GET` and `POST`.
- Node.js can exit after `app.close()` also if a Go process died just as a call to it was given up.
  Before, a timer could be left.

## 0.3.2 (2026-12-16)

- `required: false`: the application starts without a working Go process and keeps trying.
- After the quick restarts, a crashed process is tried again once a minute.
- A process that stops answering is killed and replaced.

## 0.2.0 (2026-12-16)

- Limits for calls that wait: `maxQueuedCalls` and `maxQueuedBytes`.
- The time that `identity` takes counts towards `timeoutMs`.
- A process that loses its socket is replaced.

## 0.1.0 (2026-12-15)

- First version.
