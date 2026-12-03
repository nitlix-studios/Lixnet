// Middleware: server-wide `use`, `.use(...)`, per-route `use`, typed `ctx`.
// Types: bunx tsc --noEmit --strict --skipLibCheck --module esnext --moduleResolution bundler --target esnext --verbatimModuleSyntax tests/middleware.ts
// Runtime: bun tests/middleware.ts
import { z } from "zod";
import {
    LixnetClient,
    LixnetError,
    LixnetServer,
    LixnetStreamClient,
    LixnetStreamServer,
    lixnetMiddleware,
    type LixnetMiddlewareOptions,
} from "../src/exports";

function assert(condition: unknown, message: string): asserts condition {
    if (!condition) throw new Error(`FAILED: ${message}`);
}

const order: string[] = [];

const timing = lixnetMiddleware(async ({ event, response, next }) => {
    order.push(`timing:${event}`);
    const result = await next();
    response.header("x-handled", event);
    return result;
});

const auth = lixnetMiddleware(async ({ request, next }) => {
    const token = request.headers().get("authorization");
    if (token !== "secret") throw new LixnetError("UNAUTHORIZED", "Sign in first");
    order.push("auth");
    return next({ user: { id: "u1", name: "Ada" } });
});

// Reads context from an earlier middleware.
const admin = lixnetMiddleware(async ({ ctx, next }: LixnetMiddlewareOptions<{ user: { id: string } }>) => {
    if (ctx.user.id !== "u1") throw new LixnetError("FORBIDDEN");
    return next({ isAdmin: true as const });
});

const cache = lixnetMiddleware(async ({ input, next }) => {
    if ((input as { n: number }).n === 0) return { output: "cached" };
    return next();
});

const server = new LixnetServer({
    use: [timing],
    routes: {
        // Server ctx from `use` is empty: timing adds nothing.
        open: { handler: () => "open" },
        guarded: {
            schema: z.object({ msg: z.string() }),
            use: [auth],
            handler: ({ msg, ctx }) => `${ctx.user.name}: ${msg}`,
        },
    },
})
    .route("public", { schema: z.object({ n: z.number() }), use: [cache], handler: ({ n }) => n * 2 })
    .use(auth)
    .route("me", { handler: ({ ctx }) => ctx.user })
    .route("adminOnly", { use: [admin], handler: ({ ctx }) => ({ id: ctx.user.id, admin: ctx.isAdmin }) })
    .route("inline", {
        use: [async ({ ctx, next }) => next({ greeting: `hi ${ctx.user.name}` })],
        handler: ({ ctx }) => ctx.greeting,
    })
    .route("twice", { use: [async ({ next }) => { await next(); return next(); }], handler: () => 1 })
    .route("noReturn", { use: [async ({ next }) => { await next(); return undefined as any; }], handler: () => 1 });

// Type checks
async function types() {
    const s = new LixnetServer().use(auth);
    s.route("x", {
        handler: ({ ctx }) => {
            const id: string = ctx.user.id;
            // @ts-expect-error not added by any middleware
            ctx.nope;
            return id;
        },
    });
    new LixnetServer().route("y", {
        // @ts-expect-error no middleware, so no user
        handler: ({ ctx }) => ctx.user,
    });
    new LixnetServer({
        routes: {
            // ctx is typed for routes with a schema (a schema-less handler here is `any` unless annotated).
            z: {
                schema: z.object({}),
                use: [auth],
                handler: ({ ctx }) => ctx.user.id,
            },
            w: {
                schema: z.object({}),
                // @ts-expect-error only z has auth
                handler: ({ ctx }) => ctx.user.id,
            },
        },
    });
    // @ts-expect-error admin needs ctx.user, which this server doesn't have
    new LixnetServer().use(admin);

    // Events contract: chain .use(...) and the on() handlers see its ctx.
    type Events = { whoami: () => string };
    const contract = new LixnetServer<Events>().use(auth);
    contract.on({ event: "whoami", handler: ({ ctx }) => ctx.user.name });
    contract.on({ event: "whoami", use: [admin], handler: ({ ctx }) => String(ctx.isAdmin) });

    const c = new LixnetClient<typeof server>({ rpcUrl: "/rpc" }).caller;
    const me: { id: string; name: string } = await c.me();
    const g: string = await c.guarded({ msg: "x" });
    return [me, g];
}
types;

const fetcher = (headers: Record<string, string>) => (url: string, init: RequestInit) =>
    server.handle(new Request(url, { ...init, headers: { ...(init.headers as any), ...headers } }));
const anon = new LixnetClient<typeof server>({ rpcUrl: "http://local/rpc", fetch: fetcher({}) }).caller;
const authed = new LixnetClient<typeof server>({
    rpcUrl: "http://local/rpc",
    fetch: fetcher({ authorization: "secret" }),
}).caller;

assert((await anon.open()) === "open", "open route runs with server middleware");
assert(order.join() === "timing:open", "timing ran first");

const unauthorized = await anon.me().catch((e) => e);
assert(LixnetError.is(unauthorized) && unauthorized.code === "UNAUTHORIZED", "auth rejects");

assert((await anon.public({ n: 2 })) === 4, "public route skips later .use(auth)");
assert((await anon.public({ n: 0 })) === "cached" as unknown, "middleware can answer with { output }");

order.length = 0;
const me = await authed.me();
assert(me.name === "Ada", "ctx.user reaches the handler");
assert(order.join() === "timing:me,auth", "server middleware runs in registration order");

assert((await authed.guarded({ msg: "hey" })) === "Ada: hey", "routes option per-route use");
const guardedBad = await authed.guarded({ msg: 1 as any }).catch((e) => e);
assert(guardedBad.code === "INVALID_INPUT", "invalid input still rejected after auth middleware");

const adminResult = await authed.adminOnly();
assert(adminResult.admin === true && adminResult.id === "u1", "chained context");
assert((await authed.inline()) === "hi Ada", "inline route middleware");

const twice = await authed.twice().catch((e) => e);
assert(twice.code === "INTERNAL", "next() twice is an error");
const noReturn = await authed.noReturn().catch((e) => e);
assert(noReturn.code === "INTERNAL", "middleware must return next()'s result");

const header = await server.handle(
    new Request("http://local/rpc", {
        method: "POST",
        body: JSON.stringify({ event: "open", input: {} }),
    })
);
assert(header.headers.get("x-handled") === "open", "middleware can set headers after next()");

// Stream server
const streamServer = new LixnetStreamServer()
    .use(auth)
    .route("count", {
        handler: async function* ({ to, ctx }: { to: number } & { ctx: { user: { name: string } } }) {
            for (let i = 1; i <= to; i++) yield `${ctx.user.name}${i}`;
        },
    });
const streamCaller = (headers: Record<string, string>) =>
    new LixnetStreamClient<typeof streamServer>({
        rpcUrl: "http://local/stream",
        fetch: (url, init) =>
            streamServer.handle(new Request(url, { ...init, headers: { ...(init.headers as any), ...headers } })),
    }).caller;
const chunks: string[] = [];
await streamCaller({ authorization: "secret" }).count({ to: 2 }, { onStreamChunk: (c) => chunks.push(c) });
assert(chunks.join() === "Ada1,Ada2", "stream middleware ctx");
const streamDenied = await streamCaller({}).count({ to: 1 }).catch((e) => e);
assert(streamDenied.code === "UNAUTHORIZED", "stream middleware rejects before streaming");

console.log("middleware: all checks passed");
