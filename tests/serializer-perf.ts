// lixnetJSON's fast paths (T8) behave exactly like the straightforward encoder/decoder:
// - serialize (scan first, copy-on-write) writes the same bytes as a reference that copies everything;
// - Lixnet's internal in-place decode gives the same values as the public, copying `deserialize`;
// - the raw-text skip never skips a text that has a tag; public `deserialize` never mutates its input;
// - a custom serializer always gets `deserialize` called.
// Types: bunx tsc --noEmit --strict --skipLibCheck --module esnext --moduleResolution bundler --target esnext --verbatimModuleSyntax tests/serializer-perf.ts
// Runtime: bun tests/serializer-perf.ts
import {
    LixnetClient,
    LixnetError,
    LixnetServer,
    LixnetStreamClient,
    LixnetStreamServer,
    lixnetJSON,
    type LixnetSerializer,
} from "../src/exports";

function assert(condition: unknown, message: string): asserts condition {
    if (!condition) throw new Error(`FAILED: ${message}`);
}

// --- Reference encoder: the pre-optimisation algorithm (always copies, parents set for cycles).
const VIEW_NAMES = new Set([
    "Int8Array", "Uint8Array", "Uint8ClampedArray", "Int16Array", "Uint16Array", "Int32Array", "Uint32Array",
    "Float32Array", "Float64Array", "BigInt64Array", "BigUint64Array", "DataView", "Float16Array",
]);
const SKIP = Symbol("skip");
const b64 = (bytes: Uint8Array) => btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join(""));
function refEncode(value: unknown, parents: Set<object>, key: string, json: boolean): unknown {
    switch (typeof value) {
        case "string":
        case "boolean":
            return value;
        case "number":
            if (Number.isFinite(value) && !Object.is(value, -0)) return value;
            return { $t: "number", v: Object.is(value, -0) ? "-0" : String(value) };
        case "bigint":
            return { $t: "bigint", v: value.toString() };
        case "undefined":
            return { $t: "undefined" };
        case "function":
        case "symbol":
            return SKIP;
    }
    if (value === null) return null;
    const o = value as any;
    if (parents.has(o)) throw new TypeError("lixnetJSON: cannot serialize a circular structure");
    if (o instanceof Date) return { $t: "Date", v: Number.isNaN(o.getTime()) ? null : o.toISOString() };
    if (o instanceof RegExp) return { $t: "RegExp", v: [o.source, o.flags] };
    if (o instanceof URL) return { $t: "URL", v: o.href };
    if (o instanceof Error) return { $t: "Error", v: [String(o.name), String(o.message)] };
    if (o instanceof ArrayBuffer) return { $t: "ArrayBuffer", v: b64(new Uint8Array(o)) };
    if (ArrayBuffer.isView(o) && VIEW_NAMES.has((o as any)[Symbol.toStringTag])) {
        return { $t: (o as any)[Symbol.toStringTag], v: b64(new Uint8Array(o.buffer, o.byteOffset, o.byteLength)) };
    }
    if (json && typeof o.toJSON === "function") return refEncode(o.toJSON(key), parents, key, false);
    parents.add(o);
    try {
        const member = (v: unknown, k: string) => {
            const e = refEncode(v, parents, k, true);
            return e === SKIP ? null : e;
        };
        if (Array.isArray(o)) {
            const out = new Array(o.length);
            for (let i = 0; i < o.length; i++) out[i] = i in o ? member(o[i], String(i)) : null;
            return out;
        }
        if (o instanceof Map) return { $t: "Map", v: Array.from(o, ([k, v]) => [member(k, ""), member(v, "")]) };
        if (o instanceof Set) return { $t: "Set", v: Array.from(o, (v) => member(v, "")) };
        const out: Record<string, unknown> = {};
        for (const k of Object.keys(o)) {
            const e = refEncode(o[k], parents, k, true);
            if (e !== SKIP) Object.defineProperty(out, k, { value: e, enumerable: true, writable: true, configurable: true });
        }
        return Object.hasOwn(o, "$t") ? { $t: "object", v: out } : out;
    } finally {
        parents.delete(o);
    }
}
const refSerialize = (value: unknown) => {
    const e = refEncode(value, new Set(), "", true);
    return e === SKIP ? { $t: "undefined" } : e;
};

// --- Lixnet's internal decode path (what the server and clients use on fresh JSON.parse output).
const received = (lixnetJSON.deserialize as any)["~received"] as (text: string) => LixnetSerializer;
assert(typeof received === "function", "lixnetJSON.deserialize carries the internal ~received hint");
const fastDecode = (text: string) => received(text).deserialize(JSON.parse(text));
const publicDecode = (text: string) => lixnetJSON.deserialize(JSON.parse(text));

// --- Deep structural equality, including types, prototypes, -0/NaN, holes and own `__proto__` keys.
const tagOf = (v: unknown) => Object.prototype.toString.call(v);
function same(a: any, b: any, path = "$"): string | null {
    if (typeof a !== "object" || a === null || typeof b !== "object" || b === null) {
        return Object.is(a, b) ? null : `${path}: ${String(a)} !== ${String(b)}`;
    }
    if (tagOf(a) !== tagOf(b)) return `${path}: ${tagOf(a)} vs ${tagOf(b)}`;
    if (Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return `${path}: prototypes differ`;
    if (a instanceof Date) return Object.is(a.getTime(), b.getTime()) ? null : `${path}: dates differ`;
    if (a instanceof RegExp) return a.source === b.source && a.flags === b.flags ? null : `${path}: regexps differ`;
    if (a instanceof URL) return a.href === b.href ? null : `${path}: URLs differ`;
    if (a instanceof Error) return a.name === b.name && a.message === b.message ? null : `${path}: errors differ`;
    if (a instanceof ArrayBuffer) return b64(new Uint8Array(a)) === b64(new Uint8Array(b)) ? null : `${path}: buffers differ`;
    if (ArrayBuffer.isView(a)) {
        const bytes = (v: ArrayBufferView) => b64(new Uint8Array(v.buffer, v.byteOffset, v.byteLength));
        return bytes(a) === bytes(b as ArrayBufferView) ? null : `${path}: views differ`;
    }
    if (a instanceof Map || a instanceof Set) {
        const ea = [...a.entries()], eb = [...(b as Map<unknown, unknown>).entries()];
        if (ea.length !== eb.length) return `${path}: sizes differ`;
        for (let i = 0; i < ea.length; i++) {
            const d = same(ea[i]![0], eb[i]![0], `${path}<${i}k>`) ?? same(ea[i]![1], eb[i]![1], `${path}<${i}>`);
            if (d) return d;
        }
        return null;
    }
    const ka = Reflect.ownKeys(a), kb = Reflect.ownKeys(b);
    if (ka.join() !== kb.join()) return `${path}: keys ${ka.join()} vs ${kb.join()}`;
    for (const k of ka) {
        const da = Object.getOwnPropertyDescriptor(a, k)!, db = Object.getOwnPropertyDescriptor(b, k)!;
        if (k === "length" && Array.isArray(a)) {
            if (a.length !== b.length) return `${path}: lengths differ`;
            continue;
        }
        if (da.enumerable !== db.enumerable) return `${path}.${String(k)}: enumerability differs`;
        const d = same(da.value, db.value, `${path}.${String(k)}`);
        if (d) return d;
    }
    return null;
}

// --- Random values covering every supported type and the tricky cases.
let seed = 0x5eed1234;
const rand = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const pick = <T>(items: T[]): T => items[Math.floor(rand() * items.length)]!;
const keys = ["a", "b", "id", "$t", "v", "__proto__", "toJSON", "0", "10", "constructor", "x y", "é"];
class Point {
    constructor(public x = 1, public y = 2) {}
}

function leaf(): unknown {
    return pick<() => unknown>([
        () => "str",
        () => "$t",
        () => 'quote " $t',
        () => "",
        () => true,
        () => false,
        () => null,
        () => Math.floor(rand() * 1000),
        () => rand() * 1e6,
        () => -0,
        () => NaN,
        () => Infinity,
        () => -Infinity,
        () => 0,
        () => undefined,
        () => BigInt(Math.floor(rand() * 1e9)) * -3n,
        () => () => 1,
        () => Symbol("s"),
        () => new Date(Math.floor(rand() * 2e12)),
        () => new Date(NaN),
        () => /a+[b]/gi,
        () => new URL("https://example.com/p?q=1#h"),
        () => new RangeError("boom"),
        () => new Uint8Array([1, 2, 255]),
        () => new Float64Array([1.5, -0, NaN]),
        () => new BigInt64Array([-5n, 7n]),
        () => new Int16Array(new Int16Array([1, 2, 3, 4]).buffer, 2, 2),
        () => new DataView(new Uint8Array([9, 8, 7, 6]).buffer, 1, 2),
        () => new Uint8Array([4, 5]).buffer,
        () => new Number(5),
        () => new String("boxed"),
        () => new Boolean(false),
        () => new Point(),
        () => ({ toJSON: (k: string) => `key:${k}` }),
        () => ({ toJSON: () => undefined }),
        () => ({ toJSON: () => new Date(0) }),
        () => ({ toJSON: () => ({ toJSON: () => "not called", inner: 1n }) }),
        () => ({ toJSON: () => [1, { toJSON: () => "nested toJSON" }] }),
        () => ({ toJSON: 5, plain: true }),
    ])();
}

function value(depth: number): unknown {
    if (depth <= 0 || rand() < 0.35) return leaf();
    switch (Math.floor(rand() * 9)) {
        case 0:
        case 1: {
            const arr: unknown[] = [];
            const n = Math.floor(rand() * 5);
            for (let i = 0; i < n; i++) arr.push(value(depth - 1));
            if (rand() < 0.15) arr[n + 2] = value(depth - 1); // holes
            return arr;
        }
        case 2:
            return new Map(Array.from({ length: Math.floor(rand() * 3) }, () => [value(depth - 1), value(depth - 1)]));
        case 3:
            return new Set(Array.from({ length: Math.floor(rand() * 3) }, () => value(depth - 1)));
        case 4: {
            const o = Object.create(null);
            o.k = value(depth - 1);
            return o;
        }
        case 5: {
            const arr = [value(depth - 1)];
            (arr as any).toJSON = pick([() => "array toJSON", (k: string) => [k, 1n], () => new Date(1)]);
            return rand() < 0.5 ? arr : { arr };
        }
        default: {
            const o: Record<string, unknown> = {};
            const n = Math.floor(rand() * 5);
            for (let i = 0; i < n; i++) {
                Object.defineProperty(o, pick(keys), { value: value(depth - 1), enumerable: true, writable: true, configurable: true });
            }
            return o;
        }
    }
}

// Mostly-plain JSON values too, since that's what the fast paths are for.
function plainValue(depth: number): unknown {
    if (depth <= 0 || rand() < 0.3) return pick<unknown>(["s", 1, 2.5, true, null, "", 0, "$t", -7]);
    if (rand() < 0.4) return Array.from({ length: Math.floor(rand() * 4) }, () => plainValue(depth - 1));
    const o: Record<string, unknown> = {};
    for (let i = 0; i < Math.floor(rand() * 4); i++) o[pick(["a", "b", "c", "id", "v"])] = plainValue(depth - 1);
    return o;
}

const encodeOrError = (fn: () => unknown) => {
    try {
        return JSON.stringify(fn()) ?? "undefined";
    } catch (error) {
        return `throws ${(error as Error).name}: ${(error as Error).message}`;
    }
};
const decodeOrError = (fn: () => unknown) => {
    try {
        return { value: fn() };
    } catch (error) {
        return { error: `${(error as Error).name}: ${(error as Error).message}` };
    }
};

// Tag present somewhere in parsed JSON?
function hasTag(v: unknown): boolean {
    if (v === null || typeof v !== "object") return false;
    if (Array.isArray(v)) return v.some(hasTag);
    return Object.hasOwn(v, "$t") || Object.values(v).some(hasTag);
}
const notSkipped = (text: string) => received(text).deserialize({ $t: "bigint", v: "1" }) === 1n;

let checked = 0;
for (let i = 0; i < 4000; i++) {
    const input = i % 3 === 0 ? plainValue(5) : value(5);

    // 1. Same bytes on the wire as the reference encoder (or the same error).
    const expected = encodeOrError(() => refSerialize(input));
    const actual = encodeOrError(() => lixnetJSON.serialize(input));
    assert(actual === expected, `serialize #${i}: ${actual} !== ${expected}`);
    if (expected.startsWith("throws")) continue;

    // 2. Raw-text skip: never skips a text that holds a tag (pretty-printed too).
    for (const text of [expected, JSON.stringify(JSON.parse(expected), null, 2)]) {
        if (hasTag(JSON.parse(text))) assert(notSkipped(text), `#${i}: tagged text was skipped`);
    }

    // 3. In-place decode == public copying decode (values, or the same error).
    const a = decodeOrError(() => publicDecode(expected));
    const b = decodeOrError(() => fastDecode(expected));
    assert(a.error === b.error, `decode #${i}: ${a.error} vs ${b.error}`);
    const diff = a.error ? null : same(a.value, b.value);
    assert(diff === null, `decode #${i}: ${diff}`);

    // 4. Public deserialize leaves its input alone.
    const parsed = JSON.parse(expected);
    const before = JSON.stringify(parsed);
    try {
        lixnetJSON.deserialize(parsed);
    } catch {}
    assert(JSON.stringify(parsed) === before, `deserialize #${i} mutated its input`);
    checked++;
}
assert(checked > 3000, `enough fuzz cases decoded (${checked})`);
assert(({} as any).k === undefined && ({} as any).a === undefined && ({} as any).x === undefined, "no prototype pollution");

// --- Malformed tagged payloads: same errors from both decode paths.
const malformed = [
    '{"$t":"object","v":"abc"}', '{"$t":"Date","v":{}}', '{"$t":"bigint","v":"1.5"}', '{"$t":"number","v":"1"}',
    '{"$t":"Map","v":[[1]]}', '{"$t":"Set","v":1}', '{"$t":"Uint16Array","v":"AQ=="}', '{"$t":5}', '{"$t":"nope"}',
    '{"a":[{"b":{"$t":"Date","v":"x"}}]}', '{"__proto__":{"$t":"URL","v":"not a url"}}',
];
for (const text of malformed) {
    const a = decodeOrError(() => publicDecode(text));
    const b = decodeOrError(() => fastDecode(text));
    assert(a.error && a.error === b.error, `malformed ${text}: ${a.error} vs ${b.error}`);
}

// --- Specific cases
const plain = { a: 1, b: ["x", null, true, { c: 2.5 }], d: { e: "f" } };
assert(lixnetJSON.serialize(plain) === plain, "plain JSON is returned as it is (no copy)");
const withDate = { keep: { deep: [1, 2] }, when: new Date(0) };
const encodedDate = lixnetJSON.serialize(withDate) as any;
assert(encodedDate !== withDate && encodedDate.keep === withDate.keep, "copy-on-write: unchanged subtrees are shared");
assert(withDate.when instanceof Date, "serialize never mutates its input");

const deep: any = {};
let cursor = deep;
for (let i = 0; i < 2000; i++) cursor = cursor.next = { i, when: i === 1999 ? new Date(5) : i };
assert(encodeOrError(() => lixnetJSON.serialize(deep)) === encodeOrError(() => refSerialize(deep)), "deep value past the fast pass");
const deepPlain: any = {};
cursor = deepPlain;
for (let i = 0; i < 2000; i++) cursor = cursor.next = { i };
assert(lixnetJSON.serialize(deepPlain) === deepPlain, "deep plain value");

const cyclic: any = { a: [{}] };
cyclic.a[0].back = cyclic;
const cyclicError = encodeOrError(() => lixnetJSON.serialize(cyclic));
assert(cyclicError === "throws TypeError: lixnetJSON: cannot serialize a circular structure", `cycle: ${cyclicError}`);
const shared = { s: 1 };
assert(encodeOrError(() => lixnetJSON.serialize({ x: shared, y: [shared] })) === '{"x":{"s":1},"y":[{"s":1}]}', "shared refs are not cycles");

// `__proto__` keys: kept as own data, never the prototype, in place too.
const protoText = JSON.stringify(lixnetJSON.serialize(JSON.parse('{"__proto__":{"$t":"x"},"o":{"__proto__":1}}')));
for (const decode of [publicDecode, fastDecode]) {
    const out = decode(protoText) as any;
    assert(Object.getPrototypeOf(out) === Object.prototype && Object.hasOwn(out, "__proto__"), "__proto__ own key kept");
    assert(out["__proto__"].$t === "x" && out.o["__proto__"] === 1, "__proto__ values");
}
const protoDate: any = {};
Object.defineProperty(protoDate, "__proto__", { value: new Date(7), enumerable: true, writable: true, configurable: true });
const protoBack = fastDecode(JSON.stringify(lixnetJSON.serialize({ inner: protoDate }))) as any;
assert(Object.getPrototypeOf(protoBack.inner) === Object.prototype, "tagged __proto__ value doesn't set the prototype");
assert(Object.getOwnPropertyDescriptor(protoBack.inner, "__proto__")!.value instanceof Date, "tagged __proto__ value decoded in place");

// The skip only trusts the text: an escaped key stays a plain object (documented, never a type confusion).
const escaped = fastDecode('{"\\u0024t":"Date","v":"2020-01-01T00:00:00.000Z"}') as any;
assert(escaped.$t === "Date" && !(escaped instanceof Date), "escaped $t key stays a plain object");
assert(!notSkipped('{"a":"$t is here","b":"x$t"}') && notSkipped('{"a":{"$t" : "Date"}}'), "tag detection in text");

// --- End to end: lixnetJSON over HTTP and streams, and custom serializers are always called.
const local = (server: { handle(r: Request): Promise<Response> }) => (url: string, init?: RequestInit) =>
    server.handle(new Request(url, init));

const server = new LixnetServer({ serializer: lixnetJSON })
    .route("echo", { handler: ({ p }: { p: unknown }) => p })
    .route("fail", {
        handler: () => {
            throw new LixnetError("CONFLICT", "Taken", { data: { when: new Date(3) } });
        },
    });
const client = new LixnetClient<typeof server>({ rpcUrl: "http://local/rpc", fetch: local(server), serializer: lixnetJSON });
for (let i = 0; i < 200; i++) {
    const input = i % 2 ? plainValue(4) : value(4);
    const expected = encodeOrError(() => refSerialize(input));
    if (expected.startsWith("throws")) continue;
    const back = await client.call("echo", { p: input });
    const diff = same(back, publicDecode(expected));
    assert(diff === null, `HTTP round trip #${i}: ${diff}`);
}
const failure = await client.call("fail", {}).catch((e) => e);
assert(LixnetError.is(failure) && (failure.data as any).when instanceof Date, "error data decoded");

function counting(): LixnetSerializer & { calls: number } {
    const s = {
        name: "counting",
        calls: 0,
        serialize: (v: unknown) => v,
        deserialize: (v: unknown) => {
            s.calls++;
            return v;
        },
    };
    return s;
}
const serverSer = counting();
const clientSer = counting();
const customServer = new LixnetServer({ serializer: serverSer })
    .route("echo", { handler: ({ p }: { p: unknown }) => p })
    .route("fail", {
        handler: () => {
            throw new LixnetError("CONFLICT", "Taken", { data: { plain: 1 } });
        },
    });
const customClient = new LixnetClient<typeof customServer>({ rpcUrl: "http://local/rpc", fetch: local(customServer), serializer: clientSer });
await customClient.call("echo", { p: { no: "tags" } });
assert(serverSer.calls === 1 && clientSer.calls === 1, `custom deserialize called on both sides (${serverSer.calls}, ${clientSer.calls})`);
await customClient.call("fail", {}).catch(() => {});
assert((clientSer.calls as number) === 2, "custom deserialize called for error data");

const customStream = new LixnetStreamServer({ serializer: serverSer }).route("ticks", {
    handler: async function* () {
        yield 1;
        yield 2;
    },
});
const streamSer = counting();
const streamClient = new LixnetStreamClient<typeof customStream>({ rpcUrl: "http://local/s", fetch: local(customStream), serializer: streamSer });
const ticks: unknown[] = [];
await streamClient.call("ticks", {}, { onStreamChunk: (t) => ticks.push(t) });
assert(streamSer.calls === 2 && ticks.join() === "1,2", `custom deserialize called per stream chunk (${streamSer.calls})`);

// A serializer spread from lixnetJSON with its own deserialize doesn't inherit the fast path.
let spreadCalls = 0;
const spread: LixnetSerializer = { ...lixnetJSON, deserialize: (v) => (spreadCalls++, lixnetJSON.deserialize(v)) };
const spreadServer = new LixnetServer({ serializer: spread }).route("echo", { handler: ({ p }: { p: unknown }) => p });
const spreadClient = new LixnetClient<typeof spreadServer>({ rpcUrl: "http://local/rpc", fetch: local(spreadServer), serializer: spread });
const spreadBack = await spreadClient.call("echo", { p: { when: new Date(1), plain: [1] } });
assert(spreadCalls === 2 && (spreadBack as any).when instanceof Date, `spread serializer's deserialize used (${spreadCalls})`);

// lixnetJSON stream chunks: tagged and plain lines.
const jsonStream = new LixnetStreamServer({ serializer: lixnetJSON }).route("mixed", {
    handler: async function* () {
        yield { n: 1 };
        yield { when: new Date(9), big: 2n };
        yield ["plain", { $t: "own key" }];
    },
});
const chunks: any[] = [];
await new LixnetStreamClient<typeof jsonStream>({ rpcUrl: "http://local/s", fetch: local(jsonStream), serializer: lixnetJSON }).call(
    "mixed",
    {},
    { onStreamChunk: (c) => chunks.push(c) }
);
assert(chunks.length === 3 && chunks[0].n === 1, "plain chunk");
assert(chunks[1].when instanceof Date && chunks[1].big === 2n, "tagged chunk");
assert(chunks[2][1].$t === "own key", "own $t key chunk");

console.log("serializer-perf: all checks passed");
