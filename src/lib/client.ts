import type {
    FunctionInput,
    FunctionOutput,
    LXNCallArgs,
    LXN_ServerClient_EventType,
    LixnetClientOptions,
    LixnetFetch,
} from "./types";
import type { LixnetReceivedHint, LixnetSerializer } from "./serializer";
import type { InferLixnetEvents } from "./router";
import withJsonContentType from "./util/withJsonContentType";
import createCaller from "./util/createCaller";
import { LixnetError, codeForStatus, decodeResponse, errorFromBody, serializerMismatch } from "./error";

/** The `{ event, input, serializer? }` request body, shared with `LixnetStreamClient`. */
export function requestBody(event: string, input: unknown, serializer?: LixnetSerializer): string {
    // An omitted input is sent as `{}` so the server's schema sees an object.
    const value = input === undefined ? {} : input;
    if (!serializer) return JSON.stringify({ event, input: value });
    return JSON.stringify({ event, input: serializer.serialize(value), serializer: serializer.name });
}

type ExtractRPCResponse<T> = T extends (...args: any) => infer R
    ? Awaited<R>
    : never;

/** One function per event: `caller.greet({ name })` is `client.call("greet", { name })`. */
export type LixnetCaller<Events> = {
    [K in keyof Events]: (
        ...args: LXNCallArgs<FunctionInput<Events[K]>, RequestInit>
    ) => Promise<FunctionOutput<Events[K]>>;
};

/** `Contract` is either an events contract or `typeof server` for a server built with `.route(...)`. */
export default class LixnetClient<
    Contract extends LXN_ServerClient_EventType,
    Events extends LXN_ServerClient_EventType = InferLixnetEvents<Contract>
> {
    private rpcUrl: string;
    private fetcher?: LixnetFetch;
    private serializer?: LixnetSerializer;

    /**
     * Every event as a typed function: `await client.caller.greet({ name: "World" })`.
     * Destructuring works too (`const { greet } = client.caller`). An event named `then` can only
     * be called through `call(...)`.
     */
    public readonly caller: LixnetCaller<Events>;

    public constructor({ rpcUrl, fetch, serializer }: LixnetClientOptions) {
        this.rpcUrl = rpcUrl;
        this.fetcher = fetch;
        this.serializer = serializer;
        this.caller = createCaller((event, ...args) => this.call(event as keyof Events, ...(args as any)));
    }

    public async call<K extends keyof Events>(
        event: K,
        ...[input, options = {}]: LXNCallArgs<FunctionInput<Events[K]>, RequestInit>
    ): Promise<ExtractRPCResponse<Events[K]>> {
        // Called unbound: a native fetch invoked as a method of this client throws "Illegal invocation".
        const send = this.fetcher ?? fetch;
        const response = await send(this.rpcUrl, {
            ...options,
            method: "POST",
            headers: withJsonContentType(options.headers),
            body: requestBody(event as string, input, this.serializer),
        });

        // As text first: lixnetJSON can skip decoding when the text has no tagged value.
        const text = await response.text().catch(() => "");
        let json: any = null;
        try {
            json = JSON.parse(text);
        } catch {}

        // Not a Lixnet response, e.g. a proxy's HTML error page.
        if (json === null || typeof json !== "object") {
            throw new LixnetError(
                response.ok ? "BAD_RESPONSE" : codeForStatus(response.status),
                `Unexpected response from ${this.rpcUrl} (status ${response.status})`,
                { status: response.status }
            );
        }

        // A server with a serializer echoes its name; anything else means the two disagree on encoding.
        const serializer = this.serializer;
        const confirmed = json.serializer === serializer?.name;

        if (typeof json.error === "string") {
            // Without a confirmed serializer the error is still worth throwing, but its data stays raw.
            throw errorFromBody(json, response.status, confirmed ? received(serializer, text) : undefined, this.rpcUrl);
        }

        if (!confirmed) throw serializerMismatch(this.rpcUrl, serializer?.name, json.serializer, response.status);
        if (!serializer) return json.data;
        return decodeResponse(received(serializer, text), json.data, this.rpcUrl, response.status) as ExtractRPCResponse<Events[K]>;
    }
}

/**
 * The serializer to decode a value parsed from `text` with. lixnetJSON offers a faster one for
 * fresh `JSON.parse` output (decodes in place, or not at all when `text` has no tagged value);
 * any other serializer is used as-is. Shared with `LixnetStreamClient`.
 */
export function received<S extends LixnetSerializer | undefined>(serializer: S, text: string): S {
    return ((serializer?.deserialize as LixnetReceivedHint | undefined)?.["~received"]?.(text) ?? serializer) as S;
}
