# Contributing

You need Node.js 22.12 or newer and Go 1.24 or newer. Run everything in the repository root.

```sh
npm ci
npm test               # Go tests with the race detector, then integration tests
npm run test:example   # packs the library, installs it in examples/basic and checks it
npm run test:soak      # three minutes of load, disconnects, panics and killed processes
npm run format         # Prettier and gofmt
```

The integration tests in `test/` start a real Nest application and a real Go executable, built from
`test/fixtures/go` with the CLI. Only the lifecycle tests
also use small shell scripts, which stand in for an executable that misbehaves.

To test against Nest 12, install it without saving and run the tests again:

```sh
npm install --no-save @nestjs/{common,core,platform-express,platform-fastify,testing}@12
npm test
npm ci   # back to the locked versions
```

The soak test checks every answer, and that no memory, socket or process is left behind. Run it after
a change to the bridge, and the "Soak" workflow, which runs it on Linux, before a release.

`internal/bridge/server.go` is copied into every user's Go module, so it can only import the
standard library. If you change what Node and Go send to each other, read
[docs/architecture.md](docs/architecture.md) first.
