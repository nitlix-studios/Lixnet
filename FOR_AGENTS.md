# Lixnet: usage guide for agents

This file is a **complete, standalone usage guide** intended for AI agents (and humans) consuming Lixnet from npm.

When Lixnet is installed, you typically see built `*.js` + `*.d.ts`, not the source `*.ts`. The goal here is that an agent can **read only this markdown** and immediately:

- implement a new RPC server + client
- add new endpoints safely
- wire Lixnet into Bun / Next.js / Workers
- use `request.cookies()` / `request.headers()` and `response.*` correctly
- use `LixnetPeer` over WebSockets (including callbacks + large payload chunking)

All examples are written for **TypeScript** and assume a Fetch-compatible runtime.

## Goals (implicit contract)

- **Fetch-first**: everything is `Request`/`Response` compatible (Bun/Node/Next/Workers).
- **Type-first**: users bring their own `Events` type; Lixnet only derives `input`/`output` from function types.
- **Stable wire shapes**:
    - HTTP request body: `{ event, input }`
    - HTTP response body: `{ data }` or `{ error }`
    - WS messages: event/callback/transmission shapes described below

## What Lixnet is

Lixnet provides two related primitives:

- **HTTP RPC**: `LixnetServer` + `LixnetClient` for request/response RPC over HTTP (JSON).
- **WebSocket RPC**: `LixnetPeer` for event-based messaging over a `WebSocket`, with optional callbacks and an optional chunking layer for large payloads.

The package entrypoint exports these primitives and a small request/response helper layer.

## Quickstart (HTTP RPC)

Install:

```sh
bun add lixnet zod # zod is optional: any Standard Schema library (zod, valibot, arktype) works
```

### 1) Define your contract (`Events`)

Define an `Events` type where each key is an RPC name and each value is a **function type** describing input and output.

```ts
export type Events = {
    greet: (input: { name: string }) => Promise<string>;
    add: (input: { a: number; b: number }) => number;
};
```

### 2) Create the RPC server (`LixnetServer`)

```ts
import { z } from "zod";
import { LixnetServer } from "lixnet";
import type { Events } from "./events";

export const server = new LixnetServer<Events>({
    debugLog: false,
    defaultHeaders: {
        // example defaults; you can remove these
        "x-powered-by": "lixnet",
    },
});

server.on([
    {
        event: "greet",
        schema: z.object({ name: z.string().min(1) }),
        handler: async ({ name, request, response }) => {
            // Read inbound headers/cookies (Next-like APIs)
            const ua = request.headers().get("user-agent");
            if (ua) response.header("x-user-agent", ua);

            // Stage cookies/headers/status
            response.cookie("lastGreeting", name, { path: "/", maxAge: 60 });

            return `Hello, ${name}!`;
        },
    },
    {
        event: "add",
        schema: z.object({ a: z.number(), b: z.number() }),
        handler: ({ a, b }) => a + b,
    },
]);
```

### 3) Wire the endpoint (Bun / Next.js / Workers)

#### Bun (`Bun.serve`)

```ts
import { server } from "./rpc/server";

Bun.serve({
    port: 3000,
    async fetch(req) {
        const url = new URL(req.url);
        if (req.method === "POST" && url.pathname === "/rpc") {
            return server.handle(req);
        }
        return new Response("Not found", { status: 404 });
    },
});
```

#### Next.js Route Handler (`app/api/rpc/route.ts`)

```ts
import { server } from "@/rpc/server";

export async function POST(req: Request) {
    return server.handle(req);
}
```

#### Cloudflare Workers / standard Fetch handler

```ts
import { server } from "./rpc/server";

export default {
    async fetch(req: Request) {
        const url = new URL(req.url);
        if (req.method === "POST" && url.pathname === "/rpc") {
            return server.handle(req);
        }
        return new Response("Not found", { status: 404 });
    },
};
```

### 4) Create the client (`LixnetClient`)

```ts
import { LixnetClient } from "lixnet";
import type { Events } from "./events";

const client = new LixnetClient<Events>({
    rpcUrl: "http://localhost:3000/rpc",
});

const msg = await client.call("greet", { name: "World" });
const sum = await client.call("add", { a: 1, b: 2 });
```

`input` can be left out when the event has no required input fields (`live: () => ...` or `search: (input: { q?: string }) => ...`); Lixnet sends `{}`:

```ts
const me = await client.call("live");
```

If you need cookies/auth, pass `RequestInit` (example):

```ts
await client.call(
    "greet",
    { name: "World" },
    { credentials: "include", headers: { Authorization: "Bearer ..." } },
);
```

## Inferred contract (`routes` / `server.route`)

Instead of writing an `Events` type by hand, pass your events as `routes` (or chain `.route(...)`) and let the client infer everything from `typeof server`. Experimental: `Events` + `on()` keeps working and both can be used side by side.

```ts
// cloudflare/ioServer.ts (worker only)
import { z } from "zod";
import { LixnetServer } from "lixnet";
import live from "./(functions)/live";

export default function createRpcServer(options: { defaultHeaders?: Record<string, string> } = {}) {
    return new LixnetServer({
        ...options,
        routes: {
            helloThere: {
                schema: z.object({ name: z.string() }),
                handler: ({ name }) => ({ message: `Hello ${name}` }), // name: string, from the schema
            },
            // no schema: input is the handler's parameter type minus request/response
            live: { handler: live },
        },
    });
}

export type RpcServer = ReturnType<typeof createRpcServer>;
```

`events` is an alias of `routes` (same types and behaviour) for codebases that still use the events naming; pass one or the other.

`.route(name, { schema?, handler })` does the same one route at a time and can be chained after `routes`, e.g. to add events conditionally:

```ts
new LixnetServer({ routes: { helloThere: { ... } } })
    .route("live", { handler: live });
```

```ts
// cloudflare/io.ts (browser)
import type { RpcServer } from "./ioServer"; // type-only: erased at build time
import { LixnetClient } from "lixnet";

export const rpcClient = new LixnetClient<RpcServer>({ rpcUrl: "/rpc" });

await rpcClient.call("helloThere", { name: "World" }); // { message: string }
await rpcClient.call("live"); // input omitted: live takes no client input
```

- With a schema, the handler receives the schema's output and the client sends the schema's input (so `z.string().transform(Number)` means the client sends a string).
- Without a schema, annotate the handler's parameter; `request`/`response` are removed from the client input. Anything else in that parameter (e.g. an optional `db`) becomes client input, so keep server-only values out of handler params.

Keeping server code out of the client:

- Always `import type` the server type. Enable `verbatimModuleSyntax` (or the `consistent-type-imports` lint rule) so an accidental value import fails instead of bundling the worker (sharp, wasm, ...) into the browser.
- The bundle is safe either way, but type-checking still follows the import into the server files. Keep `ioServer.ts` thin (it imports handlers only) and give handlers explicit return types, so the client's tsconfig doesn't have to resolve worker-only types.
- If the client tsconfig still can't resolve worker types, emit declarations from the worker project (`tsc --emitDeclarationOnly`) and `import type` from the generated `.d.ts`.

## Agent playbook (how to “act”)

- **Add a new HTTP RPC** (inferred contract): add `name: { schema?, handler }` to the server's `routes` (or a `.route("name", { ... })` to the chain); the client picks it up through `typeof server`.
- **Add a new HTTP RPC** (`Events` contract):
    - Add a new key to your `Events` type.
    - Register it via `server.on({ event: "...", schema?, handler })`.
    - Call it with `client.call("...", input)`.
- **Protect routes / share request logic**: write a `lixnetMiddleware(...)`, put it in the server's `use` option (all routes), `.use(...)` (later routes) or a route's `use`, and read what it adds from `ctx` in the handler. Don't repeat auth/session code in each handler.
- **Send Dates/Maps/BigInts**: set `serializer: lixnetJSON` on the server and every client (stream clients and both peers too), and give every route a schema.
- **Validate inputs**: always provide `schema` for anything exposed publicly. The schema's output type is checked against the event's input type, so a schema that drifts from `Events` is a compile error.
- **Set headers/cookies/status**: use `response.header(...)`, `response.cookie(...)`, `response.code(...)`.
- **Read request headers/cookies**: use `request.headers().get(...)` and `request.cookies().get(...)`.
- **Avoid breaking changes**:
    - Do not change existing event names or input shapes without coordinating with the client.
    - Keep the HTTP endpoint stable (`POST` JSON body `{ event, input }`).

## Package surface (exports)

From the package entrypoint:

- **Classes**
    - `LixnetServer`
    - `LixnetClient`
    - `LixnetPeer`, `LixnetPeerEvents`
    - `LixnetStreamServer`, `LixnetStreamClient`
    - `LixnetResponse`
- **Functions / values**
    - `lixnetMiddleware` (identity helper that types a standalone middleware)
    - `lixnetJSON` (built-in `LixnetSerializer`)
- **Types**
    - `LixnetMiddleware`, `LixnetMiddlewareOptions`, `LixnetMiddlewareResult`, `LixnetMiddlewareContext`, `LixnetNext`, `LixnetRouteUses`
    - `LixnetSerializer`
    - `LixnetServerInjections<Ctx>` (`request`, `response`, `ctx`)
    - `LixnetError` (class), `LIXNET_ERROR_STATUS`, `LixnetErrorCode`, `LixnetIssue`
    - `StandardSchemaV1`
    - `InferLixnetEvents`, `LixnetRoute`, `LixnetRoutes`, `LixnetRoutesOption` (inferred contract)
    - `LixnetFetch`, `LixnetClientOptions` (client `fetch` option)
    - `LixnetCaller`, `LixnetStreamCaller` (`client.caller`)
    - `LixnetStreamInjections`, `LixnetPeerInjections`, `LixnetPeerCallOptions`
    - `LixnetServerBaseOptions`, `LixnetCorsOptions`, `LXNCallArgs`, `LXNStreamEmitter`, `LXNStreamCallOptions`
    - `LXN_ServerClient_EventType`
    - `LXNServerHandler`
    - `FunctionInput`
    - `LXN_ServerClient_Request` (alias of `LixnetRequest`)
    - `LixnetRequest`, `LixnetCookies`, `LixnetHeaders`

## HTTP RPC: mental model

### The “events” type

Both the server and client are generic over an `Events` object type (`LXN_ServerClient_EventType` is just `object`).

Each key is an event name and each value is a **function type** describing the RPC signature:

- Input type is `FunctionInput<Events[K]>` (the function’s first parameter type).
- Output type is `Awaited<ReturnType<Events[K]>>`.

This is how Lixnet achieves end-to-end typing without codegen: you define an `Events` type in your app and use it for both server and client.

### Handler input shape (important)

Internally, the server calls the user’s handler with:

- **validated user input** (spread from `input`)
- plus injections:
    - `request: LixnetRequest` (a proxied Request)
    - `response: LixnetResponse` (the mutable accumulator)
    - `ctx`: what the route's middleware added (`{}` without middleware)
    - `stream` (stream servers only)

This is encoded in `src/lib/server.ts` as:

- `FunctionInput<Events[TName]> & LixnetServerInjections<Ctx>` (`{ request, response, ctx }`)

The injections win over input fields with the same name, so `ctx`, `request`, `response` (and `stream` on stream routes) are reserved input keys: a schema output or `Events` input using one is a compile error. If you ever change injection names/types, it’s a breaking change.

### Handler examples (common patterns)

#### Returning data vs “void”

A handler that returns `undefined`/`null` keeps whatever it staged with `response.data(...)`. If nothing was staged, the body is `{ "data": null }` without a serializer; with one, the client gets the exact value back (`undefined` stays `undefined`).

```ts
server.on({
    event: "noOp",
    handler: async ({ response }) => {
        response.code(202);
        // return undefined; // client gets null (or undefined with a serializer)
    },
});
```

#### Setting status codes

```ts
server.on({
    event: "createUser",
    schema: z.object({ email: z.string().email() }),
    handler: async ({ email, response }) => {
        response.code(201);
        return { id: "user_123", email };
    },
});
```

#### Cookies

```ts
server.on({
    event: "login",
    schema: z.object({ token: z.string() }),
    handler: async ({ token, request, response }) => {
        const existing = request.cookies().get("session")?.value;
        if (existing) response.deleteCookie("session", { path: "/" });
        response.cookie("session", token, {
            httpOnly: true,
            path: "/",
            sameSite: "lax",
        });
        return { ok: true as const };
    },
});
```

#### Headers (including append/delete)

```ts
server.on({
    event: "corsPing",
    handler: async ({ response }) => {
        response.header("access-control-allow-origin", "*");
        response.header("access-control-allow-methods", "POST, OPTIONS");
        return { ok: true as const };
    },
});
```

### Request flow

`LixnetServer.handle(request: Request)`:

1. Reads the body once as text (no `request.clone()`: cloning tees the body stream and halved throughput). The text is kept so handlers can still re-read the body.
2. Creates a `LixnetResponse` instance, which accumulates:
    - `data` or `error`
    - status code
    - staged headers to set/delete
    - staged cookies to set/delete
3. Parses JSON body and validates it’s an object shaped like:
    - `event` (required)
    - `input` (required; can be any JSON)
    - `serializer` (must name the server's serializer, or be absent/`null` when it has none)
4. Looks up the registered event handler by `event` name, then decodes `input` with the server's `serializer`, if any.
5. Wraps the `Request` into a `LixnetRequest` proxy via `wrapLixnetRequest(...)`, which serves `json()`, `text()`, `arrayBuffer()`, `bytes()`, `blob()`, `formData()`, `body`, `bodyUsed` and `clone()` from the already-read body:
    - `request.cookies()` gives a Next.js-like cookie API backed by the request snapshot plus staged response mutations.
    - `request.headers()` gives a Next.js-like headers API backed by the request snapshot plus staged response mutations.
6. Runs the route's middleware, if any, with the decoded but **unvalidated** input.
7. If a schema was provided at registration time, validates `input` through its Standard Schema interface (`schema["~standard"].validate(...)`; async refinements work). Zod 4, valibot, arktype and Effect Schema all qualify. This is the last step before the handler.
8. Calls the handler with:
    - validated input fields spread into the handler input object
    - `request` (the wrapped request), `response` (the same `LixnetResponse` used to build the final Response) and `ctx`
9. A non-`null`/non-`undefined` return value becomes `data`; otherwise data staged with `response.data(...)` is kept (see "Returning data vs void").
10. Returns `response.format()` which produces a real `Response`. If the data can't be encoded, the answer is `500 INTERNAL "Could not serialize the response"`. `handle()` always resolves to a `Response`.

### HTTP wire format (must stay stable)

Inbound:

```json
{ "event": "string", "input": {} }
```

With a `serializer` on the client, the body also carries `"serializer": "<name>"` and `input` (like `data` in responses) is in that serializer's format. Without one, the body is exactly the shape above.

With a `serializer` on the server, every success and error body below also ends with `"serializer": "<name>"` (the echo clients check). Without one, no `serializer` key is sent.

Outbound:

- Success:

```json
{ "data": {} }
```

- Error:

```json
{ "error": "string", "code": "STRING", "data": {}, "detail": "string" }
```

`code` is always present; `data` only when the error carries data; `detail` only with `exposeErrors`.

### Response formatting

Formatting is intentionally pluggable:

- `LixnetServer` accepts an optional `formatter` in its constructor.
- If not provided, it uses `getDefaultFormatter(defaultHeaders)` which:
    - Ensures JSON content type.
    - Applies staged header sets and deletes.
    - Converts staged cookie operations into one or more `Set-Cookie` headers.
    - Serializes response as:
        - `{ error, code, data?, detail? }` with status `responseCode || 500` when `.error(...)` was called.
        - `{ data }` with status `responseCode || 200` otherwise.
    - Encodes `data` (and error `data`) with the server's `serializer` and adds the `serializer` echo.
- A custom `formatter` sees raw values: `this.responseData` (`undefined` when nothing was staged) and `this.responseErrorData` are not encoded. Build bodies with the exported `lixnetDataBody(this)` / `lixnetErrorBody(this)` (they apply the serializer and add the `serializer` echo; hand-built bodies without the echo make clients with a serializer throw `BAD_RESPONSE`), and headers with `lixnetResponseHeaders(this, defaultHeaders, contentType)` (defaults + staged headers + cookies).

  ```ts
  import { LixnetServer, LixnetResponse, lixnetDataBody, lixnetErrorBody, lixnetResponseHeaders } from "lixnet";

  const defaultHeaders = { "x-powered-by": "lixnet" };

  new LixnetServer({
      defaultHeaders,
      formatter(this: LixnetResponse) {
          const headers = lixnetResponseHeaders(this, defaultHeaders, "application/json");
          headers.set("x-formatted", "yes");
          if (this.responseError) {
              return Response.json(lixnetErrorBody(this), { status: this.responseCode || 500, headers });
          }
          return Response.json(lixnetDataBody(this), { status: this.responseCode || 200, headers });
      },
  });
  ``` If a formatter throws, the server answers a bare `500 { "error": "Could not serialize the response", "code": "INTERNAL" }`.

Cookie values are written with `encodeURIComponent` (and decoded again by `request.cookies()`), so any string is safe to store. Cookie names must be RFC 6265 tokens and `path`/`domain` must not contain `;`, CR or LF; `response.cookie(...)` / `response.deleteCookie(...)` throw immediately otherwise, so the failure surfaces as a handler error instead of breaking response formatting.

### Errors (`LixnetError`)

Throw a `LixnetError` from a handler to send a specific error; the client throws it back with the same `code`, `status` and `data`:

```ts
import { LixnetError } from "lixnet";

// server
throw new LixnetError("UNAUTHORIZED", "Session expired");
throw new LixnetError("TOO_MANY_REQUESTS", "Slow down", { data: { retryAfter: 30 } });
throw new LixnetError("PLAN_LIMIT", "Upgrade your plan", { status: 402 }); // custom code

// client
try {
    await client.call("me");
} catch (e) {
    if (LixnetError.is(e) && e.code === "UNAUTHORIZED") redirect("/login");
}
```

- Built-in codes and their default statuses (`LIXNET_ERROR_STATUS`): `BAD_REQUEST` 400, `INVALID_INPUT` 400, `UNAUTHORIZED` 401, `FORBIDDEN` 403, `NOT_FOUND` 404, `CONFLICT` 409, `TOO_MANY_REQUESTS` 429, `INTERNAL` 500. Any other string works as a code (default status 400).
- `LixnetError.is(e)` is preferred over `instanceof`: it also works when two copies of Lixnet end up in one bundle.
- Every client error is a `LixnetError` (it extends `Error`, so `e.message` is unchanged), including non-Lixnet responses such as a proxy's HTML 502.
- For errors the caller is expected to handle as part of the result, returning a typed union (`{ ok: false, ... }`) is still the better fit; `LixnetError` is for cross-cutting cases (auth, permissions, rate limits, validation).
- `response.code(403); response.error("Forbidden")` still works; the code is derived from the status (`FORBIDDEN`), or pass one: `response.error("Forbidden", { code: "NO_ACCESS" })`.

Built-in errors (both servers, same messages as before plus a `code`):

| `error` | `code` | Status |
| --- | --- | --- |
| `"Invalid JSON"` | `BAD_REQUEST` | 400 |
| `"Invalid request body"` | `BAD_REQUEST` | 400 |
| `"Event not found"` (missing `event`) | `BAD_REQUEST` | 400 |
| `"Input not found"` | `BAD_REQUEST` | 400 |
| `"Event not found"` (unknown `event`) | `NOT_FOUND` | 404 |
| `"Invalid input"` (schema failure) | `INVALID_INPUT` | 400 |
| `"Origin not allowed"` (with `cors`) | `FORBIDDEN` | 403 |
| `"Invalid input encoding"` (`serializer` couldn't decode `input`) | `BAD_REQUEST` | 400 |
| `"This server uses the …"` / `"This server has no serializer, …"` | `BAD_REQUEST` | 400 |
| `"Handler error"` (handler or middleware threw a non-`LixnetError`) | `INTERNAL` | 500 |
| `"Could not serialize the response"` (output JSON/the serializer can't encode, e.g. circular) | `INTERNAL` | 500 |

Error `data` that can't be encoded is dropped and the error kept.

`INVALID_INPUT` always includes the validation issues, so forms can show errors per field:

```json
{
    "error": "Invalid input",
    "code": "INVALID_INPUT",
    "data": { "issues": [{ "path": ["email"], "message": "Invalid email address" }] }
}
```

Error responses always go through the formatter, so `defaultHeaders` and CORS headers are included. Keep the `error` strings stable; match on `code` in new code.

### Debugging errors

- `debugLog: true` logs every failed request through `logger` (default: `console.error`), including the event name and the underlying exception or validation error as `cause`.
- `exposeErrors: true` adds that error's message to the response as `{ error, detail }`. `LixnetClient` then throws a `LixnetError` with `cause: detail`. Keep it off in production: exception messages can leak internals.
- The `error` string itself never changes, so code matching on `"Handler error"` keeps working.

### CORS

When the RPC server is on another origin than the app (e.g. a Worker on `api.example.com`), pass `cors` instead of hand-writing CORS headers and an `OPTIONS` branch. Works on `LixnetServer` and `LixnetStreamServer`.

```ts
const server = new LixnetServer({
    cors: {
        origin: ["https://example.com", "http://localhost:3000"], // or "*", or (origin) => boolean
        credentials: true, // cookies; not allowed with origin "*"
        // maxAge: 7200,   // preflight cache in seconds (default 7200, Chrome's cap)
        // allowHeaders: ["Content-Type", "Authorization"], // default: whatever the browser asks for
        // exposeHeaders: ["X-Request-Id"],
    },
});

export default {
    async fetch(request: Request) {
        const url = new URL(request.url);
        if (url.pathname === "/rpc" && (request.method === "POST" || request.method === "OPTIONS")) {
            return server.handle(request);
        }
        return new Response("Not found", { status: 404 });
    },
};
```

- `OPTIONS` preflights get `204` with `Access-Control-Max-Age` (default 7200), so the browser preflights at most once per 2 hours per origin instead of before every call.
- Every response, errors included, gets `Access-Control-Allow-Origin` (the caller's origin, plus `Vary: Origin`) and `Access-Control-Allow-Credentials` when enabled.
- Requests whose `Origin` isn't allowed get `403 { "error": "Origin not allowed" }` without running the handler. Requests without an `Origin` header (server-to-server, SSR) are not CORS and pass through.

### Default headers

`LixnetServer` accepts `defaultHeaders` which are included in every formatted response (unless deleted later by the handler).

## Middleware

Optional. Middleware runs before a handler and can reject the call, add typed fields to the handler's `ctx`, set headers or cookies, or answer without running the handler. It works on `LixnetServer` and `LixnetStreamServer`.

```ts
import { LixnetError, LixnetServer, lixnetMiddleware, type LixnetMiddlewareOptions } from "lixnet";

const auth = lixnetMiddleware(async ({ request, next }) => {
    const user = await getUser(request.cookies().get("session")?.value);
    if (!user) throw new LixnetError("UNAUTHORIZED", "Sign in first");
    return next({ user }); // merged into ctx for everything after this
});

// Reads what `auth` added, so it annotates the ctx it needs.
const admin = lixnetMiddleware(async ({ ctx, next }: LixnetMiddlewareOptions<{ user: User }>) => {
    if (!ctx.user.isAdmin) throw new LixnetError("FORBIDDEN", "Admins only");
    return next();
});

const timing = lixnetMiddleware(async ({ event, response, next }) => {
    const start = Date.now();
    try {
        return await next(); // the rest of the chain: later middleware, validation, handler
    } finally {
        response.header("Server-Timing", `${event};dur=${Date.now() - start}`);
    }
});

export const server = new LixnetServer({ use: [timing] }) // every route
    .route("health", { handler: () => "ok" })
    .use(auth) // routes added after this line
    .route("me", { handler: ({ ctx }) => ctx.user }) // ctx.user is typed
    .route("ban", {
        schema: z.object({ id: z.string() }),
        use: [admin], // this route only, after the server's
        handler: ({ id }) => banUser(id),
    });
```

- **Where it applies:** the `use` constructor option covers every route. `.use(...)` covers only routes registered after it, so `health` above stays public. A route's own `use` (in `.route`, `on` or a `routes` entry) runs after the server's.
- **Order:** constructor `use` → `.use(...)` calls → the route's `use` → schema validation → handler. Middleware gets `{ request, response, event, input, ctx, next }`.
- **Middleware runs before validation.** `input` is deserialized but **not validated**: treat it as untrusted (transforms and coercions haven't run yet). An unauthenticated caller gets your `401`, not validation issues that reveal the input shape. A schema failure makes `next()` reject with an `INVALID_INPUT` `LixnetError`, so logging or error-mapping middleware can catch it.
- **Contract:** return `next()`'s result, throw (a `LixnetError` keeps its code and status), or return `{ output }` to answer without validation or the handler (for example from a cache). Call `next()` at most once and only while the middleware is running: after it returned or threw, `next()` rejects and the handler never runs. Calling `next()` twice or returning anything else answers `500 "Handler error"`. A `next()` you forget to await can't crash the process, but its error is lost, so always `return next()` or `return await next()`.
- **Typing:** keep the `.use(...)` result by chaining or reassigning it, because it returns a server whose `ctx` type includes what was added. With an `Events` contract, write `new LixnetServer<Events>().use(auth)` and the `on(...)` handlers see `ctx.user`.
- **Compile-time ctx checks:** what each middleware reads from `ctx` is checked everywhere (`use` option, `.use(...)`, a route's `use`, `routes` entries, `on`), in order. `use: [auth, admin]` and `.use(auth, admin)` compile; `[admin, auth]`, or `admin` with no `auth` before it, is an error on `admin`. Two limits: inline middleware (`use: [async ({ ctx, next }) => ...]`) gets `ctx: any` and isn't checked, so define it with `lixnetMiddleware` and `LixnetMiddlewareOptions<Ctx>`; and a list kept in a plain array variable is checked against the server's ctx only (write it inline or `as const` to get the in-order check).
- **Streams:** on `LixnetStreamServer`, middleware wraps the whole stream; see [HTTP streaming](#http-streaming-lixnetstreamserver--lixnetstreamclient).
- **Limitation:** in the `routes` option, a schema-less handler's parameter stays `any`. Add a schema, annotate the parameter (`LixnetServerInjections<{ user: User }>`), or use `.route(...)`.

Handlers always receive `ctx` (`{}` without middleware), next to `request` and `response`. Those names (and `stream` on stream routes) are **reserved**: a schema output or `Events` input with a `ctx`, `request`, `response` (or `stream`) key is a compile error, `Lixnet: input key "ctx" is reserved`. Rename the field, or `.transform()` it away (only the schema's output counts).

## Serialization

Optional. By default inputs and outputs are plain JSON, so a `Date` arrives as a string and `Map`, `Set` and `BigInt` don't survive. Give both sides a `serializer` to keep them:

```ts
import { LixnetClient, LixnetServer, lixnetJSON } from "lixnet";

const server = new LixnetServer({ serializer: lixnetJSON }).route("shift", {
    schema: z.object({ when: z.date() }), // the schema sees a real Date
    handler: ({ when }) => ({ next: new Date(when.getTime() + 86_400_000), tags: new Set(["a"]) }),
});

const client = new LixnetClient<typeof server>({ rpcUrl: "/rpc", serializer: lixnetJSON });
const { next, tags } = await client.caller.shift({ when: new Date() }); // Date, Set
```

- **`lixnetJSON`** keeps `Date` (also invalid dates), `Map`, `Set`, `BigInt`, `undefined`, `NaN`/`±Infinity`/`-0`, `RegExp`, `URL`, `Error` (`name` and `message` only, never the stack; arrives as an `Error` with that `name`), `ArrayBuffer`, `DataView` and every typed array (`Uint8Array`, `Int32Array`, `Float64Array`, `BigInt64Array`, ...; a `Buffer` arrives as a `Uint8Array`). Plain JSON passes through unchanged.
- **What it doesn't keep:** holes in sparse arrays arrive as `null` (like JSON), an object referenced twice arrives as two copies (circular values throw), class instances are sent the way `JSON.stringify` sends them (`toJSON(key)` included), and extremely deep values (around 10k levels) can overflow the stack.
- **Decoding is strict:** a malformed tagged value is a `400 BAD_REQUEST "Invalid input encoding"` on the server and a `BAD_RESPONSE` `LixnetError` on the client.
- **Don't mutate what `lixnetJSON.serialize` returns:** for speed it returns its input itself when it's plain JSON, and shares untouched parts otherwise. `lixnetJSON.deserialize` never mutates its input.
- **Any library works.** A serializer is `{ name, serialize, deserialize }`. For superjson: `{ name: "superjson", serialize: (v) => superjson.serialize(v), deserialize: (v) => superjson.deserialize(v as any) }`. Custom serializers always get `deserialize` called (the "skip decoding" shortcut below is `lixnetJSON`-only).
- **What it covers:** the input, the output (`response.data(...)` too), error `data` (`response.error(..., { data })` too), stream chunks (`LixnetStreamServer`/`LixnetStreamClient`) and WebSocket calls (`new LixnetPeer({ serializer })`, which both peers need).
- **Always give routes a schema when a serializer is on.** A schema-less route accepts whatever the caller encodes, so its handler can receive a `Map`, `RegExp` or `BigInt` where it expects a string.

### Mismatches fail loudly

The client sends its serializer's `name` in the request body, and a server with a serializer echoes `"serializer": "<name>"` in every JSON body and the first stream frame. Both sides check:

- A server with a serializer rejects requests naming another one, or none, with `400 BAD_REQUEST` (`This server uses the "lixnet-json" serializer; give the client the same \`serializer\``). A server without one rejects requests that name one. `"serializer": null` counts as none.
- A client with a serializer throws a `BAD_RESPONSE` `LixnetError` when a success body or the first stream frame doesn't echo the same name (`Server at <url> did not confirm the "lixnet-json" serializer — is it an older Lixnet or configured without \`serializer\`?`), or when data can't be decoded. Error responses are still thrown as themselves; their `data` is only decoded when the echo matched.

| client ↓ / server → | ≤ 1.6.0 | no serializer | serializer |
| --- | --- | --- | --- |
| ≤ 1.6.0 | ok | ok (same bytes) | `400 BAD_REQUEST` |
| no serializer | ok | ok | `400 BAD_REQUEST` |
| serializer | `BAD_RESPONSE` (the call still ran) | `400 BAD_REQUEST` | ok (same `name`; else `400`) |

Turn a serializer on in the server and its clients together. Plain clients (curl, other languages) can't call a server that has a serializer. `LixnetPeer` has **no** negotiation: a peer with another (or no) serializer gets tagged objects without an error, so configure both peers the same.

**Performance:** a plain 4.3 KB payload costs about 18% more with `lixnetJSON` than without a serializer on an in-process round trip (12.5 vs 10.5 µs on bun). Plain JSON is detected without allocating and sent as-is, and decoding is skipped when the body has no `"$t"` key. Payloads full of `Date`s or `Map`s cost more. Reproduce with `cd benchmarks && bun serializer.ts`.

### Middleware internals

- `LixnetServerBase.register` stores each entry with `middleware: [...serverMiddleware, ...entry.use]`, a snapshot taken at registration. That is why `.use(...)` only affects later routes.
- `LixnetServerBase.invoke` calls `callHandler` directly when the chain is empty (the fast path: validate, then call the handler; a sync schema adds no extra tick). Otherwise it calls `runMiddleware` (`src/lib/middleware.ts`) with `callHandler` as the chain's last step, so validation runs after every middleware and an `INVALID_INPUT` error rejects through their `next()`. The handler gets `{ ...validatedInput, request, response, ctx }` (plus `stream` on stream servers).
- `runMiddleware` builds `ctx` by merging each `next(add)` and tracks each middleware's `next()` (idle → called → returned). Misuse rejects with `Error("Lixnet middleware called next() more than once …")`, `"… after the middleware returned"` or `"Lixnet middleware must return the result of next() or { output }"`, which the server answers as `500 "Handler error"`. Every promise `next()` returns has a no-op `.catch`, so an un-awaited one is never an unhandled rejection.
- `LixnetStreamServer.register` wraps each handler (`streamed`) so its output is sent inside the chain's last step; that's how `next()` spans the whole stream.
- Types: `TUse` (server middleware tuple) and `TUses` (the `routes` option's per-route `use`) are class generics. `LixnetMiddlewareContext<TUse>` intersects what each middleware adds, read from the phantom `"~ctx"` on `LixnetMiddlewareResult`. `LixnetCheckMiddleware`/`LixnetUseCheck` (in `middleware.ts`) do the in-order ctx check; `LixnetReservedInputCheck` (in `types.ts`) the reserved keys.

### Serialization internals

- `serializer.name` travels in the request body: `{ event, input, serializer }`. `parse()` compares it with the server's serializer before looking up the event (`null` counts as absent), then calls `deserialize(input)` (`400 "Invalid input encoding"` on failure). Validation happens later, in `invoke`.
- Every body and frame is built in `src/lib/util/getDefaultFormatter.ts` (`dataBody`, `errorBody`, `dataJSON`, `errorJSON`, `streamFrame`, `errorFrame`), the only place the serializer is applied and the echo added. `LixnetResponse` carries `serializer` and `serializerEchoed` (flipped after the first stream frame). Handlers, middleware and `stageFailure` stage raw values. `dataBody`, `errorBody` and `buildResponseHeaders` are exported as `lixnetDataBody`, `lixnetErrorBody` and `lixnetResponseHeaders` (type `LixnetErrorBody`) for custom formatters.
- On the client, `src/lib/error.ts` has `decodeResponse` (any decode failure → `BAD_RESPONSE`), `serializerMismatch` and `errorFromBody`. Both clients read the body as text, then `JSON.parse`.
- `lixnetJSON.deserialize["~received"](text)` is an internal fast path: it decodes fresh `JSON.parse` output in place, or not at all when the text has no `"$t"` key. It hangs off lixnetJSON's own `deserialize`, so `{ ...lixnetJSON, deserialize: custom }` doesn't inherit it and custom serializers always get `deserialize` called.
- `LixnetPeer` has no negotiation: it encodes the call `data` and the callback `data`, and decodes them on receipt.

## HTTP Client: mental model

`LixnetClient` is a minimal fetch wrapper:

- Constructed with `{ rpcUrl, fetch?, serializer? }`. `serializer` must match the server's (see "Serialization"). `fetch` is any `(url, init) => Promise<Response>` (default: the global `fetch`, looked up per call and called unbound so native fetches don't throw "Illegal invocation"). Use `fetch: (url, init) => server.handle(new Request(url, init))` for in-process tests/SSR.
- `call(event, input, options?)` sends:
    - method `POST`
    - JSON body `{ event, input }`
    - header `Content-Type: application/json`
    - accepts user-provided `RequestInit` `options` (credentials, mode, signal, ...); `headers` are merged with the default `Content-Type`, and `method`/`body` are always set by Lixnet
- `client.caller` is a Proxy with one typed function per event (`caller.greet(input, options)` is `call("greet", input, options)`). Functions are cached per name, destructuring works, and `then`/symbols read as `undefined` so it isn't treated as a thenable. `LixnetStreamClient.caller` does the same with stream options.
- Expects JSON response shaped like:
    - `{ error: string }` OR `{ data: any }` (read as text, then `JSON.parse`)
- Throws a `LixnetError` (with `code`, `status`, `data`) when `error` exists, otherwise returns `data` (deserialized with the client's `serializer`, if any).
- With a `serializer`, throws `BAD_RESPONSE` when the body doesn't echo the same `serializer` name or `data` can't be decoded (see "Mismatches fail loudly"). Error bodies are thrown as themselves; their `data` is decoded only when the echo matched.

Notes:

- There is no built-in retry or timeout (pass `signal` in `options`, or wrap `fetch`). Streaming is `LixnetStreamClient`.
- If you add additional fields to the server response, keep `{ error }` / `{ data }` stable.

### Client examples

#### Absolute vs relative `rpcUrl`

- In browsers, `"/rpc"` targets the current origin.
- In server-side scripts, prefer a full URL like `"http://localhost:3000/rpc"`.

```ts
const browserClient = new LixnetClient<Events>({ rpcUrl: "/rpc" });
const nodeClient = new LixnetClient<Events>({
    rpcUrl: "http://localhost:3000/rpc",
});
```

#### Error handling

`client.call(...)` throws a `LixnetError` when the server responds with `{ error }`.

```ts
try {
    await client.call("greet", { name: "" });
} catch (e) {
    // LixnetError "Invalid input", code INVALID_INPUT, data.issues (when the schema fails)
    if (LixnetError.is(e) && e.code === "INVALID_INPUT") console.error(e.data);
}
```

## Request/Response helpers

### `LixnetResponse`

`LixnetResponse` is a mutable accumulator used during request handling:

- `.data(...)` sets the payload (raw; encoded with the server's serializer when the body is built).
- `.error(...)` sets an error string (and toggles formatted shape to `{ error }`); `.error(msg, { code, data })` sets the code and `data` (also encoded).
- `.code(...)` sets the status code used by the formatter.
- `.header(...)`, `.deleteHeader(...)`, `.headers(...)` stage header operations.
- `.cookie(...)`, `.deleteCookie(...)` stage cookie operations.
- `.format()` produces a `Response` (by calling the configured formatter).

### `LixnetRequest` / `wrapLixnetRequest`

`wrapLixnetRequest(...)` returns a `Proxy` over the `Request` which:

- Adds `cookies()` returning `LixnetCookies`.
- Adds `headers()` returning `LixnetHeaders`.

Both wrappers are “read from request snapshot, write into response staging”:

- Reading comes from the inbound request's headers directly (they're immutable; no copy is made). `cookies()`/`headers()` are created once per request on first use.
- Writing uses callbacks that call into `LixnetResponse` staging stores.

This emulates the ergonomic parts of Next.js’ server runtime without importing Next.js.

## HTTP streaming (`LixnetStreamServer` / `LixnetStreamClient`)

Same request shape and error handling as `LixnetServer`, but the handler gets a `stream` injection and the response is NDJSON (`application/x-ndjson`), one frame per line.

```ts
streamServer.on({
    event: "generate",
    schema: z.object({ prompt: z.string() }),
    handler: async ({ prompt, stream, response }) => {
        response.cookie("seen", "1"); // fine: nothing emitted yet
        for await (const token of llm(prompt, { signal: stream.signal })) {
            stream.emit(token);
        }
    },
});

await streamClient.call("generate", { prompt: "hi" }, { onStreamChunk: (t) => print(t) });
```

- The response (status, headers, cookies) is sent with the first chunk, or when the handler (and middleware) finish. Set them before the first chunk: later changes are ignored, and with `debugLog` one warning per request is logged (`response.header() after the first chunk has no effect: headers are already sent (event "generate")`).
- **Output rule** (a handler's return value, or a middleware's `{ output }`): an async iterable or a generator (sync or async) is streamed, one chunk per value; `undefined` sends nothing; anything else (arrays, objects, strings) is sent as **one** chunk. A generator's `return` value isn't sent. `stream.emit(...)` chunks are sent as emitted; if an emit-style handler also returns a value, that value is one more chunk.
- **Middleware wraps the whole stream:** `next()` resolves after the last chunk, with `output` = the generator's `return` value (or the returned value itself), and rejects if the handler or generator throws, even mid-stream. So try/catch, logging and timing middleware see the full stream. A middleware that catches and returns `{ output }` after chunks were sent appends it as more chunks.
- An error before the first chunk (a middleware's `401`, `INVALID_INPUT`, a handler throw) gets a normal JSON error response with its status, same as `LixnetServer`.
- An error after the first chunk ends the stream with an error frame (`{ "error": "Handler error", "code": "INTERNAL" }`, plus `detail` with `exposeErrors`). A chunk that can't be encoded does the same (`"Could not serialize the response"`).
- When the client disconnects, `stream.signal` aborts, `emit` becomes a no-op, a generator is closed at its next `yield` (its `finally` runs) and `next()` resolves at once with `output: undefined`. An emit-style handler keeps running unless it watches `stream.signal`.
- Handlers are called as plain functions (no `this`).
- `LixnetStreamClient.call(...)` resolves when the stream ends and throws on non-2xx responses or error frames. With a `serializer`, it throws `BAD_RESPONSE` if the first frame doesn't echo the same name or a chunk can't be decoded.

Inferred stream routes work like `LixnetServer`'s (`routes` option or `.route(...)`, client typed with `typeof streamServer`). The client's chunk type comes from:

- a generator handler: whatever it yields (`async function* ({ prompt }) { yield token }`). Each yielded value is emitted; iteration stops if the client disconnects. Sync generators work too; other returned values (e.g. arrays) are sent as one chunk.
- `stream.emit(...)`: the annotated `stream: LXNStreamEmitter<T>` parameter, else `unknown`.

```ts
const streamServer = new LixnetStreamServer().route("generate", {
    schema: z.object({ prompt: z.string() }),
    handler: async function* ({ prompt, stream }) {
        for await (const token of llm(prompt, { signal: stream.signal })) yield token;
    },
});
```

Frames:

```json
{ "stream": true, "data": {}, "serializer": "lixnet-json" }
{ "stream": true, "data": {} }
{ "error": "string", "code": "INTERNAL", "data": {}, "detail": "string" }
```

Only the first frame (data or error) carries `serializer`, and only when the server has one. On error frames, `data` and `detail` are optional, as in HTTP error bodies.

## WebSocket peer: mental model

`LixnetPeer<ThisToThereEvents, ThereToThisEvents, SocketType>` provides:

- **Outgoing calls**: `peer.call(event, input, { callback? })`
    - Sends `{ event, data, rf? }` over the socket (JSON string).
    - If `callback` is provided, it stores it in `rb` keyed by a generated id (`rf`), and expects the remote to reply with `{ rb: <id>, data: <result> }`.
- **Incoming handlers**: `peer.on(event, handler)`
    - Stores handler functions in `eventHandlers`.
- **Inbound dispatch**: `peer.handle({ data, socket })`
    - Accepts incoming `data` (typically `event.data` from a WS message).
    - Supports:
        - Normal events: JSON string → `{ event, data, rf? }`
        - Callback responses: `{ rb, data }`
        - Chunked transmissions (see below)

### WebSocket wire formats (must stay stable)

Normal outbound event (no callback):

```json
{ "event": "name", "data": {} }
```

Normal outbound event (with callback id):

```json
{ "event": "name", "data": {}, "rf": "LXN-..." }
```

Callback response:

```json
{ "rb": "LXN-...", "data": {} }
```

## WebSocket inferred events (`LixnetPeerEvents`)

Like `routes` on `LixnetServer`, each side can define the events it handles as a `LixnetPeerEvents` object and let the other side infer everything with `import type`. Each events object only describes its own side, so both sides can import each other's types without a circular type (two peers typed directly from `typeof` each other would be).

```ts
// server/events.ts
import { z } from "zod";
import { LixnetPeerEvents } from "lixnet";

export const serverEvents = new LixnetPeerEvents({
    routes: {
        hello: {
            schema: z.object({ name: z.string() }),
            handler: ({ name, socket }) => `Hello ${name}`,
        },
    },
}).route("add", { handler: ({ a, b }: { a: number; b: number }) => a + b });

// client/events.ts
export const clientEvents = new LixnetPeerEvents().route("notify", {
    handler: ({ message }: { message: string }) => console.log(message),
});

// server/socket.ts
import type { clientEvents } from "../client/events";
const peer = new LixnetPeer<typeof clientEvents>({ events: serverEvents });
peer.call("notify", { message: "hi" });

// client/socket.ts
import type { serverEvents } from "../server/events";
const peer = new LixnetPeer<typeof serverEvents>({ events: clientEvents });
peer.call("hello", { name: "World" }, { callback: (greeting) => greeting /* string */ });
```

- `events` is an alias of `routes`, and `.route(...)` chains, exactly like `LixnetServer`. Handlers get `socket` next to their input.
- With a schema, invalid input never reaches the handler; if the caller passed a `callback`, its `onError` gets a `LixnetError` with code `INVALID_INPUT`.
- A handler can't use the other side's types through its events object (that would bring the cycle back). Return a value for callbacks, or call the other side from the file that creates the peer.
- `LixnetPeer<ThisToThere, ThereToThis>` with `on(...)` keeps working.

Callback error frame (sent instead of a result when a `LixnetPeerEvents` schema rejects the input; older peers see it as a callback with `undefined`):

```json
{ "rb": "LXN-...", "error": { "error": "Invalid input", "code": "INVALID_INPUT", "data": { "issues": [] } } }
```

An omitted `call` input is sent as `{}`.

## WebSockets: complete example (`LixnetPeer`)

Define two contracts:

- `ThisToThereEvents`: what _this_ side can send
- `ThereToThisEvents`: what _this_ side can receive/handle

### Server-side example (Bun WebSocket)

```ts
import { LixnetPeer } from "lixnet";

type ServerToClient = {
    notify: (input: { message: string }) => void;
};

type ClientToServer = {
    ping: (input: { t: number }) => Promise<{ ok: true }>;
};

const peer = new LixnetPeer<ServerToClient, ClientToServer>();

peer.on("ping", async ({ t, socket }) => {
    // socket is whatever you pass into peer.handle(...)
    return { ok: true };
});

// Example wiring: you must set the socket and forward messages into peer.handle(...)
peer.setSocket(ws);
ws.addEventListener("message", (event) => {
    peer.handle({ data: event.data, socket: ws });
});
```

### Client-side example (browser WebSocket)

```ts
import { LixnetPeer } from "lixnet";

type ClientToServer = {
    ping: (input: { t: number }) => Promise<{ ok: true }>;
};

type ServerToClient = {
    notify: (input: { message: string }) => void;
};

const ws = new WebSocket("ws://localhost:3000/ws");
const peer = new LixnetPeer<ClientToServer, ServerToClient>();

peer.setSocket(ws);
ws.addEventListener("message", (event) => {
    peer.handle({ data: event.data, socket: ws });
});

peer.on("notify", ({ message }) => {
    console.log("notify:", message);
});

await peer.call(
    "ping",
    { t: Date.now() },
    {
        callback: (result) => {
            console.log("pong:", result.ok);
        },
    },
);
```

### Chunking / large payload transmissions

If `transmissionLimit !== -1` and the outgoing JSON would exceed the limit, `call(...)` switches to a chunked protocol:

1. Sender emits a “starter” message `{ tId, event, chunkCount, rf? }`.
2. Receiver stores an entry in `transmissions[tId]` and replies `{ launch: true, tId }`.
3. Sender then sends chunk messages as strings shaped like:
    - `"${tId}.${chunkIndex}.${chunkPayload}"`
4. Receiver collects chunks, assembles them in order, parses JSON, then dispatches to the registered handler.

There is a basic “abandoned transmission” / “slow transmission abuse” cleanup mechanism via `transmissionSecurityCheck`.

If you touch this protocol, keep it backwards compatible or bump major version (it’s wire-level behavior).

### Chunking protocol details

- **Starter** (JSON string):
    - `{ tId: "LXN-...", event: "name", chunkCount: number, rf?: "LXN-..." }`
- **Launch** (JSON string):
    - `{ launch: true, tId: "LXN-..." }`
- **Chunk** (raw string, not JSON; ids are prefixed `LXN-`, see `src/lib/vars.ts`):
    - `"LXN-....<dot><chunkIndex>.<chunkData>"`

Security/cleanup notes:

- Receiver schedules `transmissionSecurityCheck` after 30s on starter receipt.
- Starters with `chunkCount` above `transmissionChunksLimit` (default 20) or chunks with an out-of-range index are ignored; the sender throws if its payload needs more chunks than its own limit.
- The check prunes:
    - abandoned transmissions (no chunks or last chunk > 30s ago)
    - very slow transmissions (estimated completion > 5 minutes)

## How to extend safely

- **Adding new features**:
    - Prefer additive changes (new fields) over changing existing shapes/strings.
    - Keep `LixnetServer.handle(...)` accepting `{ event, input }` unchanged.
    - Keep `LixnetClient.call(...)` returning `data` and throwing on `error`.
- **Changing cookie/header behavior**:
    - Be careful: `wrapLixnetRequest` merges staged response headers/cookies into the read APIs; this is relied upon for “read your writes” inside a handler.
    - Ensure header delete semantics remain case-insensitive (uses `toLowerCase()`).
- **Changing formatter**:
    - Default formatter must remain usable in any Fetch-compatible runtime (Node/Next/Bun/Workers).
    - Preserve multiple `Set-Cookie` support (uses `headers.append`).
- **Versioning**:
    - Wire protocol changes (HTTP response shape, WS messages/chunking) should be treated as breaking.

## Where to look first

- `src/lib/server.ts`: HTTP RPC, `.route(...)`, request/response injection.
- `src/lib/streamserver.ts`: NDJSON streaming, the stream output rule, middleware around the whole stream.
- `src/lib/serverbase.ts`: shared parsing, serializer negotiation, Standard Schema validation, middleware invocation, CORS, error staging.
- `src/lib/middleware.ts`: middleware types, `lixnetMiddleware`, `runMiddleware`.
- `src/lib/serializer.ts`: `LixnetSerializer` and `lixnetJSON`.
- `src/lib/util/request.ts`: request wrappers (cookies/headers), and the `wrapLixnetRequest` proxy.
- `src/lib/util/response.ts`: response accumulator.
- `src/lib/util/getDefaultFormatter.ts`: every wire body and stream frame (serializer applied and echoed here), headers/cookies.
- `src/lib/client.ts`: HTTP client.
- `src/lib/peer.ts`: WebSocket peer + chunking protocol.
