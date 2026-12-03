import type { StandardSchemaV1 } from "./standardschema";
import LixnetLog from "./util/log";
import type { DebugLogger } from "./types";
import type { LixnetResponse } from "./util/response";
import type { LixnetRequest } from "./util/request";
import { type LixnetMiddleware, runMiddleware } from "./middleware";
import type { LixnetSerializer } from "./serializer";
import { LixnetError, type LixnetErrorCode, toIssues } from "./error";
import {
    type LixnetCorsOptions,
    assertCorsOptions,
    corsHeaders,
    isOriginAllowed,
    preflightHeaders,
} from "./util/cors";

export type LixnetServerBaseOptions = {
    /** Log failed requests (including the thrown error) through `logger`. */
    debugLog?: boolean;
    /**
     * Add the underlying error message to error responses as `detail`.
     * Off by default: exception messages can leak internals (SQL, connection strings).
     */
    exposeErrors?: boolean;
    logger?: DebugLogger;
    defaultHeaders?: Record<string, string>;
    /**
     * Handle CORS: answers `OPTIONS` preflights (cached for `maxAge`, default 7200s), adds CORS
     * headers to every response, and rejects requests from origins that aren't allowed.
     */
    cors?: LixnetCorsOptions;
    /**
     * Middleware run before every route, in order (routes added with `.use(...)` later get those too).
     * Each can add fields to the handler's `ctx`.
     */
    use?: readonly LixnetMiddleware<any, any>[];
    /**
     * Serializer for inputs, outputs and error `data`, for types JSON can't carry (e.g. `lixnetJSON`).
     * The client must use the same one: requests with another (or none) are rejected.
     */
    serializer?: LixnetSerializer;
};

type EventEntry = {
    event: PropertyKey;
    schema?: StandardSchemaV1;
    handler: (input: any) => unknown;
    /** The route's own middleware, run after the server's. */
    use?: readonly LixnetMiddleware<any, any>[];
};

/** An entry as stored: with the full middleware chain resolved when it was registered. */
type StoredEntry<TEntry> = TEntry & { middleware: readonly LixnetMiddleware<any, any>[] };

/** A failed request, before it's written to the response. */
type Failure = {
    error: string;
    status: number;
    code: LixnetErrorCode;
    data?: unknown;
    /** Logged with `debugLog`; its message becomes `detail` with `exposeErrors`. */
    cause?: unknown;
    event?: string;
};

/**
 * `input` is deserialized but not validated: validation runs in `invoke`, after middleware.
 * `body` is the raw request body, kept so handlers can re-read it without `request.clone()`.
 */
type ParsedRpcRequest<TEntry> =
    | { ok: true; entry: StoredEntry<TEntry>; input: any; body: string }
    | ({ ok: false } & Failure);

type Injections = { request: LixnetRequest; response: LixnetResponse } & Record<string, unknown>;

/** The schema's output, or an `INVALID_INPUT` error with the issues (always sent: they're for the caller). */
function validOutput(result: StandardSchemaV1.Result<unknown>): any {
    if (!result.issues) return result.value;
    throw new LixnetError("INVALID_INPUT", "Invalid input", {
        data: { issues: toIssues(result.issues) },
        cause: result.issues,
    });
}

/** Last step of the chain: validate (without an extra tick when the schema is sync), then call the handler. */
function callHandler(entry: EventEntry, input: any, injections: Injections, ctx: object): unknown {
    if (!entry.schema) return entry.handler({ ...input, ...injections, ctx });

    const result = entry.schema["~standard"].validate(input);
    if (result instanceof Promise) {
        return result.then((r) => entry.handler({ ...validOutput(r), ...injections, ctx }));
    }
    return entry.handler({ ...validOutput(result), ...injections, ctx });
}

function describeError(cause: unknown): string | undefined {
    if (cause === undefined) return undefined;
    if (cause instanceof Error) return cause.message;
    if (Array.isArray(cause)) return cause.map((issue) => issue?.message ?? String(issue)).join("; ");
    return String(cause);
}

/** Shared request parsing and error handling for `LixnetServer` and `LixnetStreamServer`. */
export default abstract class LixnetServerBase<TEntry extends EventEntry> {
    protected events: Record<string, StoredEntry<TEntry>> = {};
    protected middleware: LixnetMiddleware<any, any>[];
    protected serializer?: LixnetSerializer;
    protected logger: DebugLogger = LixnetLog;
    protected debugLog: boolean;
    protected exposeErrors: boolean;
    protected defaultHeaders: Record<string, string>;
    protected cors?: LixnetCorsOptions;

    protected constructor({
        debugLog = false,
        exposeErrors = false,
        logger,
        defaultHeaders = {},
        cors,
        use = [],
        serializer,
    }: LixnetServerBaseOptions) {
        if (cors) assertCorsOptions(cors);
        this.cors = cors;
        this.debugLog = debugLog;
        this.exposeErrors = exposeErrors;
        this.defaultHeaders = defaultHeaders;
        this.middleware = [...use];
        this.serializer = serializer;
        if (logger) this.logger = logger;
    }

    /** Each entry keeps the server middleware registered so far, so `.use(...)` only affects later routes. */
    protected register(input: TEntry | TEntry[]) {
        const entries = Array.isArray(input) ? input : [input];
        for (const entry of entries) {
            this.events[entry.event as string] = {
                ...entry,
                middleware: [...this.middleware, ...(entry.use ?? [])],
            };
        }
    }

    protected addMiddleware(middleware: readonly LixnetMiddleware<any, any>[]) {
        this.middleware.push(...middleware);
    }

    /**
     * Runs the entry's middleware, then validates the input against its schema, then runs its
     * handler with `ctx` and the injections. Resolves (or returns, when sync) the output.
     * Middleware sees the deserialized input; the handler gets the schema's output. A validation
     * failure is thrown as an `INVALID_INPUT` `LixnetError` inside the chain, so middleware can catch it.
     */
    protected invoke(
        entry: StoredEntry<TEntry>,
        input: any,
        injections: Injections
    ): Promise<unknown> | unknown {
        if (entry.middleware.length === 0) {
            return callHandler(entry, input, injections, {});
        }
        return runMiddleware(
            entry.middleware,
            { request: injections.request, response: injections.response, event: entry.event as string, input },
            (ctx) => callHandler(entry, input, injections, ctx)
        );
    }

    protected async parse(request: Request): Promise<ParsedRpcRequest<TEntry>> {
        // Read once as text: handlers get it back through LixnetRequest's body methods.
        let body: string;
        let json: any;
        try {
            body = await request.text();
            json = JSON.parse(body);
        } catch (cause) {
            return { ok: false, error: "Invalid JSON", status: 400, code: "BAD_REQUEST", cause };
        }

        if (json === null || typeof json !== "object" || Array.isArray(json)) {
            return { ok: false, error: "Invalid request body", status: 400, code: "BAD_REQUEST" };
        }

        // The client names its serializer; it must be the server's (both absent is plain JSON).
        // `null` counts as absent: some clients always send the field.
        const expected = this.serializer?.name;
        if ((json.serializer ?? undefined) !== expected) {
            return {
                ok: false,
                error: expected
                    ? `This server uses the "${expected}" serializer; give the client the same \`serializer\``
                    : `This server has no serializer, but the request used ${JSON.stringify(json.serializer)}`,
                status: 400,
                code: "BAD_REQUEST",
            };
        }

        if (typeof json.event !== "string" || !json.event) {
            return { ok: false, error: "Event not found", status: 400, code: "BAD_REQUEST" };
        }

        if (!("input" in json)) {
            return { ok: false, error: "Input not found", status: 400, code: "BAD_REQUEST" };
        }

        // hasOwn so names like "constructor" or "toString" don't resolve to prototype members.
        if (!Object.hasOwn(this.events, json.event)) {
            return {
                ok: false,
                error: "Event not found",
                status: 404,
                code: "NOT_FOUND",
                event: json.event,
            };
        }
        const entry = this.events[json.event]!;

        let input = json.input;
        if (this.serializer) {
            try {
                // lixnetJSON (and only it) offers a faster decoder for JSON it doesn't have to copy,
                // which skips decoding when the body has no tagged value (see `~received`).
                const received = (this.serializer.deserialize as { "~received"?: (text: string) => LixnetSerializer })["~received"];
                input = (received ? received(body) : this.serializer).deserialize(input);
            } catch (cause) {
                return {
                    ok: false,
                    error: "Invalid input encoding",
                    status: 400,
                    code: "BAD_REQUEST",
                    cause,
                    event: json.event,
                };
            }
        }

        return { ok: true, entry, input, body };
    }

    /**
     * With `cors` set: answers preflights and rejects disallowed origins (returns the Response),
     * otherwise stages CORS headers on `response` (handlers can still override them) and returns null.
     */
    protected handleCors(request: Request, response: LixnetResponse): Response | null {
        if (!this.cors) return null;

        // No Origin header: same-origin GET or a server-to-server call (e.g. SSR), not CORS.
        const origin = request.headers.get("Origin");
        if (!origin) {
            return request.method === "OPTIONS" ? new Response(null, { status: 204 }) : null;
        }

        if (!isOriginAllowed(this.cors, origin)) {
            if (request.method === "OPTIONS") return new Response(null, { status: 403 });
            return this.fail(response, {
                error: "Origin not allowed",
                status: 403,
                code: "FORBIDDEN",
                cause: origin,
            });
        }

        if (request.method === "OPTIONS") {
            return new Response(null, {
                status: 204,
                headers: preflightHeaders(
                    this.cors,
                    origin,
                    request.headers.get("Access-Control-Request-Headers")
                ),
            });
        }

        response.headers(corsHeaders(this.cors, origin));
        return null;
    }

    /** A `LixnetError` is sent as thrown; anything else becomes a generic 500 "Handler error". */
    protected failureFromThrown(error: unknown, event: string): Failure {
        if (LixnetError.is(error)) {
            return {
                error: error.message,
                status: error.status,
                code: error.code,
                data: error.data,
                cause: error.cause ?? error,
                event,
            };
        }

        return { error: "Handler error", status: 500, code: "INTERNAL", cause: error, event };
    }

    /** Logs the failure (with `debugLog`) and stages it on the response with its status. */
    protected stageFailure(
        response: LixnetResponse,
        { error, status, code, data, cause, event }: Failure
    ): void {
        if (this.debugLog) {
            this.logger({
                error: true,
                message: event ? `${error} (event "${event}")` : error,
                cause,
            });
        }

        // `data` stays raw: the body helpers encode it with the response's serializer.
        response.code(status);
        response.error(error, {
            code,
            data,
            detail: this.exposeErrors ? describeError(cause) : undefined,
        });
    }

    /** Stages the failure and formats it. Never throws: if formatting fails, a bare 500 is sent. */
    protected fail(response: LixnetResponse, failure: Failure): Response {
        this.stageFailure(response, failure);
        try {
            return response.format();
        } catch (cause) {
            if (this.debugLog) {
                this.logger({ error: true, message: "Could not format the error response", cause });
            }
            return Response.json(
                { error: "Could not serialize the response", code: "INTERNAL" },
                { status: 500, headers: { "X-Server": "Lixnet" } }
            );
        }
    }
}
