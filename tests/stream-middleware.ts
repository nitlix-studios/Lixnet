// Stream routes: middleware wraps the whole stream, the output rule, disconnects and late headers.
// Runtime: bun tests/stream-middleware.ts
import { z } from "zod";
import {
    LixnetError,
    LixnetStreamClient,
    LixnetStreamServer,
    lixnetJSON,
    lixnetMiddleware,
} from "../src/exports";

function assert(condition: unknown, message: string): asserts condition {
    if (!condition) throw new Error(`FAILED: ${message}`);
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const call = (server: { handle(r: Request): Promise<Response> }, event: string, input: unknown = {}) =>
    server.handle(new Request("http://local/rpc", { method: "POST", body: JSON.stringify({ event, input }) }));

const frames = async (response: Response) =>
    (await response.text())
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line));

const chunks = async (response: Response) =>
    (await frames(response)).filter((frame) => frame.stream).map((frame) => frame.data);

// ---------------------------------------------------------------- ordering, errors, timing
const log: string[] = [];
const order = lixnetMiddleware(async ({ next }) => {
    log.push("before");
    const result = await next();
    log.push(`after:${JSON.stringify(result.output)}`);
    return result;
});

let caught: unknown;
const mapErrors = lixnetMiddleware(async ({ next }) => {
    try {
        return await next();
    } catch (error) {
        caught = error;
        throw new LixnetError("FORBIDDEN", "mapped");
    }
});
const recover = lixnetMiddleware(async ({ next }) => {
    try {
        return await next();
    } catch {
        return { output: "fallback" };
    }
});

let elapsed = 0;
const timing = lixnetMiddleware(async ({ next }) => {
    const t = performance.now();
    try {
        return await next();
    } finally {
        elapsed = performance.now() - t;
    }
});

const server = new LixnetStreamServer()
    .route("gen", {
        use: [order],
        handler: async function* () {
            log.push("yield 1");
            yield 1;
            log.push("yield 2");
            yield 2;
            return "done";
        },
    })
    .route("emit", {
        use: [order],
        handler: ({ stream }) => {
            log.push("emit");
            stream.emit("a");
            stream.emit("b");
        },
    })
    .route("emitAsync", {
        use: [order],
        handler: async ({ stream }) => {
            await sleep(1);
            log.push("emit");
            stream.emit("a");
        },
    })
    .route("mapped", {
        use: [mapErrors],
        handler: async function* () {
            yield 1;
            throw new Error("gen fail");
        },
    })
    .route("recovered", {
        use: [recover],
        handler: async function* () {
            yield 1;
            throw new Error("gen fail");
        },
    })
    .route("slow", {
        use: [timing],
        handler: async function* () {
            yield 1;
            await sleep(30);
            yield 2;
        },
    })
    .route("shortArray", { use: [async () => ({ output: [1, 2, 3] })], handler: async function* () { yield 9; } })
    .route("shortGen", {
        use: [async () => ({ output: (function* () { yield "x"; yield "y"; })() })],
        handler: async function* () { yield 9; },
    })
    .route("object", { handler: () => ({ a: 1 }) })
    .route("array", { use: [order], handler: async () => [1, 2] })
    .route("nothing", { handler: () => undefined })
    .route("syncGen", { handler: function* () { yield 1; yield 2; } });

log.length = 0;
assert(JSON.stringify(await chunks(await call(server, "gen"))) === "[1,2]", "generator chunks");
assert(
    log.join("|") === 'before|yield 1|yield 2|after:"done"',
    `ordering before -> chunks -> after, next() gets the return value (${log.join("|")})`
);

for (const event of ["emit", "emitAsync"]) {
    log.length = 0;
    const sent = await chunks(await call(server, event));
    assert(sent.length > 0 && sent[0] === "a", `${event} chunks`);
    assert(log.join("|") === "before|emit|after:undefined", `${event} ordering (${log.join("|")})`);
}

let body = await frames(await call(server, "mapped"));
assert((caught as Error)?.message === "gen fail", "middleware catches a mid-stream error");
assert(body.length === 2 && body[0].data === 1 && body[1].code === "FORBIDDEN" && body[1].error === "mapped", "mapped error frame");

body = await frames(await call(server, "recovered"));
assert(
    JSON.stringify(body) === '[{"stream":true,"data":1},{"stream":true,"data":"fallback"}]',
    `recovery output is appended as a chunk (${JSON.stringify(body)})`
);

assert(JSON.stringify(await chunks(await call(server, "slow"))) === "[1,2]", "slow chunks");
assert(elapsed >= 25, `timing middleware sees the whole stream (${elapsed}ms)`);

// ---------------------------------------------------------------- the output rule
assert(JSON.stringify(await chunks(await call(server, "shortArray"))) === "[[1,2,3]]", "short-circuit array: one chunk");
assert(JSON.stringify(await chunks(await call(server, "shortGen"))) === '["x","y"]', "short-circuit generator: streamed");
assert(JSON.stringify(await chunks(await call(server, "object"))) === '[{"a":1}]', "object return: one chunk");
log.length = 0;
assert(JSON.stringify(await chunks(await call(server, "array"))) === "[[1,2]]", "array return: one chunk");
assert(log.join("|") === "before|after:[1,2]", `array return: next() gets it (${log.join("|")})`);
let response = await call(server, "nothing");
assert(response.status === 200 && (await response.text()) === "", "undefined return: no chunks");
assert(JSON.stringify(await chunks(await call(server, "syncGen"))) === "[1,2]", "sync generator: streamed");

// ---------------------------------------------------------------- disconnect
let nextSettled = false;
let finallyRan = false;
let aborted = false;
const disconnect = new LixnetStreamServer()
    .use(
        lixnetMiddleware(async ({ next }) => {
            try {
                return await next();
            } finally {
                nextSettled = true;
            }
        })
    )
    .route("stuck", {
        handler: async function* ({ stream }) {
            stream.signal.addEventListener("abort", () => (aborted = true));
            yield 1;
            await new Promise(() => {}); // never yields again
        },
    })
    .route("endless", {
        handler: async function* () {
            try {
                for (let i = 0; ; i++) {
                    yield i;
                    await sleep(1);
                }
            } finally {
                finallyRan = true;
            }
        },
    });

for (const event of ["stuck", "endless"]) {
    nextSettled = false;
    const reader = (await call(disconnect, event)).body!.getReader();
    await reader.read();
    await reader.cancel();
    await sleep(20);
    assert(nextSettled, `${event}: next() settles after a disconnect`);
}
assert(aborted, "disconnect aborts stream.signal");
assert(finallyRan, "disconnect stops the generator");

// ---------------------------------------------------------------- late headers
const warnings: { error?: boolean; message: string }[] = [];
const lateHeader = lixnetMiddleware(async ({ response, next }) => {
    response.header("x-before", "1");
    const result = await next();
    response.header("x-after", "1");
    response.cookie("late", "1");
    response.code(201);
    return result;
});
const makeLate = (debugLog: boolean) =>
    new LixnetStreamServer({ debugLog, logger: (entry) => void warnings.push(entry) })
        .use(lateHeader)
        .route("gen", { handler: async function* () { yield 1; } })
        .route("none", { handler: () => undefined })
        .route("fails", { handler: async function* () { yield 1; throw new Error("boom"); } });

response = await call(makeLate(true), "gen");
await response.text();
assert(response.headers.get("x-before") === "1" && response.headers.get("x-after") === null, "late header is not sent");
assert(warnings.length === 1 && !warnings[0]!.error, `one warning per request (${JSON.stringify(warnings)})`);
assert(warnings[0]!.message.includes("response.header()") && warnings[0]!.message.includes('"gen"'), warnings[0]!.message);

warnings.length = 0;
response = await call(makeLate(true), "none");
await response.text();
assert(response.status === 201 && response.headers.get("x-after") === "1", "no chunks: after-next headers apply");
assert(warnings.length === 0, "no chunks: no warning");

warnings.length = 0;
await (await call(makeLate(true), "fails")).text();
assert(warnings.length === 1 && warnings[0]!.error, `error frame logs the error only (${JSON.stringify(warnings)})`);

warnings.length = 0;
await (await call(makeLate(false), "gen")).text();
assert(warnings.length === 0, "nothing logged without debugLog");

// ---------------------------------------------------------------- serializer end to end, INVALID_INPUT
const ser = new LixnetStreamServer({ serializer: lixnetJSON })
    .use(order)
    .route("dates", {
        schema: z.object({ n: z.number() }),
        handler: async function* ({ n }) {
            yield { at: new Date(n), big: 1n };
        },
    })
    .route("short", { use: [async () => ({ output: [new Date(1), new Date(2)] })], handler: async function* () { yield new Date(0); } })
    .route("throws", {
        handler: async function* () {
            yield new Date(3);
            throw new LixnetError("CONFLICT", "mid", { data: { at: new Date(4) } });
        },
    });
const client = new LixnetStreamClient<typeof ser>({
    rpcUrl: "http://local/rpc",
    serializer: lixnetJSON,
    fetch: (url, init) => ser.handle(new Request(url, init)),
}).caller;

const got: any[] = [];
await client.dates({ n: 5 }, { onStreamChunk: (chunk) => got.push(chunk) });
assert(got.length === 1 && got[0].at instanceof Date && got[0].at.getTime() === 5 && got[0].big === 1n, "serializer chunks");

const shortGot: any[] = [];
await (client.short as any)({}, { onStreamChunk: (chunk: any) => shortGot.push(chunk) });
assert(shortGot.length === 1 && shortGot[0][1] instanceof Date, "serialized short-circuit array: one chunk");

const error = await client.throws({}, { onStreamChunk: () => {} }).catch((e) => e);
assert(LixnetError.is(error) && error.code === "CONFLICT" && (error.data as any)?.at instanceof Date, "serialized error frame");

response = await ser.handle(
    new Request("http://local/rpc", {
        method: "POST",
        body: JSON.stringify({ event: "dates", input: { n: "nope" }, serializer: "lixnet-json" }),
    })
);
assert(response.status === 400 && response.headers.get("content-type")?.includes("application/json"), "INVALID_INPUT: JSON 400");
const invalid = await response.json();
assert(invalid.code === "INVALID_INPUT" && invalid.serializer === "lixnet-json", JSON.stringify(invalid));

console.log("stream-middleware: all checks passed");
