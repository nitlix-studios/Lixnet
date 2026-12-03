import type {
    FunctionInput,
    FunctionOutput,
    LXNCallArgs,
    LXN_ServerClient_EventType,
    LixnetClientOptions,
    LixnetFetch,
} from "./types";
import type { InferLixnetEvents } from "./router";
import withJsonContentType from "./util/withJsonContentType";
import createCaller from "./util/createCaller";
import { LixnetError, codeForStatus, decodeResponse, errorFromBody, serializerMismatch } from "./error";
import { received, requestBody } from "./client";
import type { LixnetSerializer } from "./serializer";

type Prettify<T> = { [K in keyof T]: T[K] } & {};

export type LXNStreamCallOptions<TChunk> = Prettify<{
    onStreamChunk?: (chunk: TChunk) => void;
} & Omit<RequestInit, "method" | "body">>;

/** One function per stream event: `caller.generate(input, { onStreamChunk })` is `client.call("generate", ...)`. */
export type LixnetStreamCaller<Events> = {
    [K in keyof Events]: (
        ...args: LXNCallArgs<FunctionInput<Events[K]>, LXNStreamCallOptions<FunctionOutput<Events[K]>>>
    ) => Promise<void>;
};

export default class LixnetStreamClient<
    Contract extends LXN_ServerClient_EventType,
    Events extends LXN_ServerClient_EventType = InferLixnetEvents<Contract>
> {
    private rpcUrl: string;
    private fetcher?: LixnetFetch;
    private serializer?: LixnetSerializer;

    /** Every stream event as a typed function, like `LixnetClient.caller`. */
    public readonly caller: LixnetStreamCaller<Events>;

    public constructor({ rpcUrl, fetch, serializer }: LixnetClientOptions) {
        this.rpcUrl = rpcUrl;
        this.fetcher = fetch;
        this.serializer = serializer;
        this.caller = createCaller((event, ...args) => this.call(event as keyof Events, ...(args as any)));
    }

    /** Resolves when the stream ends; throws if the server returns or streams an error. */
    public async call<K extends keyof Events>(
        event: K,
        ...[input, options = {}]: LXNCallArgs<
            FunctionInput<Events[K]>,
            LXNStreamCallOptions<FunctionOutput<Events[K]>>
        >
    ): Promise<void> {
        const { onStreamChunk, ...fetchOptions } = options;

        // Called unbound: a native fetch invoked as a method of this client throws "Illegal invocation".
        const send = this.fetcher ?? fetch;
        const response = await send(this.rpcUrl, {
            ...fetchOptions,
            method: "POST",
            headers: withJsonContentType(fetchOptions.headers),
            body: requestBody(event as string, input, this.serializer),
        });

        if (!response.ok) {
            const text = await response.text().catch(() => "");
            let json: any = null;
            try {
                json = JSON.parse(text);
            } catch {}
            if (json && typeof json.error === "string") {
                // Data is decoded only when the server confirmed the same serializer.
                const confirmed = json.serializer === this.serializer?.name;
                throw errorFromBody(json, response.status, confirmed ? received(this.serializer, text) : undefined, this.rpcUrl);
            }
            throw new LixnetError(
                codeForStatus(response.status),
                `Stream request failed with status ${response.status}`,
                { status: response.status }
            );
        }

        if (!response.body) {
            throw new LixnetError("BAD_RESPONSE", `Stream response from ${this.rpcUrl} has no body`, { status: response.status });
        }

        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        let checked = false;
        let serializer = this.serializer;

        const handleLine = (line: string) => {
            const trimmed = line.trim();
            if (!trimmed) return;

            let parsed: any;
            try {
                parsed = JSON.parse(trimmed);
            } catch {
                return; // skip malformed line
            }

            const isError = typeof parsed?.error === "string";
            if (!isError && parsed?.stream !== true) return;

            // Only the first frame echoes the server's serializer: check it once per stream.
            if (!checked) {
                checked = true;
                if (parsed.serializer !== this.serializer?.name) {
                    if (!isError) throw serializerMismatch(this.rpcUrl, this.serializer?.name, parsed.serializer);
                    serializer = undefined; // keep the error, leave its data raw
                }
            }

            // Per line: lixnetJSON skips decoding frames whose text has no tagged value.
            const lineSerializer = received(serializer, trimmed);
            if (isError) throw errorFromBody(parsed, undefined, lineSerializer, this.rpcUrl);
            onStreamChunk?.(lineSerializer ? (decodeResponse(lineSerializer, parsed.data, this.rpcUrl) as any) : parsed.data);
        };

        try {
            while (true) {
                const { done, value } = await reader.read();
                if (done) break;

                buffer += decoder.decode(value, { stream: true });
                const lines = buffer.split("\n");
                buffer = lines.pop()!;
                lines.forEach(handleLine);
            }

            handleLine(buffer + decoder.decode());
        } catch (error) {
            await reader.cancel().catch(() => {});
            throw error;
        }
    }
}
