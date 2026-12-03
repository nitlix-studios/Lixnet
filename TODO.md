# Lixnet TODO: middleware and serializer hardening

These come from the review of the middleware and serializer features (December 2026).
Proof scripts for each bug are in `/private/tmp/claude-501/s/623084867744/scratchpad/proofs/` (`mw/rt.ts`, `mw/ty.ts`, `ser/bugs.ts`, `ser/compat.ts`, `ser/bench.ts`).
The cross-cutting suite is `tests/integration.ts`.

**Status (2026-12-03):** T1–T9 done; all tests and tsc pass. T10 is still open. `lixnetDataBody`/`lixnetErrorBody`/`lixnetResponseHeaders` are now exported for custom formatters.

**Guiding principle:** decide for long-term DX and performance. Most misuse is caught by type checks during development, so the runtime should be **fast on the happy path** and **never crash or answer silently wrong on the unhappy path**.
- `handle()` must always resolve to a `Response`.
- Errors that reach the client should be `LixnetError`s with a sensible code.
- Every path that should fail must fail loudly.

## Waves

Agents share one checkout and nothing is committed, so each wave gives every agent its own files.

| Wave | Tasks |
|---|---|
| 1 | T1 middleware lifecycle, T3 wire encoding, T7 serializer coverage |
| 2 | T2 validation order, T4 negotiation, T6 middleware types |
| 3 | T5 stream middleware, T8 performance |
| 4 | T9 docs and changelog |
| Later | T10 code compression (not scheduled) |

---

## ✅ T1: middleware `next()` lifecycle (bug)
**Owns:** `src/lib/middleware.ts` (runtime only: `runMiddleware`)

**Problem**
- `next()` still works after the middleware has returned, so the handler runs after the response was sent.
- A `next()` that isn't awaited, followed by a handler that throws, gives an unhandled rejection that can crash Node.

**Direction**
- Track per-middleware state: idle → called → returned.
- `next()` after return throws a clear `Error`. That's a programming error, so it becomes a 500 "Handler error".
- Attach a no-op `.catch` to the promise `next()` returns, so an un-awaited rejection is never unhandled. The awaiting caller still sees the rejection.
- Keep the "called twice" and "must return next()'s result" checks.
- Don't add per-request allocations: one closure per middleware is fine, no extra objects.

## ✅ T2: run middleware before schema validation (design + bug)
**Owns:** `src/lib/serverbase.ts` (`parse` and `invoke`)

**Problem:** schema validation runs before middleware. An unauthenticated caller gets full validation issues, which leaks the input shape, instead of a 401. Validation also costs time on requests that will be rejected anyway.

**Direction (same model as tRPC)**
- `parse` does only: read the body, JSON, the serializer check, find the event, deserialize.
- Validation becomes the last step of the chain, right before the handler. Middleware sees the deserialized but **unvalidated** input.
- `INVALID_INPUT` thrown there flows back through middleware, so error-mapping middleware can see it.
- Routes without middleware must not get slower: validate, then call the handler directly.
- Also accept `serializer: null` from the client as "no serializer", the same as the field being absent.
- **Not owned:** the `input` doc comment in `middleware.ts` belongs to T6, which updates it.

## ✅ T3: one encoding point for everything written to the wire (bug)
**Owns:** `src/lib/util/response.ts`, `src/lib/util/getDefaultFormatter.ts`, `src/lib/server.ts` (`handle` only), `src/lib/serverbase.ts` (`encode`, `stageFailure`, `fail` only)

**Problems**
- `response.data()` and `response.error(…, { data })` skip the serializer.
- A handler returning `undefined` with a serializer arrives as `null`.
- Circular `LixnetError.data`, or BigInt data with no serializer, makes `handle()` reject instead of answering.

**Direction**
- The serializer is applied in exactly one place: where bodies are built, in helpers in `getDefaultFormatter.ts`.
- Give `LixnetResponse`/the formatter the serializer, and build:
  - a `dataBody(response)` helper next to `errorBody(response)`;
  - a stream-frame helper that `streamserver.ts` already calls, or can call with a one-line change.
- Remove the scattered `this.encode(...)` calls.
- With a serializer, `data` is always encoded, `undefined` included, so it round-trips. Without one, keep today's wire shape exactly.
- If encoding fails, answer 500 `INTERNAL` "Could not serialize the response", with detail only when `exposeErrors` is on.
- If encoding the error's `data` fails, drop the data and keep the error.
- `handle()` never rejects.
- Stream frames get the same guard: a chunk that won't encode becomes an error frame.
- **Not owned:** for `streamserver.ts`, report the one-line call-site change it needs in your notes. T5 applies it in wave 3.

## ✅ T4: serializer negotiation in both directions (bug)
**Owns:** `src/lib/client.ts`, `src/lib/streamclient.ts`, `src/lib/error.ts`, `src/lib/util/getDefaultFormatter.ts` (after T3)

**Problems**
- A new client with a serializer talking to an old server fails silently: the old server ignores the field.
- A stream chunk that fails to decode throws a plain `TypeError`.

**Direction**
- When the server has a serializer, it echoes `serializer: "<name>"` in JSON bodies (success and error), and on the **first** stream frame only. Older clients ignore unknown fields, so this is backwards compatible.
- A client with a serializer throws `LixnetError("BAD_RESPONSE", …)` with a clear message when a success body or the first data frame lacks the matching echo.
- For error bodies without the echo, keep the error but don't decode its `data`.
- One shared `decodeOr…` helper turns any decode failure into `BAD_RESPONSE`, in the HTTP client, the stream client and error data.
- **Not owned:** the stream server's frame writing is T5's. T4 only changes the shared helpers T3 created. Note anything else needed for T5.

## ✅ T5: stream routes and middleware (bug + design)
**Owns:** `src/lib/streamserver.ts` (all of it, including T3's and T4's noted call-site changes)

**Problems**
- Middleware wraps only the handler *call*, so `await next()` resolves before a generator yields anything:
  - try/catch in middleware misses mid-stream errors;
  - timing middleware measures nothing.
- An `{ output }` short-circuit, or a handler return that isn't iterable, is silently dropped, leaving an empty 200.
- Headers set after the first chunk are lost silently.

**Direction**
- Middleware wraps the **whole stream**: iterating the generator happens inside the chain's last step, so `next()` resolves after the stream ends and rejects if it errors.
- Do this inside `streamserver.ts`, e.g. by overriding or wrapping `invoke`. Don't edit `serverbase.ts`.
- Output rule for stream routes:
  - an async or generator iterable is streamed;
  - `undefined` sends no chunks;
  - any other value is sent as **one** chunk.
- After the first chunk, `response.header` / `cookie` / `code` can't take effect. Log a one-time warning per request through the server logger (only with `debugLog`) rather than staying silent. Keep the happy path free of extra work.

## ✅ T6: middleware types (bug)
**Owns:** `src/lib/server.ts` and `src/lib/streamserver.ts` (type signatures of constructor / `use` / `route` / `on` only), `src/lib/types.ts`, `src/lib/middleware.ts` (types and doc comments, after T1)

**Problems**
- A route's own `use` and the constructor's `use` don't check what ctx a middleware needs. `use: [admin]`, where `admin` needs `ctx.user`, compiles but fails at runtime.
- An input field named `ctx` is silently overwritten.

**Direction**
- Constrain route-level `use` against the server ctx at that point.
- Constrain the constructor's `use` against `{}`.
- Ideally a route's `use` tuple accumulates too, so item N sees what items 0..N-1 added. Do that if it stays readable; otherwise constrain against the server ctx only and note it.
- Make `ctx`, `request`, `response` (and `stream` on stream routes) reserved at the type level. A schema whose output has one of those keys should give a readable compile error on the route.
- Update the `input` comment in `middleware.ts`: "deserialized, **not yet validated**", per T2.
- Prove it with `@ts-expect-error` cases in a new types test.
- Don't widen any existing inference. `tests/router-types.ts`, `tests/middleware.ts` and `tests/client-types.ts` must still type-check.

## ✅ T7: serializer type coverage and strictness (bug)
**Owns:** `src/lib/serializer.ts`

**Problems**
- `Int32Array`, other typed arrays, `ArrayBuffer` and `Error` become `{}` or index-keyed objects without any error.
- Malformed tagged payloads (`{$t:"object",v:"abc"}`, `{$t:"Date",v:{}}`) are decoded loosely instead of rejected.
- `toJSON` doesn't get its key argument.
- A self-returning `toJSON` overflows the stack.

**Direction**
- Support every TypedArray (including `BigInt64Array`, `BigUint64Array` and `Uint8ClampedArray`), plus `ArrayBuffer` and `DataView`: tag by kind, base64 payload.
- Support `Error` as `{ name, message }`, never the stack. It decodes to an `Error` with that name.
- Decode strictly: every tag validates its payload shape and throws `TypeError` otherwise. The server already maps decode errors to 400.
- Pass the key to `toJSON(key)`. Guard a `toJSON` that returns its own object.
- Sparse array holes stay `null`, like JSON. Document it in a code comment.
- Keep the code small; T8 optimises it next.

## ✅ T8: performance (perf)
**Owns:** `src/lib/serializer.ts` (after T7), `src/lib/client.ts` and `src/lib/streamclient.ts` (after T4; decode call sites only), `src/lib/serverbase.ts` (after T2; the deserialize call in `parse` only), `benchmarks/`

**Baseline (bun, µs/op):**
- 4.3 KB plain payload: `JSON.stringify` 1.84 / lixnetJSON encode + stringify 5.90; `JSON.parse` 2.51 / parse + decode 4.75.
- Full in-process round trip: 7.9 µs plain, 19.8 µs with lixnetJSON.

**Direction**
1. **Check before copying.** A walk that allocates nothing; if nothing needs encoding (no special types, no own `$t` key, no `undefined`, functions, non-finite numbers, `-0`, `toJSON`), return the input as-is.
2. **Decode in place.** `JSON.parse` output is owned and its `__proto__` keys are own properties, so plain objects and arrays can be edited in place. Keep `__proto__` handling correct and avoid prototype pollution.
3. **Skip decoding from the raw text.** If the raw JSON text doesn't contain `"$t"`, skip `deserialize` entirely.
   - The server has the body text.
   - The client should switch to `response.text()` + `JSON.parse`.
   - The stream client checks each line.
   - An escaped `"$t"` key would bypass the skip. That only yields a plain object, never a type confusion, so it's acceptable. Add a code comment.

**Targets:** encode ≤ 3.2 µs and decode ≤ 3.7 µs on the plain payload; plain payloads within ~15% of plain JSON on the round trip.
- Add a reproducible `benchmarks/serializer.ts`.
- Report before and after numbers.
- No regression for servers without a serializer.

## ✅ T9: docs and changelog (wave 4)
**Owns:** `README.md`, `FOR_AGENTS.md`

Fold in every agent's notes from `/private/tmp/claude-501/s/623084867744/scratchpad/notes/`. Cover:
- middleware ordering, now before validation;
- reserved keys (`ctx`, which is a breaking change);
- stream middleware semantics;
- serializer negotiation and supported types;
- "always use a schema on routes when a serializer is on";
- the compat matrix.

Fix the README's "fails loudly" claim so it's true.

## T10: code compression (later, not scheduled)
- Make "no serializer" an identity serializer, which removes every `s ? s.serialize(v) : v`. Move `requestBody` to `util/`.
- Move the duplicated `route()` / `on()` bodies and route registration from both servers into the base class.
- Merge `LXNServerEventInput` and `LXNStreamServerEventInput` into one generic type.
- Export a single shared `Middleware` type.

Estimate: about 100–130 lines removed.
