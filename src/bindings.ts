import { RequestMethod } from '@nestjs/common';
import {
  INTERCEPTORS_METADATA,
  METHOD_METADATA,
  REDIRECT_METADATA,
  RENDER_METADATA,
  ROUTE_ARGS_METADATA,
  SSE_METADATA,
} from '@nestjs/common/constants';
import type { DiscoveryService, MetadataScanner } from '@nestjs/core';
import { GO_HANDLER_METADATA, GoHandlerInterceptor } from './go-handler.js';
import { GO_METHODS, handlerKey } from './handler-id.js';

/**
 * Finds every `@GoHandler()` route and returns the Go handlers they need.
 * Throws for a route on which Nest would silently skip something, because a
 * skipped validation pipe is a security problem and not a detail.
 */
export function findBindings(discovery: DiscoveryService, scanner: MetadataScanner): Set<string> {
  const owners = new Map<string, string>();
  const problems: string[] = [];
  for (const { metatype } of discovery.getControllers()) {
    if (!metatype) continue;
    const prototype = metatype.prototype as Record<string, object>;
    for (const name of scanner.getAllMethodNames(prototype)) {
      const method = prototype[name] as object;
      const id = Reflect.getMetadata(GO_HANDLER_METADATA, method) as string | undefined;
      if (id === undefined) continue;
      const where = `${metatype.name}.${name}`;
      problems.push(...check(metatype, method, name).map((problem) => `${where}: ${problem}`));

      const verb = Reflect.getMetadata(METHOD_METADATA, method) as RequestMethod | undefined;
      const verbName = verb === undefined ? undefined : RequestMethod[verb];
      if (!GO_METHODS.some((m) => m === verbName)) {
        problems.push(
          `${where}: @GoHandler() needs @Get(), @Post(), @Put(), @Patch() or @Delete(), ` +
            `found ${verbName ?? 'none'}`,
        );
        continue;
      }
      const key = handlerKey(verbName as string, id);
      const owner = owners.get(key);
      if (owner) problems.push(`${where}: the Go handler "${key}" is already bound by ${owner}`);
      owners.set(key, where);
    }
  }
  if (problems.length > 0) {
    throw new Error(`Invalid @GoHandler() routes:\n  - ${problems.join('\n  - ')}`);
  }
  return new Set(owners.keys());
}

function check(controller: object, method: object, name: string): string[] {
  const problems: string[] = [];
  const args = Reflect.getMetadata(ROUTE_ARGS_METADATA, controller, name) as object | undefined;
  if ((args && Object.keys(args).length > 0) || (method as () => void).length > 0) {
    problems.push(
      'the method has parameters, but their pipes would not run. Remove them, or drop ' +
        '@GoHandler() and call GoClient.invoke() from the method',
    );
  }
  for (const [key, decorator] of [
    [REDIRECT_METADATA, '@Redirect()'],
    [RENDER_METADATA, '@Render()'],
    [SSE_METADATA, '@Sse()'],
  ] as const) {
    if (Reflect.hasMetadata(key, method)) {
      problems.push(`${decorator} cannot be combined with @GoHandler()`);
    }
  }
  const interceptors = (Reflect.getMetadata(INTERCEPTORS_METADATA, method) ?? []) as unknown[];
  if (interceptors.at(-1) !== GoHandlerInterceptor) {
    problems.push(
      'an interceptor declared above @GoHandler() would not run. Put @UseInterceptors() below it',
    );
  }
  return problems;
}

/** Throws if the executable does not have all the handlers that routes need. */
export function assertHandlers(needed: ReadonlySet<string>, available: ReadonlySet<string>): void {
  const missing = [...needed].filter((key) => !available.has(key));
  if (missing.length > 0) {
    throw new Error(
      `The Go executable lacks handler(s) that routes are bound to: ${missing.join(', ')}. ` +
        `It has: ${[...available].join(', ') || 'none'}. Run "nestjs-go-routes build".`,
    );
  }
}
