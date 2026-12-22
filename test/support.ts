import 'reflect-metadata';
import {
  Logger,
  type INestApplication,
  type NestApplicationOptions,
  type ModuleMetadata,
} from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { ExpressAdapter } from '@nestjs/platform-express';
import { FastifyAdapter } from '@nestjs/platform-fastify';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync } from 'node:fs';
import { request, type IncomingHttpHeaders, type RequestOptions } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { GoRoutesModule, type GoRoutesOptions } from '../src/index.js';

export const ROOT = resolve(__dirname, '../..');
export const CLI = join(ROOT, 'dist/cli.js');
export const FIXTURE = join(ROOT, 'test/fixtures/go');

let binary: string | undefined;

/** Builds the fixture with the real CLI, once per test file. */
export function fixtureBinary(): string {
  binary ??= buildGo(FIXTURE, join(mkdtempSync(join(tmpdir(), 'go-routes-')), 'app'));
  return binary;
}

export function buildGo(module: string, out: string): string {
  execFileSync(process.execPath, [CLI, 'build', '--module', module, '--out', out], {
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  if (!existsSync(out)) throw new Error('build wrote nothing');
  return out;
}

/** Collects log lines, and keeps expected errors out of the test output. */
export const logs: string[] = [];
const record = (...args: unknown[]) => void logs.push(args.map(String).join(' '));
Logger.overrideLogger({ log: record, error: record, warn: record, fatal: record });

export const PLATFORMS = ['express', 'fastify'] as const;
export type Platform = (typeof PLATFORMS)[number];

export interface TestApp {
  app: INestApplication;
  port: number;
  close(): Promise<void>;
}

export async function startApp(
  parts: Pick<ModuleMetadata, 'controllers' | 'providers' | 'imports'>,
  options: Partial<GoRoutesOptions> = {},
  configure: (app: INestApplication) => void = () => {},
  appOptions: NestApplicationOptions = {},
  adapter: Platform | FastifyAdapter = 'express',
): Promise<TestApp> {
  class AppModule {}
  Reflect.defineMetadata('controllers', parts.controllers ?? [], AppModule);
  Reflect.defineMetadata('providers', parts.providers ?? [], AppModule);
  Reflect.defineMetadata(
    'imports',
    [GoRoutesModule.forRoot({ binary: fixtureBinary(), ...options }), ...(parts.imports ?? [])],
    AppModule,
  );
  if (adapter === 'fastify') adapter = new FastifyAdapter();
  const app = await NestFactory.create(
    AppModule,
    adapter === 'express' ? new ExpressAdapter() : adapter,
    { abortOnError: false, ...appOptions },
  );
  configure(app);
  await app.listen(0, '127.0.0.1');
  const { port } = app.getHttpServer().address() as AddressInfo;
  return { app, port, close: () => app.close() };
}

export interface Reply {
  status: number;
  headers: IncomingHttpHeaders;
  text: string;
  json: any;
}

/** A raw client, because fetch() normalizes and adds headers. */
export function call(
  port: number,
  path: string,
  options: RequestOptions & { body?: string | Buffer } = {},
): Promise<Reply> {
  return new Promise((resolvePromise, reject) => {
    const { body, ...rest } = options;
    const req = request({ host: '127.0.0.1', port, path, agent: false, ...rest }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('error', reject);
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json: unknown;
        try {
          json = JSON.parse(text);
        } catch {
          json = undefined;
        }
        resolvePromise({ status: res.statusCode ?? 0, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}

export const postJson = (port: number, path: string, value: unknown, headers = {}) =>
  call(port, path, {
    method: 'POST',
    body: JSON.stringify(value),
    headers: { 'content-type': 'application/json', ...headers },
  });

export async function until(
  condition: () => boolean | Promise<boolean>,
  what: string,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting until ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
