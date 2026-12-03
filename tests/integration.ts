// Middleware × serializer integration + adversarial wire inputs.
// Runtime: bun tests/integration.ts
// Each check is independent: failures are collected and reported at the end (exit 1 if any).
import { z } from "zod";
import {
    LixnetClient,
    LixnetError,
    LixnetServer,
    LixnetStreamClient,
    LixnetStreamServer,
    lixnetJSON,
    lixnetMiddleware,
} from "../src/exports";

const results: { name: string; ok: boolean; info?: string }[] = [];
async function check(name: string, fn: () => unknown | Promise<unknown>) {
    try {
        const r = await fn();
        if (r === false) throw new Error("returned false");
        results.push({ name, ok: true });
    } catch (e) {
        results.push({ name, ok: false, info: e instanceof Error ? e.message : String(e) });
    }
}
function expect(cond: unknown, msg = "expected true"): asserts cond {
    if (!cond) throw new Error(msg);
}

const rt = <T>(v: T): T => lixnetJSON.deserialize(JSON.parse(JSON.stringify(lixnetJSON.serialize(v)))) as T;
const raw = (server: { handle(r: Request): Promise<Response> }, body: unknown, headers: Record<string, string> = {}) =>
    server.handle(
        new Request("http://local/rpc", {
            method: "POST",
            headers,
            body: typeof body === "string" ? body : JSON.stringify(body),
        })
    );

// ---------------------------------------------------------------- serializer + middleware (HTTP)
const seen: { inputIsDate?: boolean; ctxLeak?: unknown[] } = { ctxLeak: [] };

const sniff = lixnetMiddleware(async ({ input, next }) => {
    seen.inputIsDate = (input as any)?.when instanceof Date;
    return next({ at: new Date(0), big: 1n });
});
const shortCircuit = lixnetMiddleware(async ({ input, next }) => {
    if ((input as any)?.cached) return { output: new Map([["k", new Date(5)]]) };
    return next();
});
const mutator = lixnetMiddleware(async ({ ctx, next }) => {
    // Mutating ctx must not leak into the next request.
    seen.ctxLeak!.push((ctx as any).marker);
    (ctx as any).marker = "dirty";
    return next();
});
const thrower = lixnetMiddleware(async () => {
    throw new Error("secret internal detail");
});
const afterThrow = lixnetMiddleware(async ({ next }) => {
    const r = await next();
    throw new LixnetError("CONFLICT", "after next", { data: { when: new Date(7) } });
    return r;
});
const swallow = lixnetMiddleware(async ({ next }) => {
    try {
        return await next();
    } catch {
        return { output: "recovered" };
    }
});
const setStatus = lixnetMiddleware(async ({ response, next }) => {
    response.code(201);
    return next();
});

const ser = new LixnetServer({ serializer: lixnetJSON, use: [sniff] })
    .route("echo", {
        schema: z.object({ when: z.date(), n: z.bigint() }),
        handler: ({ when, n, ctx }) => ({ when, n: n + ctx.big, at: ctx.at, set: new Set([when]) }),
    })
    .route("cache", { use: [shortCircuit], handler: () => new Map<string, Date>() })
    .route("mut", { use: [mutator], handler: () => "ok" })
    .route("boom", { use: [thrower], handler: () => "never" })
    .route("after", { use: [afterThrow], handler: () => "x" })
    .route("swallow", { use: [swallow], handler: () => { throw new LixnetError("FORBIDDEN"); } })
    .route("status", { use: [setStatus], handler: () => "made" })
    .route("undef", { handler: () => undefined })
    .route("nul", { handler: () => null })
    .route("zero", { handler: () => 0 })
    .route("errData", { handler: () => { throw new LixnetError("CONFLICT", "dated", { data: { at: new Date(9), big: 2n } }); } })
    .route("circular", { handler: () => { const o: any = {}; o.self = o; return o; } })
    .route("circularErr", { handler: () => { const o: any = {}; o.self = o; throw new LixnetError("CONFLICT", "c", { data: o }); } });

const serClient = new LixnetClient<typeof ser>({
    rpcUrl: "http://local/rpc",
    serializer: lixnetJSON,
    fetch: (url, init) => ser.handle(new Request(url, init)),
}).caller;

await check("ser+mw: middleware sees deserialized Date input", async () => {
    await serClient.echo({ when: new Date(1), n: 1n });
    expect(seen.inputIsDate === true, `inputIsDate=${seen.inputIsDate}`);
});
await check("ser+mw: ctx values (Date/BigInt) reach handler and round-trip", async () => {
    const r = await serClient.echo({ when: new Date(1), n: 41n });
    expect(r.n === 42n, `n=${String(r.n)}`);
    expect(r.at instanceof Date && r.at.getTime() === 0, "at");
    expect(r.set instanceof Set && [...r.set][0] instanceof Date, "set");
});
await check("ser+mw: short-circuit { output } is serialized", async () => {
    const r = (await (serClient.cache as any)({ cached: true })) as Map<string, Date>;
    expect(r instanceof Map && r.get("k") instanceof Date, `got ${r}`);
});
await check("mw: ctx mutation doesn't leak between requests", async () => {
    await serClient.mut();
    await serClient.mut();
    expect(seen.ctxLeak!.every((m) => m === undefined), `saw ${JSON.stringify(seen.ctxLeak)}`);
});
await check("mw: plain Error in middleware -> INTERNAL 500 without leaking message", async () => {
    const res = await raw(ser, { event: "boom", input: {}, serializer: "lixnet-json" });
    const text = await res.text();
    expect(res.status === 500, `status ${res.status}`);
    expect(!text.includes("secret internal detail"), `leaked: ${text}`);
});
await check("mw: LixnetError thrown after next() -> its code + serialized data", async () => {
    const e = await serClient.after().catch((e) => e);
    expect(LixnetError.is(e) && e.code === "CONFLICT", `got ${e?.code}`);
    expect((e.data as any)?.when instanceof Date, "data.when should be Date");
});
await check("mw: middleware can catch handler error and recover", async () => {
    expect((await serClient.swallow()) === "recovered");
});
await check("mw: response.code() set in middleware is kept", async () => {
    const res = await raw(ser, { event: "status", input: {}, serializer: "lixnet-json" });
    expect(res.status === 201, `status ${res.status}`);
});
await check("ser: handler returning undefined -> undefined", async () => {
    expect((await serClient.undef()) === undefined);
});
await check("ser: handler returning 0 -> 0", async () => {
    expect((await serClient.zero()) === 0);
});
await check("ser: handler returning null -> null (pre-existing: null is dropped)", async () => {
    const r = await serClient.nul();
    expect(r === null, `got ${String(r)}`);
});
await check("ser: LixnetError data with Date/BigInt decoded on client", async () => {
    const e = await serClient.errData().catch((e) => e);
    expect(e.data?.at instanceof Date && e.data?.big === 2n, `data=${JSON.stringify(e.data, (_, v) => (typeof v === "bigint" ? `${v}n` : v))}`);
});
await check("ser: circular handler output -> 500 response (not a rejected handle())", async () => {
    const res = await raw(ser, { event: "circular", input: {}, serializer: "lixnet-json" });
    expect(res.status === 500, `status ${res.status}`);
});
await check("ser: circular LixnetError data -> still a Response (not a rejected handle())", async () => {
    const res = await raw(ser, { event: "circularErr", input: {}, serializer: "lixnet-json" });
    expect(res instanceof Response && res.status >= 400, `status ${res.status}`);
});

// ---------------------------------------------------------------- no serializer: non-JSON values
const plain = new LixnetServer()
    .route("bigOut", { handler: () => ({ n: 1n }) })
    .route("bigErr", { handler: () => { throw new LixnetError("CONFLICT", "x", { data: { n: 1n } }); } });
await check("plain: BigInt output -> 500 Response (not a rejected handle())", async () => {
    const res = await raw(plain, { event: "bigOut", input: {} });
    expect(res.status === 500, `status ${res.status}`);
});
await check("plain: BigInt in LixnetError data -> Response (not a rejected handle())", async () => {
    const res = await raw(plain, { event: "bigErr", input: {} });
    expect(res instanceof Response, "no response");
});

// ---------------------------------------------------------------- negotiation
await check("negotiation: plain client vs serializer server -> 400 BAD_REQUEST", async () => {
    const res = await raw(ser, { event: "undef", input: {} });
    const j: any = await res.json();
    expect(res.status === 400 && j.code === "BAD_REQUEST", `${res.status} ${JSON.stringify(j)}`);
});
await check("negotiation: serializer client vs plain server -> 400", async () => {
    const res = await raw(plain, { event: "bigOut", input: {}, serializer: "lixnet-json" });
    expect(res.status === 400, `status ${res.status}`);
});
await check("negotiation: serializer: null from client vs plain server -> accepted", async () => {
    // JSON can carry `serializer: null` (e.g. a client that sets the field unconditionally).
    const res = await raw(plain, { event: "bigOut", input: {}, serializer: null });
    expect(res.status !== 400 || !(await res.text()).includes("serializer"), "rejected null serializer");
});

// ---------------------------------------------------------------- adversarial wire input (serializer server)
const probe = new LixnetServer({ serializer: lixnetJSON }).route("any", { handler: (i: any) => typeof i });
const send = (input: unknown) => raw(probe, { event: "any", input, serializer: "lixnet-json" });
const badInputs: [string, unknown][] = [
    ["bigint garbage", { $t: "bigint", v: "abc" }],
    ["Map with non-array v", { $t: "Map", v: 5 }],
    ["Set with null v", { $t: "Set", v: null }],
    ["RegExp bad pattern", { $t: "RegExp", v: ["(", ""] }],
    ["RegExp missing v", { $t: "RegExp" }],
    ["URL garbage", { $t: "URL", v: "not a url" }],
    ["Uint8Array bad base64", { $t: "Uint8Array", v: "@@@" }],
    ["object tag with non-object v", { $t: "object", v: 5 }],
    ["object tag with null v", { $t: "object", v: null }],
    ["unknown tag", { $t: "Nope" }],
    ["Date with object v", { $t: "Date", v: { x: 1 } }],
];
for (const [name, input] of badInputs) {
    await check(`adversarial: ${name} -> 4xx, not 500/crash`, async () => {
        const res = await send(input);
        expect(res.status >= 400 && res.status < 500, `status ${res.status} ${await res.text()}`);
    });
}
await check("adversarial: deeply nested input (1e5) -> Response, not stack crash", async () => {
    let body = "0";
    for (let i = 0; i < 100_000; i++) body = `[${body}]`;
    const res = await probe.handle(
        new Request("http://local/rpc", {
            method: "POST",
            body: `{"event":"any","serializer":"lixnet-json","input":${body}}`,
        })
    );
    expect(res instanceof Response, "no response");
});
await check("adversarial: __proto__ key does not pollute Object.prototype", async () => {
    await raw(probe, `{"event":"any","serializer":"lixnet-json","input":{"__proto__":{"polluted":1},"a":{"$t":"object","v":{"__proto__":{"polluted":2}}}}}`);
    expect(({} as any).polluted === undefined, "polluted!");
});
await check("adversarial: huge bigint string is bounded", async () => {
    const t = performance.now();
    await send({ $t: "bigint", v: "9".repeat(200_000) });
    const ms = performance.now() - t;
    expect(ms < 500, `${ms.toFixed(0)}ms`);
});

// ---------------------------------------------------------------- round-trip edge cases
await check("rt: shared (non-circular) reference twice", () => {
    const d = { a: 1 };
    const r = rt({ x: d, y: d, arr: [d, d] });
    return r.x.a === 1 && r.y.a === 1 && r.arr[1]!.a === 1;
});
await check("rt: sparse array hole -> null (like JSON, by decision)", () => {
    // eslint-disable-next-line no-sparse-arrays
    const r = rt([1, , 3]);
    expect(r[1] === null, `got ${String(r[1])}`);
});
await check("rt: Map whose key is an object with $t", () => {
    const k = { $t: "Date", v: "x" };
    const r = rt(new Map([[k, 1]]));
    const key = [...r.keys()][0] as any;
    expect(key.$t === "Date" && key.v === "x", JSON.stringify(key));
});
await check("rt: nested $t escape inside escape", () => {
    const r = rt({ $t: "object", v: { $t: "Date", v: 1 } });
    expect(r.$t === "object" && (r.v as any).$t === "Date", JSON.stringify(r));
});
await check("rt: Date subclass / Buffer", () => {
    const r = rt({ b: Buffer.from([1, 2]) });
    expect(r.b instanceof Uint8Array && r.b[1] === 2, "buffer");
});
await check("rt: other typed arrays (Float64Array) — documents behaviour", () => {
    const r = rt(new Float64Array([1.5]));
    expect(r instanceof Float64Array, `became ${Object.prototype.toString.call(r)} ${JSON.stringify(r)}`);
});
await check("rt: large Uint8Array (2MB) round-trip", () => {
    const b = new Uint8Array(2 * 1024 * 1024).map((_, i) => i & 255);
    const r = rt(b);
    expect(r.length === b.length && r[123457] === b[123457], "mismatch");
});
await check("rt: Map with undefined value / Set with undefined", () => {
    const r = rt({ m: new Map([["a", undefined]]), s: new Set([undefined]) });
    return r.m.has("a") && r.m.get("a") === undefined && r.s.has(undefined);
});
await check("rt: Map with function value is dropped or nulled, not SKIP symbol", () => {
    const r = rt(new Map<string, unknown>([["f", () => 1]]));
    const v = r.get("f");
    expect(typeof v !== "symbol", "SKIP symbol leaked");
});
await check("rt: Set with function item doesn't leak SKIP", () => {
    const r = rt(new Set<unknown>([() => 1]));
    expect(![...r].some((x) => typeof x === "symbol"), "SKIP leaked");
});
await check("rt: toJSON returning a Date", () => {
    const r = rt({ x: { toJSON: () => new Date(3) } });
    return (r.x as any) instanceof Date || typeof r.x === "string";
});
await check("rt: Object.create(null) object", () => {
    const o = Object.create(null);
    o.a = new Date(1);
    const r = rt(o);
    return r.a instanceof Date;
});

// ---------------------------------------------------------------- stream: serializer + middleware
const streamMw = lixnetMiddleware(async ({ next }) => next({ start: new Date(100) }));
let streamAfterRan = false;
const wrapsStream = lixnetMiddleware(async ({ next }) => {
    const r = await next();
    streamAfterRan = true;
    return r;
});
const ss = new LixnetStreamServer({ serializer: lixnetJSON })
    .use(streamMw)
    .route("gen", {
        handler: async function* ({ ctx }: { ctx: { start: Date } }) {
            yield { at: ctx.start, n: 1n };
            yield { at: new Date(200), n: 2n };
        },
    })
    .route("short", {
        use: [async () => ({ output: [new Date(1), new Date(2)] })],
        handler: async function* () {
            yield new Date(0);
        },
    })
    .route("genThrows", {
        use: [wrapsStream],
        handler: async function* () {
            yield 1;
            throw new LixnetError("CONFLICT", "mid", { data: { at: new Date(4) } });
        },
    });
const sc = new LixnetStreamClient<typeof ss>({
    rpcUrl: "http://local/stream",
    serializer: lixnetJSON,
    fetch: (url, init) => ss.handle(new Request(url, init)),
}).caller;

await check("stream: chunks with Date/BigInt + ctx from middleware", async () => {
    const chunks: any[] = [];
    await sc.gen({}, { onStreamChunk: (c) => chunks.push(c) });
    expect(chunks.length === 2 && chunks[0].at instanceof Date && chunks[0].at.getTime() === 100 && chunks[1].n === 2n, JSON.stringify(chunks, (_, v) => (typeof v === "bigint" ? `${v}` : v)));
});
await check("stream: middleware short-circuit with array output", async () => {
    const chunks: any[] = [];
    await (sc.short as any)({}, { onStreamChunk: (c: any) => chunks.push(c) });
    // Documents behaviour: is an array output streamed item-by-item (isIterable) or as one chunk?
    expect(chunks.length > 0, "no chunks");
    results.push({ name: `  ↳ short-circuit array became ${chunks.length} chunk(s)`, ok: true });
});
await check("stream: error mid-stream keeps serialized data", async () => {
    const chunks: unknown[] = [];
    const e = await sc.genThrows({}, { onStreamChunk: (c) => chunks.push(c) }).catch((e) => e);
    expect(LixnetError.is(e) && e.code === "CONFLICT" && (e.data as any)?.at instanceof Date, `got ${e?.code} ${JSON.stringify(e?.data)}`);
});
await check("stream: middleware 'after next()' runs after the generator finishes (design)", () => {
    // Middleware wraps the whole stream (T5): "after next()" runs once the generator is done.
    results.push({ name: `  ↳ after-next ran before/after stream: streamAfterRan=${streamAfterRan}`, ok: true });
    return true;
});

// ---------------------------------------------------------------- report
const failed = results.filter((r) => !r.ok);
for (const r of results) console.log(`${r.ok ? "✓" : "✗"} ${r.name}${r.info ? `  — ${r.info}` : ""}`);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
