import LixnetServerBase, { type LixnetServerBaseOptions } from "./serverbase";
import type {
    FunctionInput,
    FunctionOutput,
    LXN_ServerClient_EventType,
    LXNEventEntries,
    LXNEventSchema,
    LXNStreamEmitter,
    LixnetStreamInjections,
    LixnetReservedInputCheck,
    LixnetReservedSchemasCheck,
    LixnetStreamReservedKey,
} from "./types";
import { LixnetResponse } from "./util/response";
import { type LixnetRequest, createLixnetRequest } from "./util/request";
import type {
    LixnetCheckMiddleware,
    LixnetMiddleware,
    LixnetMiddlewareContext,
    LixnetRouteUsesCheck,
    LixnetUseCheck,
} from "./middleware";
import getDefaultFormatter, { buildResponseHeaders, errorFrame, streamFrame } from "./util/getDefaultFormatter";
import type { StandardSchemaV1 } from "./standardschema";
import type {
    LixnetRouteDefinitionInput,
    LixnetRouteDefinitions,
    LixnetRoute,
    LixnetRoutes,
    LixnetRoutesOption,
    LixnetRouteUses,
} from "./router";

type Middleware = readonly LixnetMiddleware<any, any>[];

type LXNStreamServerEventInput<
    Events extends LXN_ServerClient_EventType,
    K extends keyof Events,
    TCtx = {},
    TUse extends Middleware = Middleware
> = {
    event: K;
    /** Middleware for this event only, run after the server's. */
    use?: TUse;
    handler: (
        input: FunctionInput<Events[K]> & {
            request: LixnetRequest;
            response: LixnetResponse;
            ctx: TCtx;
            stream: LXNStreamEmitter<FunctionOutput<Events[K]>>;
        }
    ) => unknown;
    schema?: LXNEventSchema<Events, K>;
};

/**
 * A stream route's chunk type: what the handler yields when it's a generator, else the chunk type
 * of a `stream` it annotates (`stream: LXNStreamEmitter<T>`), else `unknown`.
 */
type StreamChunk<TResult, TParams> =
    TResult extends AsyncIterable<infer TChunk> | Generator<infer TChunk>
        ? TChunk
        : TParams extends { stream: LXNStreamEmitter<infer TChunk> }
          ? TChunk
          : unknown;

type StreamRoutesFromDefinitions<TDefs> = {
    [K in keyof TDefs]: TDefs[K] extends { handler: (input: infer TParams) => infer TResult }
        ? LixnetRoute<LixnetRouteDefinitionInput<TDefs[K], LixnetStreamInjections>, StreamChunk<TResult, TParams>>
        : never;
};

function isIterable(value: unknown): value is AsyncIterable<unknown> | Iterator<unknown> {
    if (value === null || typeof value !== "object") return false;
    // Sync iterables only when they're generators, so a returned array is one chunk, not streamed.
    return (
        typeof (value as any)[Symbol.asyncIterator] === "function" ||
        (typeof (value as any)[Symbol.iterator] === "function" && typeof (value as any).next === "function")
    );
}

const DRAINED = Symbol("lixnet.drained");
const NONE = Symbol("lixnet.none");

/** The per-request emitter, plus what the handler's output resolved to once sent (`NONE` until then). */
type Sink = LXNStreamEmitter<unknown> & { [DRAINED]: unknown };

/** Settles like `promise`, or with `undefined` once the client disconnects (the work may go on, unobserved). */
function untilAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T | undefined> {
    if (signal.aborted) {
        promise.catch(noop);
        return Promise.resolve(undefined);
    }
    return new Promise((resolve, reject) => {
        signal.addEventListener("abort", () => resolve(undefined), { once: true });
        promise.then(resolve, reject);
    });
}

function noop() {}

/** Ends the iterator early; its own failure is ignored (the stream is already ending). */
async function close(iterator: Iterator<unknown> | AsyncIterator<unknown>): Promise<void> {
    try {
        await iterator.return?.();
    } catch {}
}

/** Sends each value as a chunk; resolves the iterator's return value. Stops early on disconnect. */
async function iterate(value: AsyncIterable<unknown> | Iterator<unknown>, sink: Sink): Promise<unknown> {
    const async = typeof (value as any)[Symbol.asyncIterator] === "function";
    const iterator: Iterator<unknown> | AsyncIterator<unknown> = async
        ? (value as AsyncIterable<unknown>)[Symbol.asyncIterator]()
        : (value as Iterator<unknown>);

    for (;;) {
        const step = await iterator.next();
        if (step.done) return (sink[DRAINED] = step.value);
        if (sink.signal.aborted) {
            await close(iterator);
            return undefined;
        }
        try {
            // Like `for await`, a sync generator's yielded promises are awaited.
            sink.emit(!async && step.value instanceof Promise ? await step.value : step.value);
        } catch (error) {
            await close(iterator);
            throw error;
        }
    }
}

/**
 * The stream-route output rule: an async iterable or generator is streamed, `undefined` sends
 * nothing, anything else (arrays and plain objects too) is sent as one chunk. Resolves what the
 * route's `next()` gets as `output`: the generator's return value, else the value itself.
 * Resolves `undefined` as soon as the client disconnects, so awaiting middleware never hangs.
 */
function drain(value: unknown, sink: Sink): unknown {
    if (!isIterable(value)) {
        if (value !== undefined) sink.emit(value);
        return (sink[DRAINED] = value);
    }
    return untilAbort(iterate(value, sink), sink.signal);
}

/** A handler whose output is sent inside the middleware chain, so `next()` spans the whole stream. */
function streamed(handler: (input: any) => unknown) {
    return (input: any): unknown => {
        const sink: Sink = input.stream;
        const output = handler(input);
        if (!(output instanceof Promise)) return drain(output, sink);
        return untilAbort(output, sink.signal).then((value) => drain(value, sink));
    };
}

/** With `debugLog`: report calls that can't reach the client once the stream's headers are sent. */
function onLateCall(response: LixnetResponse, warn: (call: string) => void): void {
    for (const call of ["header", "deleteHeader", "cookie", "deleteCookie", "code"] as const) {
        const original = response[call] as (...args: unknown[]) => void;
        (response as any)[call] = function (this: LixnetResponse, ...args: unknown[]) {
            warn(call);
            return original.apply(this, args);
        };
    }
}

export default class LixnetStreamServer<
    Events extends LXN_ServerClient_EventType = LXN_ServerClient_EventType,
    Routes extends LixnetRoutes = {},
    // Inferred from the `routes` option: its schemas (to type each handler) and its definitions.
    TSchemas extends Record<string, unknown> = {},
    TDefs extends Record<string, { handler: (input: any) => unknown }> = {},
    // Server middleware (the `use` option and `.use(...)`) and each `routes` entry's own `use`, typing `ctx`.
    const TUse extends Middleware = [],
    TUses = {}
> extends LixnetServerBase<
    LXNStreamServerEventInput<Events, keyof Events, any>
> {
    /** Type-only: routes from the `routes` option and `.route(...)`, read by `InferLixnetEvents`. */
    declare readonly "~routes": Routes & StreamRoutesFromDefinitions<TDefs>;

    private errorFormatter: (this: LixnetResponse) => Response;

    public constructor({
        routes,
        events,
        ...options
    }: LixnetServerBaseOptions & {
        /** Middleware for every stream route. Each may read what the ones before it add to `ctx`. */
        use?: TUse;
    } & LixnetUseCheck<TUse, {}> &
        LixnetRoutesOption<
            TDefs &
                LixnetRouteDefinitions<TSchemas, LixnetStreamInjections, LixnetMiddlewareContext<TUse>, TUses> &
                LixnetRouteUses<TUses> &
                LixnetRouteUsesCheck<TUses, LixnetMiddlewareContext<TUse>> &
                LixnetReservedSchemasCheck<TSchemas, LixnetStreamReservedKey>
        > = {} as never) {
        super(options);
        this.errorFormatter = getDefaultFormatter(this.defaultHeaders);

        for (const [event, route] of Object.entries(routes ?? events ?? {})) {
            this.register({ ...(route as object), event } as LXNStreamServerEventInput<Events, keyof Events>);
        }
    }

    /**
     * Adds middleware for the stream routes registered after this call. Each can add fields to `ctx`.
     * `next()` spans the whole stream: it resolves after the last chunk is sent (to the generator's
     * return value) and rejects if the stream fails.
     */
    public use<const M extends Middleware>(
        ...middleware: M & LixnetCheckMiddleware<M, LixnetMiddlewareContext<TUse>>
    ): LixnetStreamServer<Events, Routes, TSchemas, TDefs, [...TUse, ...M], TUses> {
        this.addMiddleware(middleware);
        return this as any;
    }

    /** Without a schema or input of its own: the handler gets only the injections (typed `ctx` included). */
    public route<K extends string, TResult, const U extends Middleware>(
        event: K,
        route: {
            schema?: undefined;
            use?: U;
            handler: (
                input: LixnetStreamInjections<LixnetMiddlewareContext<TUse> & LixnetMiddlewareContext<U>>
            ) => TResult;
        } & LixnetUseCheck<U, LixnetMiddlewareContext<TUse>>
    ): LixnetStreamServer<
        Events,
        Routes & Record<K, LixnetRoute<{}, StreamChunk<TResult, unknown>>>,
        TSchemas,
        TDefs,
        TUse,
        TUses
    >;

    /** Without a schema, the input is the handler's parameter type minus `request`/`response`/`ctx`/`stream`. */
    public route<K extends string, TParams, TResult, const U extends Middleware>(
        event: K,
        route: {
            schema?: undefined;
            use?: U;
            handler: (
                input: TParams &
                    LixnetStreamInjections<LixnetMiddlewareContext<TUse> & LixnetMiddlewareContext<U>>
            ) => TResult;
        } & LixnetUseCheck<U, LixnetMiddlewareContext<TUse>>
    ): LixnetStreamServer<
        Events,
        Routes & Record<K, LixnetRoute<Omit<TParams, keyof LixnetStreamInjections>, StreamChunk<TResult, TParams>>>,
        TSchemas,
        TDefs,
        TUse,
        TUses
    >;

    /**
     * Adds a stream event whose types are inferred. The client's chunk type is what the handler
     * yields (`async function* () { yield chunk }`), or, with `stream.emit(...)`, the type of an
     * annotated `stream: LXNStreamEmitter<T>` parameter.
     */
    public route<K extends string, TSchema extends StandardSchemaV1, TResult, const U extends Middleware>(
        event: K,
        route: {
            schema: TSchema;
            /** Middleware for this route only, run after the server's. */
            use?: U;
            handler: (
                input: StandardSchemaV1.InferOutput<TSchema> &
                    LixnetStreamInjections<LixnetMiddlewareContext<TUse> & LixnetMiddlewareContext<U>>
            ) => TResult;
        } & LixnetUseCheck<U, LixnetMiddlewareContext<TUse>> &
            LixnetReservedInputCheck<StandardSchemaV1.InferOutput<TSchema>, LixnetStreamReservedKey, "schema">
    ): LixnetStreamServer<
        Events,
        Routes & Record<K, LixnetRoute<StandardSchemaV1.InferInput<TSchema>, StreamChunk<TResult, unknown>>>,
        TSchemas,
        TDefs,
        TUse,
        TUses
    >;

    public route(
        event: string,
        route: { schema?: StandardSchemaV1; use?: Middleware; handler: (input: any) => unknown }
    ) {
        this.register({ ...route, event } as LXNStreamServerEventInput<Events, keyof Events>);
        return this;
    }

    public on<K extends keyof Events & string, const U extends Middleware>(
        input:
            | LXNStreamServerEventInput<
                  Events,
                  K,
                  LixnetMiddlewareContext<TUse> & LixnetMiddlewareContext<U>,
                  U
              > &
                  LixnetUseCheck<U, LixnetMiddlewareContext<TUse>> &
                  LixnetReservedInputCheck<FunctionInput<Events[K]>, LixnetStreamReservedKey, "handler">
            | LXNEventEntries<
                  Events,
                  {
                      [P in keyof Events & string]: LXNStreamServerEventInput<
                          Events,
                          P,
                          LixnetMiddlewareContext<TUse>
                      > &
                          LixnetReservedInputCheck<FunctionInput<Events[P]>, LixnetStreamReservedKey, "handler">;
                  }
              >
    ) {
        this.register(input as unknown as LXNStreamServerEventInput<Events, keyof Events>);
    }

    /** Wraps each handler so the chain's last step also sends its output (see `drain`). */
    protected override register(
        input: LXNStreamServerEventInput<Events, keyof Events, any> | LXNStreamServerEventInput<Events, keyof Events, any>[]
    ) {
        const entries = Array.isArray(input) ? input : [input];
        super.register(entries.map((entry) => ({ ...entry, handler: streamed(entry.handler) })));
    }

    public async handle(request: Request): Promise<Response> {
        const response = new LixnetResponse({ formatter: this.errorFormatter, serializer: this.serializer });

        const corsResponse = this.handleCors(request, response);
        if (corsResponse) return corsResponse;

        const parsed = await this.parse(request);
        if (!parsed.ok) {
            return this.fail(response, parsed);
        }

        const entry = parsed.entry;
        const newRequest: LixnetRequest = createLixnetRequest(request, response, parsed.body);

        const encoder = new TextEncoder();
        const abort = new AbortController();
        let controller!: ReadableStreamDefaultController<Uint8Array>;
        let closed = false;

        const body = new ReadableStream<Uint8Array>({
            start(c) {
                controller = c;
            },
            cancel() {
                // Client disconnected: stop emitting and let the handler observe it via stream.signal.
                closed = true;
                abort.abort();
            },
        });

        const write = (text: string) => {
            if (closed) return;
            controller.enqueue(encoder.encode(text));
        };

        // The Response is only created on the first chunk (or when the chain finishes), so status,
        // headers and cookies staged before that point are all sent, and an error thrown before
        // anything is streamed becomes a normal JSON error response.
        return new Promise<Response>((resolve) => {
            let started = false;
            // With debugLog: true once a late header/cookie/status call was reported (or must not be).
            let warned = false;

            const start = () => {
                if (started) return;
                started = true;
                resolve(
                    new Response(body, {
                        status: response.responseCode || 200,
                        headers: buildResponseHeaders(response, this.defaultHeaders, "application/x-ndjson"),
                    })
                );
                if (!this.debugLog) return;
                onLateCall(response, (call) => {
                    if (warned) return;
                    warned = true;
                    this.logger({
                        message: `response.${call}() after the first chunk has no effect: headers are already sent (event "${entry.event as string}")`,
                    });
                });
            };

            const stream: Sink = {
                signal: abort.signal,
                emit: (chunk: unknown) => {
                    start();
                    write(streamFrame(response, chunk));
                },
                [DRAINED]: NONE,
            };

            (async () => {
                try {
                    const output = await this.invoke(entry, parsed.input, { request: newRequest, response, stream });
                    // Middleware replaced the handler's output ({ output } short-circuit or recovery):
                    // send it by the same rule. After chunks were sent, it's appended to them.
                    if (!Object.is(output, stream[DRAINED])) await drain(output, stream);
                    start();
                } catch (error) {
                    const failure = this.failureFromThrown(error, entry.event as string);

                    if (!started) {
                        resolve(this.fail(response, failure));
                        return;
                    }

                    // Headers are already sent, so report the error as the final frame.
                    warned = true;
                    this.stageFailure(response, failure);
                    write(errorFrame(response));
                } finally {
                    if (started && !closed) {
                        closed = true;
                        controller.close();
                    }
                }
            })();
        });
    }
}
