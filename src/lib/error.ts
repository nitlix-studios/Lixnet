import type { StandardSchemaV1 } from "./standardschema";
import type { LixnetSerializer } from "./serializer";

/** Built-in error codes and their default HTTP statuses. Any other string is also a valid code. */
export const LIXNET_ERROR_STATUS = {
    BAD_REQUEST: 400,
    INVALID_INPUT: 400,
    UNAUTHORIZED: 401,
    FORBIDDEN: 403,
    NOT_FOUND: 404,
    CONFLICT: 409,
    TOO_MANY_REQUESTS: 429,
    INTERNAL: 500,
} as const;

export type LixnetErrorCode = keyof typeof LIXNET_ERROR_STATUS | (string & {});

/** One validation problem, sent as `data.issues` with `INVALID_INPUT`. */
export type LixnetIssue = {
    path: (string | number)[];
    message: string;
};

/** Converts Standard Schema issues into the `LixnetIssue`s sent to the caller. */
export function toIssues(issues: ReadonlyArray<StandardSchemaV1.Issue>): LixnetIssue[] {
    return issues.map((issue) => ({
        message: issue.message,
        path: (issue.path ?? []).map((segment) => {
            const key = typeof segment === "object" ? segment.key : segment;
            return typeof key === "number" ? key : String(key);
        }),
    }));
}

const LIXNET_ERROR_BRAND = Symbol.for("lixnet.error");

/** Picks a code for a status that came without one (e.g. `response.code(403)` + `response.error(...)`). */
export function codeForStatus(status: number): LixnetErrorCode {
    // INVALID_INPUT is skipped so a bare 400 maps to the generic BAD_REQUEST.
    for (const [code, codeStatus] of Object.entries(LIXNET_ERROR_STATUS)) {
        if (codeStatus === status && code !== "INVALID_INPUT") return code;
    }
    return status >= 500 ? "INTERNAL" : "BAD_REQUEST";
}

/**
 * Decodes `value` with the serializer; any failure becomes a `BAD_RESPONSE` `LixnetError` whose
 * `cause` is the decode error. Shared by both clients and `errorFromBody`.
 */
export function decodeResponse(
    serializer: LixnetSerializer,
    value: unknown,
    /** The server's URL, for the message. */
    from: string,
    status?: number,
    what = "the response"
): unknown {
    try {
        return serializer.deserialize(value);
    } catch (cause) {
        throw new LixnetError("BAD_RESPONSE", `Could not deserialize ${what} from ${from}`, { status, cause });
    }
}

/**
 * The `BAD_RESPONSE` thrown when a response's `serializer` echo isn't the client's serializer name
 * (`expected`, `undefined` for a client without one).
 */
export function serializerMismatch(from: string, expected: string | undefined, got: unknown, status?: number): LixnetError {
    const message =
        got === undefined
            ? `Server at ${from} did not confirm the "${expected}" serializer — is it an older Lixnet or configured without \`serializer\`?`
            : expected === undefined
              ? `Server at ${from} uses the ${JSON.stringify(got)} serializer; give the client the same \`serializer\``
              : `Server at ${from} uses the ${JSON.stringify(got)} serializer, but the client uses "${expected}"`;
    return new LixnetError("BAD_RESPONSE", message, { status });
}

/**
 * Rebuilds the error a server sent (`{ error, code?, data?, detail? }`) on the client. Returns a
 * `BAD_RESPONSE` error instead if `data` can't be decoded.
 */
export function errorFromBody(
    body: { error: string; code?: string; data?: unknown; detail?: string },
    /** Omitted for stream error frames (sent after a 200): derived from the code instead. */
    status?: number,
    /** Decodes `data`; pass it only when the server confirmed the same serializer, else `data` stays raw. */
    serializer?: LixnetSerializer,
    /** The server's URL, for messages. */
    from = "the server"
): LixnetError {
    const code = body.code ?? codeForStatus(status ?? 500);
    let data = body.data;
    if (serializer && data !== undefined) {
        try {
            data = decodeResponse(serializer, data, from, status, `the data of the "${code}" error (${body.error})`);
        } catch (error) {
            return error as LixnetError;
        }
    }
    return new LixnetError(code, body.error, { status, data, cause: body.detail });
}

/**
 * An error with a machine-readable `code`, an HTTP `status` and optional JSON `data`.
 *
 * Throw it from a handler to send it to the client as-is; `LixnetClient` throws it back on the
 * client, so `catch (e) { if (LixnetError.is(e) && e.code === "UNAUTHORIZED") ... }` works.
 */
export class LixnetError<TData = unknown> extends Error {
    public readonly code: LixnetErrorCode;
    public readonly status: number;
    public readonly data: TData | undefined;

    public constructor(
        code: LixnetErrorCode,
        message: string = code,
        options: { status?: number; data?: TData; cause?: unknown } = {}
    ) {
        super(message, options.cause === undefined ? undefined : { cause: options.cause });
        this.name = "LixnetError";
        this.code = code;
        this.status =
            options.status ??
            LIXNET_ERROR_STATUS[code as keyof typeof LIXNET_ERROR_STATUS] ??
            400;
        this.data = options.data;
        Object.defineProperty(this, LIXNET_ERROR_BRAND, { value: true });
    }

    /** Like `instanceof`, but also works across duplicate copies of Lixnet in one bundle. */
    public static is(error: unknown): error is LixnetError {
        return typeof error === "object" && error !== null && LIXNET_ERROR_BRAND in error;
    }
}
