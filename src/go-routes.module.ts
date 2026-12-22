import {
  Inject,
  Module,
  type DynamicModule,
  type OnApplicationShutdown,
  type OnModuleInit,
  type Provider,
} from '@nestjs/common';
import { DiscoveryModule, DiscoveryService, HttpAdapterHost, MetadataScanner } from '@nestjs/core';
import { assertHandlers, findBindings } from './bindings.js';
import { GoClient } from './go-client.js';
import {
  GO_ROUTES_OPTIONS,
  resolveOptions,
  type GoRoutesAsyncOptions,
  type GoRoutesOptions,
  type ResolvedOptions,
} from './options.js';
import { Supervisor } from './supervisor.js';

const PLATFORMS: ReadonlySet<string> = new Set(['express', 'fastify']);

/** Shared with the supervisor, which checks every process it starts against it. */
class RequiredHandlers {
  keys: ReadonlySet<string> = new Set();
}

@Module({})
export class GoRoutesModule implements OnModuleInit, OnApplicationShutdown {
  constructor(
    @Inject(DiscoveryService) private readonly discovery: DiscoveryService,
    @Inject(MetadataScanner) private readonly scanner: MetadataScanner,
    @Inject(RequiredHandlers) private readonly required: RequiredHandlers,
    @Inject(HttpAdapterHost) private readonly adapterHost: HttpAdapterHost,
    @Inject(Supervisor) private readonly supervisor: Supervisor,
  ) {}

  static forRoot(options: GoRoutesOptions): DynamicModule {
    return GoRoutesModule.build({ provide: GO_ROUTES_OPTIONS, useValue: resolveOptions(options) });
  }

  static forRootAsync(options: GoRoutesAsyncOptions): DynamicModule {
    return GoRoutesModule.build(
      {
        provide: GO_ROUTES_OPTIONS,
        useFactory: async (...args: unknown[]) => resolveOptions(await options.useFactory(...args)),
        inject: options.inject ?? [],
      },
      options.imports,
    );
  }

  private static build(
    options: Provider,
    imports: NonNullable<GoRoutesAsyncOptions['imports']> = [],
  ): DynamicModule {
    return {
      module: GoRoutesModule,
      // @GoHandler() needs these providers in every module that has controllers.
      global: true,
      imports: [DiscoveryModule, ...imports],
      providers: [
        options,
        RequiredHandlers,
        {
          provide: Supervisor,
          useFactory: (resolved: ResolvedOptions, required: RequiredHandlers) =>
            new Supervisor(resolved, (available) => assertHandlers(required.keys, available)),
          inject: [GO_ROUTES_OPTIONS, RequiredHandlers],
        },
        {
          provide: GoClient,
          useFactory: (resolved: ResolvedOptions, supervisor: Supervisor) =>
            new GoClient(resolved, supervisor),
          inject: [GO_ROUTES_OPTIONS, Supervisor],
        },
      ],
      exports: [GoClient, GO_ROUTES_OPTIONS],
    };
  }

  /** Nest listens only after this resolves, so no request can be too early. */
  async onModuleInit(): Promise<void> {
    this.required.keys = findBindings(this.discovery, this.scanner);
    // There is no adapter in a standalone application, which has no routes.
    const platform = this.adapterHost.httpAdapter?.getType();
    if (this.required.keys.size > 0 && platform && !PLATFORMS.has(platform)) {
      throw new Error(`@GoHandler() supports Express and Fastify, not "${platform}".`);
    }
    await this.supervisor.start();
  }

  /** Runs after Nest has closed the HTTP server and its requests are done. */
  async onApplicationShutdown(): Promise<void> {
    await this.supervisor.stop();
  }
}
