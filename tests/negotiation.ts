// Serializer negotiation: a server with a serializer echoes `serializer: "<name>"` in JSON bodies
// and on the first stream frame; clients refuse a response whose echo doesn't match theirs.
// Run with: bun tests/negotiation.ts

import { LixnetClient, LixnetError, LixnetServer, LixnetStreamClient, lixnetJSON } from "../src/exports";
import { LixnetResponse } from "../src/lib/util/response";
import getDefaultFormatter, { dataJSON, errorFrame, errorJSON, streamFrame } from "../src/lib/util/getDefaultFormatter";

function assert(condition: unknown, message: string): asserts condition {
    if (!condition) throw new Error(`FAILED: ${message}`);
}

const URL_ = "http://local/rpc";
const local = (server: { handle(request: Request): Promise<Response> }) => (url: string, init?: RequestInit) =>
    server.handle(new Request(url, init));
/** A fake server answering every request with `body` (an object, or raw text). */
const fake = (body: unknown, status = 200) => async () =>
    new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
/** A fake stream server answering with these NDJSON lines. */
const fakeStream = (lines: string[]) => async () => new Response(lines.join(""), { status: 200 });

const isBadResponse = (error: unknown, includes = "") =>
    LixnetError.is(error) && error.code === "BAD_RESPONSE" && error.message.includes(includes);

const ser = new LixnetServer({ serializer: lixnetJSON })
    .route("when", { handler: () => ({ at: new Date(0), n: 2n }) })
    .route("fail", {
        handler: () => {
            throw new LixnetError("CONFLICT", "Taken", { data: { at: new Date(0) } });
        },
    });
const plain = new LixnetServer().route("hi", { handler: () => ({ hi: 1 }) }).route("fail", {
    handler: () => {
        throw new LixnetError("CONFLICT", "Taken", { data: { a: 1 } });
    },
});

// --- server side: wire shape
const post = async (server: LixnetServer<any, any>, event: string, serializer?: string) => {
    const res = await server.handle(
        new Request(URL_, { method: "POST", body: JSON.stringify({ event, input: {}, serializer }) })
    );
    return res.text();
};
assert((await post(plain, "hi")) === '{"data":{"hi":1}}', "no serializer: success body unchanged");
assert((await post(plain, "fail")) === '{"error":"Taken","code":"CONFLICT","data":{"a":1}}', "no serializer: error body unchanged");
assert(
    (await post(ser, "when", "lixnet-json")) ===
        '{"data":{"at":{"$t":"Date","v":"1970-01-01T00:00:00.000Z"},"n":{"$t":"bigint","v":"2"}},"serializer":"lixnet-json"}',
    "serializer: success body echoes the name"
);
assert(
    JSON.parse(await post(ser, "fail", "lixnet-json")).serializer === "lixnet-json",
    "serializer: error body echoes the name"
);
assert(JSON.parse(await post(ser, "when")).serializer === "lixnet-json", "serializer mismatch 400 also echoes the name");

// Stream frames: only the first frame (data or error) carries the echo.
const fmt = getDefaultFormatter({});
const streamRes = new LixnetResponse({ formatter: fmt, serializer: lixnetJSON });
assert(streamFrame(streamRes, 1) === '{"stream":true,"data":1,"serializer":"lixnet-json"}\n', "first data frame echoes");
assert(streamFrame(streamRes, 2) === '{"stream":true,"data":2}\n', "later data frames don't");
streamRes.error("boom", { code: "CONFLICT" });
assert(errorFrame(streamRes) === '{"error":"boom","code":"CONFLICT"}\n', "error frame after data doesn't echo");

const errFirst = new LixnetResponse({ formatter: fmt, serializer: lixnetJSON });
errFirst.error("boom", { code: "CONFLICT" });
assert(errorFrame(errFirst) === '{"error":"boom","code":"CONFLICT","serializer":"lixnet-json"}\n', "first error frame echoes");

const failFirst = new LixnetResponse({ formatter: fmt, serializer: lixnetJSON });
let threw = false;
try {
    streamFrame(failFirst, { f: () => 1, self: undefined as unknown, get x(): never { throw new Error("nope"); } });
} catch {
    threw = true;
}
assert(threw && !failFirst.serializerEchoed, "an unencodable first chunk doesn't use up the echo");

const plainRes = new LixnetResponse({ formatter: fmt });
assert(streamFrame(plainRes, { a: 1 }) === '{"stream":true,"data":{"a":1}}\n', "no serializer: stream frame unchanged");
plainRes.data({ a: 1 });
assert(dataJSON(plainRes) === '{"data":{"a":1}}', "no serializer: dataJSON unchanged");
plainRes.error("x", { code: "CONFLICT" });
assert(errorJSON(plainRes) === '{"error":"x","code":"CONFLICT"}', "no serializer: errorJSON unchanged");

// --- HTTP client
const serClient = (fetch: any) => new LixnetClient<any>({ rpcUrl: URL_, fetch, serializer: lixnetJSON });
const plainClient = (fetch: any) => new LixnetClient<any>({ rpcUrl: URL_, fetch });

const ok: any = await serClient(local(ser)).call("when");
assert(ok.at instanceof Date && ok.n === 2n, "matching client/server: data decoded");

// An older server ignores the request's `serializer` field and answers plain JSON.
const old = await serClient(fake({ data: { at: { $t: "Date", v: "1970-01-01T00:00:00.000Z" } } }))
    .call("when")
    .catch((e: unknown) => e);
assert(isBadResponse(old, 'did not confirm the "lixnet-json" serializer'), "new client vs old server -> BAD_RESPONSE");

const echoed = await plainClient(fake({ data: 1, serializer: "lixnet-json" })).call("x").catch((e: unknown) => e);
assert(isBadResponse(echoed, 'uses the "lixnet-json" serializer'), "plain client vs echoing server -> BAD_RESPONSE");

const other = await serClient(fake({ data: 1, serializer: "other" })).call("x").catch((e: unknown) => e);
assert(isBadResponse(other, '"other" serializer, but the client uses "lixnet-json"'), "different echo -> BAD_RESPONSE");

const rawErr = await serClient(fake({ error: "Taken", code: "CONFLICT", data: { $t: "Date", v: "x" } }, 409))
    .call("x")
    .catch((e: unknown) => e);
assert(
    LixnetError.is(rawErr) && rawErr.code === "CONFLICT" && (rawErr.data as any)?.$t === "Date",
    "error without echo keeps the error, data raw"
);

const decodedErr = await serClient(local(ser)).call("fail").catch((e: unknown) => e);
assert(
    LixnetError.is(decodedErr) && decodedErr.code === "CONFLICT" && (decodedErr.data as any)?.at instanceof Date,
    "error with echo: data decoded"
);

const plainErr = await plainClient(local(ser)).call("fail").catch((e: unknown) => e);
assert(LixnetError.is(plainErr) && plainErr.code === "BAD_REQUEST", "plain client vs serializer server: the server's 400 arrives");

const badData = await serClient(fake({ data: { $t: "Date", v: {} }, serializer: "lixnet-json" }))
    .call("x")
    .catch((e: unknown) => e);
assert(isBadResponse(badData, "Could not deserialize") && (badData as Error).cause instanceof TypeError, "undecodable data -> BAD_RESPONSE with cause");

const badErrData = await serClient(fake({ error: "Taken", code: "CONFLICT", data: { $t: "Date", v: {} }, serializer: "lixnet-json" }, 409))
    .call("x")
    .catch((e: unknown) => e);
assert(isBadResponse(badErrData, '"CONFLICT" error (Taken)'), "undecodable error data -> BAD_RESPONSE naming the error");

assert(((await plainClient(local(plain)).call("hi")) as any).hi === 1, "plain client/server still works");

// --- stream client
const serStream = (fetch: any) => new LixnetStreamClient<any>({ rpcUrl: URL_, fetch, serializer: lixnetJSON });
const plainStream = (fetch: any) => new LixnetStreamClient<any>({ rpcUrl: URL_, fetch });
const collect = async (client: LixnetStreamClient<any>) => {
    const chunks: unknown[] = [];
    const error = await client.call("s", {}, { onStreamChunk: (c: unknown) => chunks.push(c) }).catch((e: unknown) => e);
    return { chunks, error };
};

const good = new LixnetResponse({ formatter: fmt, serializer: lixnetJSON });
const goodLines = [streamFrame(good, new Date(1)), streamFrame(good, 3n), streamFrame(good, new Set([1]))];
const matched = await collect(serStream(fakeStream(goodLines)));
assert(
    matched.error === undefined &&
        matched.chunks[0] instanceof Date &&
        matched.chunks[1] === 3n &&
        matched.chunks[2] instanceof Set,
    "matching stream: every chunk decoded (echo only on the first)"
);

const oldStream = await collect(serStream(fakeStream(['{"stream":true,"data":1}\n'])));
assert(isBadResponse(oldStream.error, "did not confirm") && oldStream.chunks.length === 0, "stream: new client vs old server -> BAD_RESPONSE");

const echoStream = await collect(plainStream(fakeStream(['{"stream":true,"data":1,"serializer":"lixnet-json"}\n'])));
assert(isBadResponse(echoStream.error, 'uses the "lixnet-json"'), "stream: plain client vs echoing server -> BAD_RESPONSE");

const badChunk = await collect(
    serStream(fakeStream(['{"stream":true,"data":1,"serializer":"lixnet-json"}\n', '{"stream":true,"data":{"$t":"bigint","v":"x"}}\n']))
);
assert(
    badChunk.chunks.length === 1 && isBadResponse(badChunk.error, "Could not deserialize") && (badChunk.error as Error).cause instanceof TypeError,
    "stream: undecodable chunk -> BAD_RESPONSE (not a TypeError)"
);

const midErr = await collect(
    serStream(
        fakeStream([
            '{"stream":true,"data":1,"serializer":"lixnet-json"}\n',
            '{"error":"Taken","code":"CONFLICT","data":{"$t":"bigint","v":"5"}}\n',
        ])
    )
);
assert(LixnetError.is(midErr.error) && midErr.error.code === "CONFLICT" && midErr.error.data === 5n, "stream: later error frame data decoded");

const oldErrFrame = await collect(serStream(fakeStream(['{"error":"Taken","code":"CONFLICT","data":{"$t":"bigint","v":"5"}}\n'])));
assert(
    LixnetError.is(oldErrFrame.error) && oldErrFrame.error.code === "CONFLICT" && (oldErrFrame.error.data as any)?.$t === "bigint",
    "stream: first error frame without echo keeps the error, data raw"
);

const oldHttpErr = await collect(serStream(fake({ error: "Taken", code: "CONFLICT", data: { $t: "bigint", v: "5" } }, 409)));
assert(
    LixnetError.is(oldHttpErr.error) && oldHttpErr.error.status === 409 && (oldHttpErr.error.data as any)?.$t === "bigint",
    "stream: non-200 error without echo keeps the error, data raw"
);
const echoHttpErr = await collect(
    serStream(fake({ error: "Taken", code: "CONFLICT", data: { $t: "bigint", v: "5" }, serializer: "lixnet-json" }, 409))
);
assert(LixnetError.is(echoHttpErr.error) && echoHttpErr.error.data === 5n, "stream: non-200 error with echo decoded");

const plainOk = await collect(plainStream(fakeStream(['{"stream":true,"data":1}\n', '{"stream":true,"data":2}\n'])));
assert(plainOk.error === undefined && plainOk.chunks.join() === "1,2", "plain stream client/server unchanged");

console.log("negotiation: all checks passed");
