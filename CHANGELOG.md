# Changelog

## 1.7.1 (2026-12-03)

### Fixed

- `package.json` now sets `"sideEffects": false`, so bundlers can drop unused modules. In 1.7.0 the serializer's top-level setup kept all of `lixnetJSON` in every bundle, even when no serializer was used: client 3.44 KB → 1.32 KB gzip, server 6.95 KB → 4.89 KB.

## 1.7.0 (2026-12-03)

### Breaking

- `ctx` is a new handler injection, so `ctx` is a reserved input key: a schema output or `Events` input with a `ctx` field is now a compile error. `request`, `response` (and `stream` on stream routes) are reserved the same way; they were already overwritten at runtime, now it's a compile error. Rename the field or `.transform()` it away.
- Stream routes: a handler return value that isn't an async iterable or generator (an array, object, string...) is now sent as one chunk instead of being dropped. Emit-style handlers that also return a value send it as an extra chunk.
- Stream handlers are called as plain functions (`this` is no longer the stored route entry).

### Added

- CI (`.github/workflows/ci.yml`): type-checks source and tests and runs every test file on each push and pull request. Publishing a tag now waits for CI to pass. New scripts: `typecheck`, `test`, `bench`, `build`.
- `lixnetDataBody`, `lixnetErrorBody`, `lixnetResponseHeaders` (and type `LixnetErrorBody`): the default formatter's building blocks, for custom formatters that keep serializer encoding, the serializer echo, default headers and cookies.
- **Middleware** (`LixnetServer` and `LixnetStreamServer`): the `use` constructor option, `.use(...)` (routes registered after it), and a per-route `use` in `.route`, `on` and `routes` entries. Middleware can reject, add typed fields to the handler's `ctx` with `next({ ... })`, set headers or cookies, or answer with `{ output }`. New exports: `lixnetMiddleware`, `LixnetMiddleware`, `LixnetMiddlewareOptions`, `LixnetMiddlewareResult`, `LixnetMiddlewareContext`, `LixnetNext`, `LixnetRouteUses`.
- Compile-time ctx checks: what a middleware reads from `ctx` is checked against what the server and earlier middleware in the same list provide, in order (`[auth, admin]` compiles, `[admin, auth]` doesn't).
- **Serialization**: a `serializer` option on servers, clients, stream clients and `LixnetPeer`, and the built-in `lixnetJSON` (`Date`, `Map`, `Set`, `BigInt`, `undefined`, `NaN`/`±Infinity`/`-0`, `RegExp`, `URL`, `Error`, `ArrayBuffer`, `DataView`, every typed array). Any `{ name, serialize, deserialize }` works (e.g. superjson). New export: `LixnetSerializer`.
- Serializer negotiation: the client sends its serializer's `name`, the server rejects a mismatch with `400 BAD_REQUEST`, and a server with a serializer echoes `"serializer": "<name>"` in every JSON body and the first stream frame. A client with a serializer throws `BAD_RESPONSE` when the echo is missing or different, or when data can't be decoded.
- New built-in errors: `400 "Invalid input encoding"`, the `400` serializer mismatch messages, and `500 "Could not serialize the response"`.
- With `debugLog`, stream routes log one warning per request when headers, cookies or the status are changed after the first chunk.
- `benchmarks/serializer.ts`: `lixnetJSON` encode/decode cost and round trips vs no serializer.

### Changed

- Unencodable output (circular, a `BigInt` without a serializer) answers `500 INTERNAL "Could not serialize the response"` (was `"Handler error"`); unencodable error `data` is dropped and the error kept; an unencodable stream chunk ends the stream with an error frame.
- Custom formatters see raw `responseData` / `responseErrorData`, and `responseData` is `undefined` (was `null`) when nothing was staged. Build bodies with `lixnetDataBody` / `lixnetErrorBody` to get encoding and the `serializer` echo.
- `LixnetStreamClient` throws a `LixnetError` (`BAD_RESPONSE`) when the response has no body, instead of a plain `Error`.
- Clients read responses as text, then `JSON.parse`.

### Fixed

- `server.handle(...)` always resolves to a `Response` (a circular `LixnetError.data`, or a formatter that throws, used to make it reject).
