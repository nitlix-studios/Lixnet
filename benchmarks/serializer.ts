// lixnetJSON cost: encode, decode and full in-process client -> server -> client round trips.
//
//   bun serializer.ts                      # against ../src
//   LIXNET_SRC=/path/to/src bun serializer.ts   # e.g. a copy of an older src, for before/after
//
// Unlike the other suites this one runs against src/ (not dist/), so a change to the serializer
// can be measured without a build. Each row is the median of several timed batches after warmup.

import { join, resolve } from "node:path";
import { machineInfo, table } from "./shared/report";

const src = resolve(process.env.LIXNET_SRC ?? join(import.meta.dir, "..", "src"));
const lixnet = await import(join(src, "exports.ts"));
const { LixnetServer, LixnetClient, lixnetJSON: S } = lixnet;

// The decode path Lixnet's own call sites use: lixnetJSON's internal `~received` hint when this
// src has it (in-place decode, skipped when the text has no tag), else plain `deserialize`.
const decoderFor = (s: any, text: string) => s.deserialize["~received"]?.(text) ?? s;

// --- payloads
const user = (i: number, dates: boolean) => ({
    id: i,
    name: "User " + i,
    email: `u${i}@ex.com`,
    active: i % 2 === 0,
    score: i * 1.5,
    tags: ["a", "b", "c"],
    address: { street: "1 Main St", city: "Town", zip: "12345" },
    ...(dates
        ? { createdAt: new Date(1e12 + i), updatedAt: new Date(1e12 + i * 2) }
        : { createdAt: "2001-09-09T01:46:40.000Z" }),
});
const rich = (i: number) => ({
    id: BigInt(i) * 10_000_000_000n,
    balance: -BigInt(i) * 123n,
    tags: new Set(["a", "b", String(i)]),
    meta: new Map<string, unknown>([["score", i * 1.5], ["seen", i % 2 === 0], ["rank", BigInt(i)]]),
    name: "Item " + i,
});

const payloads: [string, unknown][] = [
    ["plain", { users: Array.from({ length: 22 }, (_, i) => user(i, false)) }],
    ["44 Dates", { users: Array.from({ length: 22 }, (_, i) => user(i, true)) }],
    ["Map/Set/bigint", { items: Array.from({ length: 22 }, (_, i) => rich(i)) }],
];

// --- timing
const TARGET_MS = Number(process.env.BATCH_MS ?? 200);
const BATCHES = Number(process.env.BATCHES ?? 7);
let sink: unknown;

async function measure(fn: () => unknown): Promise<number> {
    const isAsync = fn() instanceof Promise;
    const run = isAsync
        ? async (n: number) => { for (let i = 0; i < n; i++) sink = await fn(); }
        : async (n: number) => { for (let i = 0; i < n; i++) sink = fn(); };
    // Warm up and size a batch so it takes ~TARGET_MS.
    let n = 100;
    for (;;) {
        const t = performance.now();
        await run(n);
        const ms = performance.now() - t;
        if (ms > TARGET_MS / 4) { n = Math.max(1, Math.round((n * TARGET_MS) / ms)); break; }
        n *= 4;
    }
    const samples: number[] = [];
    for (let b = 0; b < BATCHES; b++) {
        const t = performance.now();
        await run(n);
        samples.push(((performance.now() - t) * 1000) / n);
    }
    samples.sort((a, b) => a - b);
    return samples[samples.length >> 1]!;
}

// --- in-process servers and clients
const local = (server: any) => (url: string, init?: RequestInit) => server.handle(new Request(url, init));
// The payload travels as `{ p }`: handlers also receive request/response/ctx injections.
const echo = { handler: ({ p }: { p: unknown }) => p };
const withSer = new LixnetServer({ serializer: S }).route("echo", echo);
const withoutSer = new LixnetServer().route("echo", echo);
const serClient = new LixnetClient({ rpcUrl: "http://local/rpc", fetch: local(withSer), serializer: S });
const plainClient = new LixnetClient({ rpcUrl: "http://local/rpc", fetch: local(withoutSer) });

const us = (n: number) => n.toFixed(2);
const rows: (string | number)[][] = [];

for (const [name, value] of payloads) {
    const text = JSON.stringify(S.serialize(value));
    if (name === "plain") {
        rows.push([name, "JSON.stringify (no serializer)", us(await measure(() => JSON.stringify(value)))]);
    }
    rows.push([name, "serialize + JSON.stringify", us(await measure(() => JSON.stringify(S.serialize(value))))]);
    if (name === "plain") {
        rows.push([name, "JSON.parse (no serializer)", us(await measure(() => JSON.parse(text)))]);
    }
    rows.push([name, "JSON.parse + deserialize (public)", us(await measure(() => S.deserialize(JSON.parse(text))))]);
    rows.push([name, "JSON.parse + Lixnet's decode path", us(await measure(() => decoderFor(S, text).deserialize(JSON.parse(text))))]);
    if (name === "plain") {
        rows.push([name, "round trip, no serializer", us(await measure(() => plainClient.call("echo", { p: value })))]);
    }
    rows.push([name, "round trip, lixnetJSON", us(await measure(() => serClient.call("echo", { p: value })))]);
    console.error(`done: ${name} (${text.length} bytes on the wire)`);
}

void sink;
console.log(`\n_${machineInfo()} · src: ${src}_\n`);
console.log(table(["payload", "operation", "µs/op"], rows));
