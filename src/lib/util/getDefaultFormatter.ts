import type { LixnetResponse } from "./response";
import { LixnetError, codeForStatus } from "../error";

/*
 * Everything Lixnet writes to the wire is built here, and only here is the serializer applied.
 * Handlers and middleware stage raw values on the response; these helpers encode them.
 *
 * With a serializer, every JSON body (success and error) and the first stream frame carry
 * `serializer: "<name>"`, so a client can tell it is talking to a server that decodes and
 * encodes the same way. Without one, the wire shape is unchanged.
 */

export type ErrorBody = { error: string | null; code: string; data?: unknown; detail?: string; serializer?: string };

/** The serializer name to echo, if this body/frame should carry it. */
function echo(response: LixnetResponse): string | undefined {
    return response.serializerEchoed ? undefined : response.serializer?.name;
}

function serializeFailure(cause: unknown): LixnetError {
    return new LixnetError("INTERNAL", "Could not serialize the response", { cause });
}

/**
 * The `{ data }` body of a successful response. With a serializer, `data` is always encoded
 * (`undefined` included, so it round-trips); without one, no data is sent as `null`.
 * Throws whatever the serializer throws.
 */
export function dataBody(response: LixnetResponse): { data: unknown; serializer?: string } {
    const serializer = response.serializer;
    if (!serializer) return { data: response.responseData ?? null };
    return { data: serializer.serialize(response.responseData), serializer: serializer.name };
}

/**
 * The `{ error, code, data?, detail? }` body of an errored response. `data` is encoded with the
 * serializer; if that fails, `data` is dropped and the error kept.
 */
export function errorBody(response: LixnetResponse): ErrorBody {
    const body: ErrorBody = {
        error: response.responseError,
        code: response.responseErrorCode ?? codeForStatus(response.responseCode || 500),
    };
    let data = response.responseErrorData;
    if (data !== undefined && response.serializer) {
        try {
            data = response.serializer.serialize(data);
        } catch {
            data = undefined;
        }
    }
    if (data !== undefined) body.data = data;
    if (response.responseErrorDetail) body.detail = response.responseErrorDetail;
    const name = echo(response);
    if (name !== undefined) body.serializer = name;
    return body;
}

/** `dataBody` as JSON text. Throws a 500 `LixnetError` "Could not serialize the response" on failure. */
export function dataJSON(response: LixnetResponse): string {
    try {
        return JSON.stringify(dataBody(response));
    } catch (cause) {
        throw serializeFailure(cause);
    }
}

/** `errorBody` as JSON text. Never throws: `data` that JSON can't carry (e.g. BigInt, circular) is dropped. */
export function errorJSON(response: LixnetResponse): string {
    const body = errorBody(response);
    try {
        return JSON.stringify(body);
    } catch {
        delete body.data;
        return JSON.stringify(body);
    }
}

/**
 * One NDJSON stream frame, `{"stream":true,"data":…}\n` (plus `"serializer"` on the first frame).
 * Throws like `dataJSON` if the chunk can't be encoded.
 */
export function streamFrame(response: LixnetResponse, chunk: unknown): string {
    const serializer = response.serializer;
    let text: string;
    try {
        if (!serializer) return JSON.stringify({ stream: true, data: chunk }) + "\n";
        const data = serializer.serialize(chunk);
        text = response.serializerEchoed
            ? JSON.stringify({ stream: true, data })
            : JSON.stringify({ stream: true, data, serializer: serializer.name });
    } catch (cause) {
        throw serializeFailure(cause);
    }
    response.serializerEchoed = true;
    return text + "\n";
}

/** The final NDJSON error frame (`errorJSON` plus a newline; echoes the serializer if it's the first frame). Never throws. */
export function errorFrame(response: LixnetResponse): string {
    const text = errorJSON(response) + "\n";
    response.serializerEchoed = true;
    return text;
}

/** Defaults, then staged header sets/deletes, then staged cookies as `Set-Cookie`. */
export function buildResponseHeaders(
    response: LixnetResponse,
    defaultHeaders: Record<string, string>,
    contentType: string
): Headers {
    const headers = new Headers({
        "Content-Type": contentType,
        "X-Server": "Lixnet",
        ...defaultHeaders,
    });
    for (const [headerName, headerValue] of Object.entries(response.responseHeaders)) {
        headers.set(headerName, headerValue);
    }
    for (const headerName of response.responseHeaderDeletes) {
        headers.delete(headerName);
    }
    for (const [cookieName, cookie] of Object.entries(response.responseCookies)) {
        if (cookie.type === "value") {
            const opts = cookie.options ?? {};
            // Encoded so any value is header-safe; request.cookies() decodes it back.
            const parts: string[] = [`${cookieName}=${encodeURIComponent(cookie.value ?? "")}`];
            if (opts.domain) parts.push(`Domain=${opts.domain}`);
            if (opts.path) parts.push(`Path=${opts.path}`);
            if ("maxAge" in opts && typeof (opts as any).maxAge === "number") {
                parts.push(`Max-Age=${(opts as any).maxAge}`);
            }
            if (opts.httpOnly) parts.push("HttpOnly");
            if (opts.secure) parts.push("Secure");
            if (opts.sameSite) parts.push(`SameSite=${opts.sameSite}`);
            headers.append("Set-Cookie", parts.join("; "));
        }
        else if (cookie.type === "delete") {
            const opts = (cookie.options ?? {}) as any;
            const parts: string[] = [`${cookieName}=`, "Max-Age=0"];
            parts.push(`Path=${opts.path ?? "/"}`);
            if (opts.domain) parts.push(`Domain=${opts.domain}`);
            if (opts.httpOnly) parts.push("HttpOnly");
            if (opts.secure) parts.push("Secure");
            if (opts.sameSite) parts.push(`SameSite=${opts.sameSite}`);
            headers.append("Set-Cookie", parts.join("; "));
        }
        else {
            throw new Error(`Unknown cookie type: ${cookie.type}`);
        }
    }

    return headers;
}

/**
 * The default formatter. Throws a 500 `LixnetError` when the success body can't be encoded;
 * the server turns that into an error response.
 */
export default function (defaultHeaders: Record<string, string>) {
    return function formatter(this: LixnetResponse): Response {
        if (this.responseError) {
            return new Response(errorJSON(this), {
                status: this.responseCode || 500,
                headers: buildResponseHeaders(this, defaultHeaders, "application/json"),
            });
        }

        const body = dataJSON(this);
        return new Response(body, {
            status: this.responseCode || 200,
            headers: buildResponseHeaders(this, defaultHeaders, "application/json"),
        });
    };
}
