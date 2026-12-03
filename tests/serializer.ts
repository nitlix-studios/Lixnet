// Serializers: `lixnetJSON` round-trips, client/server/stream/peer wiring, mismatch rejection.
// Types: bunx tsc --noEmit --strict --skipLibCheck --module esnext --moduleResolution bundler --target esnext --verbatimModuleSyntax tests/serializer.ts
// Runtime: bun tests/serializer.ts
import { z } from "zod";
import {
    LixnetClient,
    LixnetError,
    LixnetPeer,
    LixnetPeerEvents,
    LixnetServer,
    LixnetStreamClient,
    LixnetStreamServer,
    lixnetJSON,
    type LixnetSerializer,
} from "../src/exports";

function assert(condition: unknown, message: string): asserts condition {
    if (!condition) throw new Error(`FAILED: ${message}`);
}

const roundTrip = <T>(value: T): T => lixnetJSON.deserialize(JSON.parse(JSON.stringify(lixnetJSON.serialize(value)))) as T;

// --- lixnetJSON round-trips
const date = new Date("2026-01-02T03:04:05.678Z");
const value = {
    date,
    invalidDate: new Date(NaN),
    big: 12345678901234567890n,
    map: new Map<unknown, unknown>([["a", 1], [date, new Set([1n])]]),
    set: new Set(["x", "y"]),
    nums: [NaN, Infinity, -Infinity, -0, 1.5],
    undef: undefined,
    arr: [undefined, () => 1, null],
    re: /a+b/gi,
    url: new URL("https://example.com/a?b=1"),
    bytes: new Uint8Array([0, 1, 254, 255]),
    tagLike: { $t: "Date", v: "not a date" },
    nested: { deep: [{ when: date }] },
    fn: () => 1,
    ["__proto__"]: { polluted: true },
};
const back = roundTrip(value);

assert(back.date instanceof Date && back.date.getTime() === date.getTime(), "Date");
assert(back.invalidDate instanceof Date && Number.isNaN(back.invalidDate.getTime()), "invalid Date");
assert(back.big === 12345678901234567890n, "BigInt");
assert(back.map instanceof Map && back.map.get("a") === 1, "Map");
const mapDateKey = [...back.map.keys()][1];
assert(mapDateKey instanceof Date && (back.map.get(mapDateKey) as Set<bigint>).has(1n), "Map with Date key and Set value");
assert(back.set instanceof Set && back.set.has("y"), "Set");
assert(Number.isNaN(back.nums[0]) && back.nums[1] === Infinity && back.nums[2] === -Infinity, "non-finite numbers");
assert(Object.is(back.nums[3], -0) && back.nums[4] === 1.5, "-0 and plain numbers");
assert("undef" in back && back.undef === undefined, "undefined property kept");
assert(back.arr[0] === undefined && back.arr[1] === null && back.arr[2] === null, "array holes like JSON for functions");
assert(back.re instanceof RegExp && back.re.source === "a+b" && back.re.flags === "gi", "RegExp");
assert(back.url instanceof URL && back.url.href === "https://example.com/a?b=1", "URL");
assert(back.bytes instanceof Uint8Array && back.bytes.join() === "0,1,254,255", "Uint8Array");
assert(back.tagLike.$t === "Date" && back.tagLike.v === "not a date", "plain object with a $t key is escaped");
assert(back.nested.deep[0]!.when instanceof Date, "nested");
assert(!("fn" in back), "functions dropped like JSON");
assert(Object.getPrototypeOf(back) === Object.prototype, "__proto__ key does not change the prototype");
assert((back as any)["__proto__"].polluted === true && ({} as any).polluted === undefined, "__proto__ kept as data");
assert(roundTrip(undefined) === undefined && roundTrip(5n) === 5n, "top-level values");

const plain = { a: 1, b: ["x", null, true], c: { d: "e" } };
assert(JSON.stringify(lixnetJSON.serialize(plain)) === JSON.stringify(plain), "plain JSON passes through unchanged");

const circular: any = { a: 1 };
circular.self = circular;
assert(
    (() => {
        try {
            lixnetJSON.serialize(circular);
            return false;
        } catch (e) {
            return e instanceof TypeError;
        }
    })(),
    "circular structures throw"
);
const shared = { x: 1 };
assert(roundTrip({ a: shared, b: shared }).b.x === 1, "shared (non-circular) references are fine");

// --- HTTP
const server = new LixnetServer({ serializer: lixnetJSON })
    .route("shift", {
        schema: z.object({ when: z.date(), by: z.bigint() }),
        handler: ({ when, by }) => ({ when: new Date(when.getTime() + Number(by)), tags: new Set(["a"]) }),
    })
    .route("fail", {
        handler: () => {
            throw new LixnetError("CONFLICT", "Taken", { data: { since: date } });
        },
    })
    .route("nothing", { handler: () => undefined });

const local = (s: { handle: (r: Request) => Promise<Response> }) => (url: string, init: RequestInit) =>
    s.handle(new Request(url, init));

const client = new LixnetClient<typeof server>({
    rpcUrl: "http://local/rpc",
    fetch: local(server),
    serializer: lixnetJSON,
});

const shifted = await client.caller.shift({ when: date, by: 1000n });
assert(shifted.when instanceof Date && shifted.when.getTime() === date.getTime() + 1000, "HTTP Date in and out");
assert(shifted.tags instanceof Set && shifted.tags.has("a"), "HTTP Set out");

const failed = await client.caller.fail().catch((e: LixnetError<{ since: Date }>) => e);
assert(failed.code === "CONFLICT" && failed.data?.since instanceof Date, "error data is deserialized");

const invalid = await client.caller.shift({ when: "nope" as any, by: 1n }).catch((e) => e);
assert(invalid.code === "INVALID_INPUT" && Array.isArray(invalid.data.issues), "validation issues still arrive");
assert((await client.caller.nothing()) === undefined, "void handlers return undefined with a serializer");

// Mismatches are rejected with a clear message.
const plainClient = new LixnetClient<typeof server>({ rpcUrl: "http://local/rpc", fetch: local(server) });
const missing = await plainClient.caller.nothing().catch((e) => e);
assert(missing.code === "BAD_REQUEST" && /lixnet-json/.test(missing.message), "client without serializer is rejected");

const other: LixnetSerializer = { name: "other", serialize: (v) => v, deserialize: (v) => v };
const wrong = await new LixnetClient<typeof server>({ rpcUrl: "http://local/rpc", fetch: local(server), serializer: other })
    .caller.nothing()
    .catch((e) => e);
assert(wrong.code === "BAD_REQUEST", "different serializer is rejected");

const plainServer = new LixnetServer().route("ping", { handler: () => "pong" });
const extra = await new LixnetClient<typeof plainServer>({
    rpcUrl: "http://local/rpc",
    fetch: local(plainServer),
    serializer: lixnetJSON,
})
    .caller.ping()
    .catch((e) => e);
assert(extra.code === "BAD_REQUEST" && /no serializer/.test(extra.message), "serializer against a plain server is rejected");
assert(
    (await new LixnetClient<typeof plainServer>({ rpcUrl: "http://local/rpc", fetch: local(plainServer) }).caller.ping()) === "pong",
    "plain client + plain server unchanged"
);

const badEncoding = await server.handle(
    new Request("http://local/rpc", {
        method: "POST",
        body: JSON.stringify({ event: "shift", input: { $t: "nope" }, serializer: "lixnet-json" }),
    })
);
assert(badEncoding.status === 400, "undecodable input is a 400");

// --- Streams
const streamServer = new LixnetStreamServer({ serializer: lixnetJSON })
    .route("ticks", {
        handler: async function* ({ from }: { from: Date }) {
            for (let i = 0; i < 3; i++) yield new Date(from.getTime() + i);
        },
    })
    .route("boom", {
        handler: async function* () {
            yield 1n;
            throw new LixnetError("CONFLICT", "mid", { data: { at: date } });
        },
    });
const streamClient = new LixnetStreamClient<typeof streamServer>({
    rpcUrl: "http://local/stream",
    fetch: local(streamServer),
    serializer: lixnetJSON,
});
const ticks: Date[] = [];
await streamClient.caller.ticks({ from: date }, { onStreamChunk: (d) => ticks.push(d) });
assert(ticks.length === 3 && ticks.every((d) => d instanceof Date) && ticks[2]!.getTime() === date.getTime() + 2, "stream chunks");

const bigs: bigint[] = [];
const boom = await streamClient.caller.boom(undefined, { onStreamChunk: (n) => bigs.push(n as bigint) }).catch((e) => e);
assert(bigs[0] === 1n && boom.code === "CONFLICT" && boom.data.at instanceof Date, "stream error frame data");

// --- Peer
class FakeSocket {
    other!: FakeSocket;
    peer!: LixnetPeer<any, any, any>;
    send(data: string) {
        queueMicrotask(() => this.other.peer.handle({ data, socket: this.other as any }));
    }
}
const serverEvents = new LixnetPeerEvents().route("later", {
    handler: ({ when }: { when: Date }) => ({ when: new Date(when.getTime() + 1), ids: new Map([[1n, "one"]]) }),
});
const a = new FakeSocket();
const b = new FakeSocket();
a.other = b;
b.other = a;
const caller = new LixnetPeer<typeof serverEvents>({ serializer: lixnetJSON });
a.peer = caller;
b.peer = new LixnetPeer<{}>({ events: serverEvents, serializer: lixnetJSON });
a.peer.setSocket(a as any);
b.peer.setSocket(b as any);
const peerResult = await new Promise<{ when: Date; ids: Map<bigint, string> }>((resolve) =>
    caller.call("later", { when: date }, { callback: resolve })
);
assert(peerResult.when instanceof Date && peerResult.when.getTime() === date.getTime() + 1, "peer Date");
assert(peerResult.ids.get(1n) === "one", "peer Map with BigInt keys");

console.log("serializer: all checks passed");
