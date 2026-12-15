#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, renameSync, rmSync, watch } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';

const GENERATED_DIR = '.nestjs-go-routes';
const PACKAGE_ROOT = resolve(__dirname, '..');

const USAGE = `Usage: nestjs-go-routes <command> [options]

Commands:
  build   Generate the dispatch table and compile the Go executable
  dev     Build, then rebuild whenever a file in the Go module changes

Options:
  --module <dir>   Directory that contains go.mod (default ./go)
  --routes <dir>   Routes directory inside the module (default routes)
  --out <file>     Executable to write (default ./dist/go-routes)
  --help           Show this message

Set GOOS, GOARCH and CGO_ENABLED to compile for another platform.
`;

interface BuildOptions {
  module: string;
  routes: string;
  out: string;
}

class BuildError extends Error {}

function go(args: string[], cwd: string, env: NodeJS.ProcessEnv): void {
  const result = spawnSync('go', args, { cwd, env, stdio: 'inherit' });
  if ((result.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
    throw new BuildError('Go was not found on PATH. Install it from https://go.dev/dl/.');
  }
  if (result.error) throw new BuildError(result.error.message);
  if (result.status !== 0) throw new BuildError(`go ${args[0]} failed`);
}

function build(options: BuildOptions): void {
  const moduleDir = resolve(options.module);
  if (!existsSync(join(moduleDir, 'go.mod'))) {
    throw new BuildError(`${join(moduleDir, 'go.mod')} does not exist. Set --module.`);
  }
  // The generator is a program for this machine and has its own module, so the
  // consumer's target platform, workspace and flags must not apply to it.
  const hostEnv: NodeJS.ProcessEnv = {
    ...process.env,
    GOWORK: 'off',
    GOFLAGS: '',
    CGO_ENABLED: '0', // CC may be a cross compiler
  };
  delete hostEnv.GOOS;
  delete hostEnv.GOARCH;
  go(
    ['run', './cmd/nestjs-go-routes-gen', '-module', moduleDir, '-routes', options.routes],
    PACKAGE_ROOT,
    hostEnv,
  );

  // Build next to the target and rename, so that a failed build leaves the last
  // good executable in place and a running application never sees half a file.
  const out = resolve(options.out);
  const temporary = join(dirname(out), `.${basename(out)}.${process.pid}.tmp`);
  mkdirSync(dirname(out), { recursive: true });
  try {
    go(
      ['build', '-trimpath', '-buildvcs=false', '-o', temporary, `./${GENERATED_DIR}`],
      moduleDir,
      process.env,
    );
    renameSync(temporary, out);
  } finally {
    rmSync(temporary, { force: true });
  }
  console.log(`Built ${options.out}`);
}

function dev(options: BuildOptions): void {
  const rebuild = () => {
    try {
      build(options);
    } catch (err) {
      if (!(err instanceof BuildError)) throw err;
      console.error(`error: ${err.message}. Keeping the last working executable.`);
    }
  };
  rebuild();
  let timer: NodeJS.Timeout | undefined;
  const moduleDir = resolve(options.module);
  watch(moduleDir, { recursive: true }, (_event, file) => {
    // Any file may be embedded with go:embed. Names with a dot first are the
    // generated folder, the temporary executable and editor swap files.
    if (!file || file.split(sep).some((part) => part.startsWith('.'))) return;
    if (join(moduleDir, file) === resolve(options.out)) return;
    clearTimeout(timer);
    timer = setTimeout(rebuild, 100);
  });
  console.log(`Watching ${options.module}`);
}

function main(): void {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      module: { type: 'string', default: './go' },
      routes: { type: 'string', default: 'routes' },
      out: { type: 'string', default: './dist/go-routes' },
      help: { type: 'boolean', default: false },
    },
  });
  if (values.help) {
    console.log(USAGE);
    return;
  }
  const [command, ...rest] = positionals;
  if (rest.length > 0 || (command !== 'build' && command !== 'dev')) {
    throw new BuildError(`Unknown command "${positionals.join(' ')}"\n\n${USAGE}`);
  }
  (command === 'build' ? build : dev)(values);
}

try {
  main();
} catch (err) {
  console.error(`error: ${(err as Error).message}`);
  process.exitCode = 1;
}
