# Lixnet benchmarks

Lixnet against **tRPC 11**, **oRPC 1.16** and **Hono RPC 4** (`hc`), plus a hand-written **raw fetch** handler as the floor. Every framework implements the same procedures (`shared/frameworks/*`) and `frameworks.test.ts` checks they behave identically before anything is measured.

Benchmarks run against Lixnet's built `dist/` (what users install), not `src/`.

```sh
cd benchmarks
bun install
bun run bench            # everything, sequentially; writes results/*.md
bun run bench types      # one suite (matches a step name in run-all.ts)
```

## What's measured

| Suite | File | Question it answers |
| --- | --- | --- |
| Bundle size | `bundle/size.ts` | What does the browser download for one typed call? How heavy is the Worker? |
| Type-check scaling | `types/scale.ts` | How does `tsc` time grow with 25 → 500 routes (TS 5.9 and TS 7)? |
| Cold start | `runtime/startup.ts` | Fresh process → import → register N routes → first response (serverless/Workers). |
| In-process runtime | `runtime/server.ts` | Framework overhead per call: server only, and full client round-trip, no sockets. |
| HTTP throughput | `runtime/http.ts` | req/s and p50/p99 over real sockets (`Bun.serve`, 64 connections). |
| Serializer | `serializer.ts` | `lixnetJSON` encode/decode cost and in-process round trips vs no serializer (plain, Date-heavy and Map/Set/BigInt payloads). Runs against `src/`; `LIXNET_SRC=<dir>` points it at another copy for before/after. Prints a table. |

Scenarios: `ping` (no input), `greet` (small zod input), `echo` (100-item zod payload), and `greet` on a router with 500 extra routes.

Knobs: `DURATION_MS`, `CONCURRENCY`, `ONLY=lixnet,hono` (http), `COUNTS=25,500`, `TIMEOUT_MS` (types), `RUNS` (startup).

## Headline results

Apple M5 Pro, Bun 1.4.4, 2026-12-03 (v1.7.0). Full tables in `results/`.

| | lixnet | trpc | orpc | hono | raw |
| --- | --- | --- | --- | --- | --- |
| Client bundle (gzip) | **1.32 KB** | 6.07 KB | 8.09 KB | 2.04 KB | – |
| Server bundle (gzip, zod external) | **4.89 KB** | 14.00 KB | 11.36 KB | 8.95 KB | – |
| Round-trip `greet`, in-process | **1.36 µs** | 10.92 µs | 5.10 µs | 1.81 µs | 0.84 µs |
| Cold start @ 500 routes | **8.9 ms** | 13 ms | 12 ms | 12 ms | 7.9 ms |
| `tsc` @ 500 routes (TS 5.9, `routes` option) | 0.89 s | **0.57 s** | 0.60 s | 2.86 s | – |
| HTTP `greet` req/s | 125k | 85k | 106k | **125k** | 126k |
| HTTP `echo` req/s | **25k** | 17k | 14k | 25k | 25k |

Bold is the best framework per row (raw fetch is the floor, not a contender).

## Known issues these benchmarks surfaced

1. ~~**HTTP throughput: `request.clone()` in `LixnetServer.handle`.**~~ Fixed in 1.6.0: the body is read once and handlers re-read it from memory. `greet` went from 54k to 137k req/s.
2. **Type-check: `.route(...)` chains are quadratic.** 500 chained routes cost 10.5M instantiations (30x the `routes` option) and 3.1 s. The server chain itself is cheap; the cost is in each `client.call(...)`, which grows with the number of routes. Flattening the routes or recording the chain as a union didn't help. Use the `routes` option for large servers.
3. **Type-check: `Events` contract + `on()` slows past ~200 routes.** Few instantiations, but 2.7 s at 500 routes (TS 5.9): each `on()` call is checked against the union of every event's entry type.
4. ~~`LixnetClient` has no `fetch` option.~~ Fixed in 1.6.0: `LixnetClient` and `LixnetStreamClient` take `fetch`.
5. ~~**Bundle size: no `"sideEffects": false` in `package.json`.**~~ Fixed after 1.7.0: the serializer's top-level `new Map(...)`/`Object.assign(...)` kept all of `lixnetJSON` in bundles that never used it. Client 3.44 → 1.32 KB gzip, server 6.95 → 4.89 KB.
6. **Type-check: `routes` option instantiations doubled in 1.7.0.** 336k → 655k at 500 routes (TS 5.9), 0.64 s → 0.89 s. Likely the middleware/serializer generics on the server and client types.

## Caveats

- The HTTP load generator runs on the same machine as the server, so absolute req/s is lower than oha/wrk would report. Compare rows, not machines.
- tRPC is measured with mutations over `httpLink` at runtime (one request per call, like the others); the bundle uses `httpBatchLink`, its documented default.
- Cold-start "import" includes each adapter's client library and zod. zod is the same for everyone.
