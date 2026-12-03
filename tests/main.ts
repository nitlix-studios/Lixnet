// Stream smoke test: a contract-typed stream server and client, in-process.
// Runtime: bun tests/main.ts
import { LixnetStreamClient, LixnetStreamServer } from "../src/exports";

interface LXNRPC_StreamEvents {
    cache_getProfile: ({ search }: { search: string }) => { message: string };
}

const server = new LixnetStreamServer<LXNRPC_StreamEvents>({});

server.on({
    event: "cache_getProfile",
    handler: async ({ search, stream }) => {
        stream.emit({ message: `Hello, ${search}!` });
    },
});

const client = new LixnetStreamClient<LXNRPC_StreamEvents>({
    rpcUrl: "http://local/stream",
    fetch: (url, init) => server.handle(new Request(url, init)),
});

const messages: string[] = [];
await client.call("cache_getProfile", { search: "John Doe" }, {
    onStreamChunk: (chunk) => messages.push(chunk.message),
});

if (messages.join() !== "Hello, John Doe!") throw new Error(`FAILED: got ${JSON.stringify(messages)}`);
console.log("main: all checks passed");
