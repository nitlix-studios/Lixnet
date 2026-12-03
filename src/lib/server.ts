import LixnetServerBase, { type LixnetServerBaseOptions } from "./serverbase";
import type {
    FunctionInput,
    FunctionOutput,
    LXNEventEntries,
    LXNEventSchema,
    LXNServerHandler,
    LXN_ServerClient_EventType,
    LixnetReservedInputCheck,
    LixnetReservedSchemasCheck,
    LixnetReservedKey,
} from "./types";
import { LixnetResponse } from "./util/response";
import { createLixnetRequest } from "./util/request";
import getDefaultFormatter from "./util/getDefaultFormatter";
import type { StandardSchemaV1 } from "./standardschema";
import type {
    LixnetRouteDefinitions,
    LixnetRoute,
    LixnetRoutes,
    LixnetRoutesFromDefinitions,
    LixnetRoutesOption,
    LixnetRouteUses,
} from "./router";
import type { LixnetServerInjections } from "./types";
import type {
    LixnetCheckMiddleware,
    LixnetMiddleware,
    LixnetMiddlewareContext,
    LixnetRouteUsesCheck,
    LixnetUseCheck,
} from "./middleware";

type Middleware = readonly LixnetMiddleware<any, any>[];

type LXNServerEventInput<
    Events extends LXN_ServerClient_EventType,
    TName extends keyof Events,
    TCtx = {},
    TUse extends Middleware = Middleware
> = {
    event: TName;
    /** Middleware for this event only, run after the server's. */
    use?: TUse;
    handler: LXNServerHandler<
        FunctionInput<Events[TName]> & LixnetServerInjections<TCtx>,
        FunctionOutput<Events[TName]>
    >;
    schema?: LXNEventSchema<Events, TName>;
};

export default class LixnetServer<
    Events extends LXN_ServerClient_EventType = LXN_ServerClient_EventType,
    Routes extends LixnetRoutes = {},
    // Inferred from the `routes` option: its schemas (to type each handler) and its definitions.
    TSchemas extends Record<string, unknown> = {},
    TDefs extends Record<string, { handler: (input: any) => unknown }> = {},
    // Server middleware (the `use` option and `.use(...)`) and each `routes` entry's own `use`, typing `ctx`.
    const TUse extends Middleware = [],
    TUses = {}
> extends LixnetServerBase<
    LXNServerEventInput<Events, keyof Events, any>
> {
    /** Type-only: routes from the `routes` option and `.route(...)`, read by `InferLixnetEvents`. */
    declare readonly "~routes": Routes & LixnetRoutesFromDefinitions<TDefs>;

    private formatter: (this: LixnetResponse) => Response;

    public constructor({
        formatter,
        routes,
        events,
        ...options
    }: LixnetServerBaseOptions & {
        formatter?: (this: LixnetResponse) => Response;
        /** Middleware for every route. Each may read what the ones before it add to `ctx`. */
        use?: TUse;
    } & LixnetUseCheck<TUse, {}> & LixnetRoutesOption<
        TDefs &
            LixnetRouteDefinitions<TSchemas, LixnetServerInjections, LixnetMiddlewareContext<TUse>, TUses> &
            LixnetRouteUses<TUses> &
            LixnetRouteUsesCheck<TUses, LixnetMiddlewareContext<TUse>> &
            LixnetReservedSchemasCheck<TSchemas, LixnetReservedKey>
    > = {} as never) {
        super(options);
        this.formatter = formatter ?? getDefaultFormatter(this.defaultHeaders);

        for (const [event, route] of Object.entries(routes ?? events ?? {})) {
            this.register({ ...(route as object), event } as LXNServerEventInput<Events, keyof Events>);
        }
    }

    /**
     * Adds middleware for the routes registered after this call (not earlier ones). Each can add
     * fields to `ctx`: `server.use(auth).route("me", { handler: ({ ctx }) => ctx.user })`.
     *
     * Reassign or chain the result to keep the added `ctx` types.
     */
    public use<const M extends Middleware>(
        ...middleware: M & LixnetCheckMiddleware<M, LixnetMiddlewareContext<TUse>>
    ): LixnetServer<Events, Routes, TSchemas, TDefs, [...TUse, ...M], TUses> {
        this.addMiddleware(middleware);
        return this as any;
    }

    /** Without a schema or input of its own: the handler gets only the injections (typed `ctx` included). */
    public route<K extends string, TOutput, const U extends Middleware>(
        event: K,
        route: {
            schema?: undefined;
            use?: U;
            handler: (
                input: LixnetServerInjections<LixnetMiddlewareContext<TUse> & LixnetMiddlewareContext<U>>
            ) => TOutput;
        } & LixnetUseCheck<U, LixnetMiddlewareContext<TUse>>
    ): LixnetServer<
        Events,
        Routes & Record<K, LixnetRoute<{}, Awaited<TOutput>>>,
        TSchemas,
        TDefs,
        TUse,
        TUses
    >;

    /** Without a schema, the input is the handler's parameter type minus `request`/`response`/`ctx`. */
    public route<K extends string, TParams, TOutput, const U extends Middleware>(
        event: K,
        route: {
            schema?: undefined;
            use?: U;
            handler: (
                input: TParams &
                    LixnetServerInjections<LixnetMiddlewareContext<TUse> & LixnetMiddlewareContext<U>>
            ) => TOutput;
        } & LixnetUseCheck<U, LixnetMiddlewareContext<TUse>>
    ): LixnetServer<
        Events,
        Routes & Record<K, LixnetRoute<Omit<TParams, keyof LixnetServerInjections>, Awaited<TOutput>>>,
        TSchemas,
        TDefs,
        TUse,
        TUses
    >;

    /**
     * Adds an event whose types are inferred, so no `Events` contract is needed. Chain calls and
     * give the client `typeof server` through an `import type`.
     *
     * With a schema, the handler gets the schema's output and the client sends its input.
     */
    public route<
        K extends string,
        TSchema extends StandardSchemaV1,
        TOutput,
        const U extends Middleware
    >(
        event: K,
        route: {
            schema: TSchema;
            /** Middleware for this route only, run after the server's. */
            use?: U;
            handler: (
                input: StandardSchemaV1.InferOutput<TSchema> &
                    LixnetServerInjections<LixnetMiddlewareContext<TUse> & LixnetMiddlewareContext<U>>
            ) => TOutput;
        } & LixnetUseCheck<U, LixnetMiddlewareContext<TUse>> &
            LixnetReservedInputCheck<StandardSchemaV1.InferOutput<TSchema>, LixnetReservedKey, "schema">
    ): LixnetServer<
        Events,
        Routes & Record<K, LixnetRoute<StandardSchemaV1.InferInput<TSchema>, Awaited<TOutput>>>,
        TSchemas,
        TDefs,
        TUse,
        TUses
    >;

    public route(
        event: string,
        route: { schema?: StandardSchemaV1; use?: Middleware; handler: (input: any) => unknown }
    ) {
        this.register({ ...route, event } as LXNServerEventInput<Events, keyof Events>);
        return this;
    }

    public on<K extends keyof Events & string, const U extends Middleware>(
        input:
            | LXNServerEventInput<
                  Events,
                  K,
                  LixnetMiddlewareContext<TUse> & LixnetMiddlewareContext<U>,
                  U
              > &
                  LixnetUseCheck<U, LixnetMiddlewareContext<TUse>> &
                  LixnetReservedInputCheck<FunctionInput<Events[K]>, LixnetReservedKey, "handler">
            | LXNEventEntries<
                  Events,
                  {
                      [P in keyof Events & string]: LXNServerEventInput<
                          Events,
                          P,
                          LixnetMiddlewareContext<TUse>
                      > &
                          LixnetReservedInputCheck<FunctionInput<Events[P]>, LixnetReservedKey, "handler">;
                  }
              >
    ) {
        this.register(input as unknown as LXNServerEventInput<Events, keyof Events>);
    }

    public async handle(request: Request) {
        const response = new LixnetResponse({ formatter: this.formatter, serializer: this.serializer });

        const corsResponse = this.handleCors(request, response);
        if (corsResponse) return corsResponse;

        const parsed = await this.parse(request);
        if (!parsed.ok) {
            return this.fail(response, parsed);
        }

        try {
            const output = await this.invoke(parsed.entry, parsed.input, {
                request: createLixnetRequest(request, response, parsed.body),
                response: response,
            });

            // A null/undefined return keeps data staged with `response.data()`. Raw: encoded when formatted.
            if (output != null || response.responseData === undefined) {
                response.data(output);
            }

            // Throws a 500 LixnetError "Could not serialize the response" if the output can't be encoded.
            return response.format();
        } catch (error) {
            return this.fail(response, this.failureFromThrown(error, parsed.entry.event as string));
        }
    }
}
