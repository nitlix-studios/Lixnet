import type { StandardSchemaV1 } from "./standardschema";
import type { LixnetRequest } from "./util/request";
import type { LixnetResponse } from "./util/response";
import type { LixnetSerializer } from "./serializer";

export type DebugLogger = ({
    error,
    message,
    cause,
}: {
    error?: boolean;
    message: string;
    /** The underlying exception or validation error, when there is one. */
    cause?: unknown;
}) => void;

export type FunctionInput<T> = T extends (input: infer TInput) => any
    ? TInput
    : { _TYPE_ERROR_: "Event definition must be a function type" };

export type FunctionOutput<T> = T extends (...args: any) => infer R
    ? Awaited<R>
    : { _TYPE_ERROR_: "Event definition must be a function type" };

/** `input` may be omitted when the event has no required input fields (e.g. `() => ...`). */
export type LXNCallArgs<TInput, TOptions> = {} extends TInput
    ? [input?: TInput, options?: TOptions]
    : [input: TInput, options?: TOptions];

export type LXNServerHandler<Input, Output> = (
    input: Input
) => Promise<Output> | Output;

export type LXN_ServerClient_EventType = object;

/**
 * The `fetch` a client sends requests with. Any `fetch`-compatible function works, e.g. a
 * wrapper adding auth, or `(url, init) => server.handle(new Request(url, init))` for tests and SSR.
 */
export type LixnetFetch = (url: string, init: RequestInit) => Promise<Response>;

export type LixnetClientOptions = {
    rpcUrl: string;
    /** Defaults to the global `fetch`, looked up on every call. */
    fetch?: LixnetFetch;
    /** Must be the server's serializer (e.g. `lixnetJSON`), or absent when the server has none. */
    serializer?: LixnetSerializer;
};

/** A schema whose parsed output must match the event's declared input type. */
export type LXNEventSchema<Events, K extends keyof Events> = StandardSchemaV1<
    any,
    FunctionInput<Events[K]>
>;

/** One registration per event name, so arrays passed to `on()` are typed per element. */
export type LXNEventEntries<
    Events,
    TEntry extends { [K in keyof Events & string]: unknown }
> = TEntry[keyof Events & string][];

/** The inbound request passed to handlers (Next.js–style `cookies()` / `headers()`). */
export type { LixnetRequest as LXN_ServerClient_Request } from "./util/request";

/** Injected into every handler next to its input. `ctx` holds what the route's middleware added. */
export type LixnetServerInjections<TCtx = {}> = {
    request: LixnetRequest;
    response: LixnetResponse;
    ctx: TCtx;
};

/** The `stream` object injected into stream event handlers. */
export type LXNStreamEmitter<TChunk> = {
    /** Sends a chunk. The first call sends the response headers; later header/cookie changes are ignored. */
    emit: (chunk: TChunk) => void;
    /** Aborted when the client disconnects; `emit` becomes a no-op from then on. */
    signal: AbortSignal;
};

export type LixnetStreamInjections<TCtx = {}> = LixnetServerInjections<TCtx> & {
    stream: LXNStreamEmitter<unknown>;
};

/** Input keys a route can't use: the injections next to the input would overwrite them. */
export type LixnetReservedKey = keyof LixnetServerInjections;
/** Stream routes also reserve `stream`. */
export type LixnetStreamReservedKey = keyof LixnetStreamInjections;

/**
 * Type-only check that a route's input (its schema's output or contract input) has no reserved key.
 * `{}` when it's fine; otherwise `{ [TField]: "Lixnet: input key \"ctx\" is reserved" }`, which,
 * intersected into the route, turns `TField` into a compile error naming the key.
 */
export type LixnetReservedInputCheck<TInput, TReserved extends PropertyKey, TField extends PropertyKey> =
    0 extends 1 & TInput
        ? {}
        : [Extract<KeysOf<TInput>, TReserved>] extends [never]
          ? {}
          : { [P in TField]: `Lixnet: input key "${Extract<KeysOf<TInput>, TReserved> & string}" is reserved` };

/** Keys of every member of a union. */
type KeysOf<T> = T extends unknown ? keyof T : never;

/** {@link LixnetReservedInputCheck} for each schema of the `routes` constructor option. */
export type LixnetReservedSchemasCheck<TSchemas, TReserved extends PropertyKey> = {
    [K in Extract<keyof TSchemas, string>]: TSchemas[K] extends StandardSchemaV1
        ? LixnetReservedInputCheck<StandardSchemaV1.InferOutput<TSchemas[K]>, TReserved, "schema">
        : {};
};
