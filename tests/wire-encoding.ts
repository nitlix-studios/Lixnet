// Wire encoding: one place applies the serializer to everything sent (data, error data, stream frames),
// encoding failures become responses (handle() never rejects), and the plain-JSON wire shape is unchanged.
// Types: bunx tsc --noEmit --strict --skipLibCheck --module esnext --moduleResolution bundler --target esnext --verbatimModuleSyntax tests/wire-encoding.ts
// Runtime: bun tests/wire-encoding.ts
import { LixnetClient, LixnetError, LixnetServer, lixnetJSON, type LixnetSerializer } from "../src/exports";
import { LixnetResponse } from "../src/lib/util/response";
import { errorFrame, streamFrame } from "../src/lib/util/getDefaultFormatter";

function assert(condition: unknown, message: string): asserts condition {
    if (!condition) throw new Error(`FAILED: ${message}`);
}

const date = new Date("2026-01-02T03:04:05.678Z");
const circular = (): any => {
    const c: any = { a: 1 };
    c.self = c;
    return c;
};

type Handler = (input: any) => unknown;
const routes = (server: LixnetServer<any, any>, handlers: Record<string, Handler>) => {
    for (const [event, handler] of Object.entries(handlers)) server.route(event, { handler });
    return server;
};

/** Posts a raw request and returns status + body text (handle() must resolve). */
const post = async (server: LixnetServer<any, any>, event: string, serializer?: string) => {
    const res = await server.handle(
        new Request("http://local/rpc", { method: "POST", body: JSON.stringify({ event, input: {}, serializer }) })
    );
    assert(res instanceof Response, `${event}: handle() resolves to a Response`);
    return { status: res.status, type: res.headers.get("content-type"), text: await res.text() };
};

const handlers: Record<string, Handler> = {
    direct: ({ response }) => {
        response.data({ when: date, n: 5n });
    },
    directSpoof: ({ response }) => {
        response.data({ $t: "URL", v: "not a url" });
    },
    directErr: ({ response }) => {
        response.code(409);
        response.error("bad", { code: "CONFLICT", data: { when: date } });
    },
    directThenNull: ({ response }) => {
        response.data({ kept: true });
        return null;
    },
    directThenUndefined: ({ response }) => {
        response.data({ kept: true });
    },
    undef: () => undefined,
    nul: () => null,
    zero: () => 0,
    circularOut: () => circular(),
    circularErr: () => {
        throw new LixnetError("CONFLICT", "Circular", { data: circular() });
    },
    bigOut: () => ({ n: 1n }),
    bigErr: () => {
        throw new LixnetError("CONFLICT", "Big", { data: { n: 1n } });
    },
    badHeader: ({ response }) => {
        response.header("X-Bad", "a\nb");
        return 1;
    },
};

// --- with a serializer
const logs: string[] = [];
const ser = routes(
    new LixnetServer({ serializer: lixnetJSON, debugLog: true, logger: ({ message }) => void logs.push(message) }),
    handlers
);
const client = new LixnetClient<any>({
    rpcUrl: "http://local/rpc",
    serializer: lixnetJSON,
    fetch: (url: string, init: RequestInit) => ser.handle(new Request(url, init)),
});
const call = (event: string) => (client as any).call(event, {});

// A1: response.data() is encoded
const direct = await call("direct");
assert(direct.when instanceof Date && direct.when.getTime() === date.getTime() && direct.n === 5n, "A1: response.data() is serialized");

// A2: a {$t} object staged with response.data() is escaped, not decoded as a tag
const spoof = await call("directSpoof");
assert(!(spoof instanceof URL) && spoof.$t === "URL" && spoof.v === "not a url", "A2: response.data() $t objects round-trip as data");

// A3: response.error(…, { data }) is encoded
const directErr = await call("directErr").catch((e: unknown) => e);
assert(LixnetError.is(directErr) && directErr.code === "CONFLICT", "A3: staged error arrives");
assert((directErr.data as any)?.when instanceof Date, "A3: response.error data is serialized");

// undefined / null round-trip
assert((await call("undef")) === undefined, "serializer: undefined return arrives as undefined");
assert((await post(ser, "undef", "lixnet-json")).text === '{"data":{"$t":"undefined"},"serializer":"lixnet-json"}', "serializer: undefined is encoded on the wire");
assert((await call("nul")) === null, "serializer: null return arrives as null");
assert((await call("zero")) === 0, "serializer: 0 arrives as 0");
assert((await call("directThenNull")).kept === true, "serializer: null return keeps response.data()");
assert((await call("directThenUndefined")).kept === true, "serializer: undefined return keeps response.data()");

// C: circular error data -> the error is kept, its data dropped
const circErr = await post(ser, "circularErr", "lixnet-json");
assert(circErr.status === 409 && circErr.text === '{"error":"Circular","code":"CONFLICT","serializer":"lixnet-json"}', `C: circular error data dropped (${circErr.text})`);

// circular output -> 500 INTERNAL, logged, no detail without exposeErrors
logs.length = 0;
const circOut = await post(ser, "circularOut", "lixnet-json");
assert(circOut.status === 500, "circular output is a 500");
assert(circOut.text === '{"error":"Could not serialize the response","code":"INTERNAL","serializer":"lixnet-json"}', `circular output body (${circOut.text})`);
assert(logs.some((m) => m.includes("Could not serialize the response")), "serialization failure is logged with debugLog");

const exposed = routes(new LixnetServer({ serializer: lixnetJSON, exposeErrors: true }), handlers);
const exposedOut = JSON.parse((await post(exposed, "circularOut", "lixnet-json")).text);
assert(exposedOut.code === "INTERNAL" && typeof exposedOut.detail === "string" && exposedOut.detail.length > 0, "exposeErrors adds detail");

// a serializer that throws on error data -> data dropped, error kept
const picky: LixnetSerializer = {
    name: "picky",
    serialize: (v) => {
        if (v && typeof v === "object" && "boom" in v) throw new TypeError("no");
        return v;
    },
    deserialize: (v) => v,
};
const pickyServer = new LixnetServer({ serializer: picky }).route("e", {
    handler: () => {
        throw new LixnetError("NOT_FOUND", "gone", { data: { boom: 1 } });
    },
});
const pickyRes = await post(pickyServer, "e", "picky");
assert(pickyRes.status === 404 && pickyRes.text === '{"error":"gone","code":"NOT_FOUND","serializer":"picky"}', "serializer throwing on error data drops data");

// --- without a serializer
const plain = routes(new LixnetServer(), handlers);

const bigOut = await post(plain, "bigOut");
assert(bigOut.status === 500 && bigOut.text === '{"error":"Could not serialize the response","code":"INTERNAL"}', `plain BigInt output (${bigOut.text})`);
const bigErr = await post(plain, "bigErr");
assert(bigErr.status === 409 && bigErr.text === '{"error":"Big","code":"CONFLICT"}', `plain BigInt error data dropped (${bigErr.text})`);
const plainCirc = await post(plain, "circularErr");
assert(plainCirc.status === 409 && plainCirc.text === '{"error":"Circular","code":"CONFLICT"}', "plain circular error data dropped");

// a header that can't be set fails both bodies: still a Response
const badHeader = await post(plain, "badHeader");
assert(badHeader.status === 500 && JSON.parse(badHeader.text).code === "INTERNAL", "unformattable response is a bare 500");

// byte-identical to the pre-change wire for normal cases
const plainShape = new LixnetServer()
    .route("obj", { handler: () => ({ a: 1, b: "x", c: [1, null], d: { e: true } }) })
    .route("undef", { handler: () => undefined })
    .route("nul", { handler: () => null })
    .route("zero", { handler: () => 0 })
    .route("date", { handler: () => ({ d: new Date(0) }) })
    .route("direct", { handler: ({ response }) => void response.data({ x: 1 }) })
    .route("directNull", { handler: ({ response }) => (response.data({ x: 1 }), null) })
    .route("code", { handler: ({ response }) => (response.code(201), 1) })
    .route("err", { handler: () => { throw new LixnetError("CONFLICT", "nope", { data: { k: [1] } }); } })
    .route("errNoData", { handler: () => { throw new LixnetError("NOT_FOUND", "gone"); } })
    .route("throw", { handler: () => { throw new Error("secret"); } })
    .route("stageErr", { handler: ({ response }) => { response.code(418); response.error("tea", { code: "TEA", data: { y: 2 } }); } })
    .route("stageErrLegacy", { handler: ({ response }) => void response.error("legacy", "det") });

const baseline: [string, number, string][] = [
    ["obj", 200, '{"data":{"a":1,"b":"x","c":[1,null],"d":{"e":true}}}'],
    ["undef", 200, '{"data":null}'],
    ["nul", 200, '{"data":null}'],
    ["zero", 200, '{"data":0}'],
    ["date", 200, '{"data":{"d":"1970-01-01T00:00:00.000Z"}}'],
    ["direct", 200, '{"data":{"x":1}}'],
    ["directNull", 200, '{"data":{"x":1}}'],
    ["code", 201, '{"data":1}'],
    ["err", 409, '{"error":"nope","code":"CONFLICT","data":{"k":[1]}}'],
    ["errNoData", 404, '{"error":"gone","code":"NOT_FOUND"}'],
    ["throw", 500, '{"error":"Handler error","code":"INTERNAL"}'],
    ["stageErr", 418, '{"error":"tea","code":"TEA","data":{"y":2}}'],
    ["stageErrLegacy", 500, '{"error":"legacy","code":"INTERNAL","detail":"det"}'],
    ["missing", 404, '{"error":"Event not found","code":"NOT_FOUND"}'],
];
for (const [event, status, text] of baseline) {
    const res = await post(plainShape, event);
    assert(res.status === status && res.text === text && res.type === "application/json", `plain wire shape for "${event}": ${res.status} ${res.text}`);
}

// --- stream frame helpers (for the stream server)
const fmt = () => new Response();
const plainResponse = new LixnetResponse({ formatter: fmt });
const serResponse = new LixnetResponse({ formatter: fmt, serializer: lixnetJSON });
assert(streamFrame(plainResponse, { a: 1 }) === '{"stream":true,"data":{"a":1}}\n', "plain stream frame");
assert(streamFrame(plainResponse, undefined) === '{"stream":true}\n', "plain undefined chunk keeps today's frame");
assert(streamFrame(serResponse, 2n) === '{"stream":true,"data":{"$t":"bigint","v":"2"},"serializer":"lixnet-json"}\n', "serialized stream frame");
const frameError = (() => {
    try {
        streamFrame(plainResponse, 1n);
    } catch (e) {
        return e;
    }
})();
assert(LixnetError.is(frameError) && frameError.code === "INTERNAL" && frameError.message === "Could not serialize the response", "unencodable chunk throws INTERNAL");
serResponse.error("late", { code: "CONFLICT", data: circular() });
assert(errorFrame(serResponse) === '{"error":"late","code":"CONFLICT"}\n', "error frame drops unencodable data");
serResponse.error("late", { code: "CONFLICT", data: { when: date } });
assert(errorFrame(serResponse) === `{"error":"late","code":"CONFLICT","data":{"when":{"$t":"Date","v":"${date.toISOString()}"}}}\n`, "error frame encodes data");

console.log("wire-encoding: all checks passed");
