// Middleware and reserved-key types: route `use`, constructor `use`, `.use(...)`, `on`, both servers.
// Types: bunx tsc --noEmit --strict --skipLibCheck --module esnext --moduleResolution bundler --target esnext --verbatimModuleSyntax tests/middleware-types.ts
// Runtime: bun tests/middleware-types.ts
import { z } from "zod";
import {
    LixnetServer,
    LixnetStreamServer,
    lixnetMiddleware,
    type LixnetMiddlewareOptions,
} from "../src/exports";

const auth = lixnetMiddleware(async ({ next }) => next({ user: { id: "u1" } }));
// Needs ctx.user, which only `auth` provides.
const admin = lixnetMiddleware(async ({ ctx, next }: LixnetMiddlewareOptions<{ user: { id: string } }>) =>
    next({ isAdmin: ctx.user.id === "u1" })
);
const timing = lixnetMiddleware(async ({ next }) => next());

function types() {
    // --- LixnetServer: route `use` ---
    const s = new LixnetServer();
    s.route("a", { use: [auth], handler: ({ ctx }) => ctx.user.id });
    // Accumulates: admin may read what auth (earlier in the same list) adds.
    s.route("b", { use: [auth, admin], handler: ({ ctx }) => ({ id: ctx.user.id, admin: ctx.isAdmin }) });
    s.route("c", { schema: z.object({ n: z.number() }), use: [timing, auth, admin], handler: ({ n, ctx }) => n && ctx.isAdmin });
    // Inline middleware still compiles (its ctx is untyped).
    s.route("d", { use: [auth, async ({ next }) => next({ tag: "t" })], handler: ({ ctx }) => ctx.tag });
    // @ts-expect-error admin needs ctx.user, nothing provides it
    s.route("e", { use: [admin], handler: () => 1 });
    // @ts-expect-error order matters: auth runs after admin
    s.route("f", { use: [admin, auth], handler: () => 1 });
    // @ts-expect-error with a schema too
    s.route("g", { schema: z.object({}), use: [admin], handler: () => 1 });

    // Server ctx from `.use(...)` satisfies route middleware.
    const authed = new LixnetServer().use(auth);
    authed.route("h", { use: [admin], handler: ({ ctx }) => ctx.isAdmin });
    // `.use(a, b)` accumulates too.
    new LixnetServer().use(auth, admin).route("i", { handler: ({ ctx }) => ctx.isAdmin });
    // @ts-expect-error admin before auth
    new LixnetServer().use(admin, auth);

    // --- LixnetServer: constructor `use` and `routes` entries ---
    new LixnetServer({ use: [auth, admin] }).route("j", { handler: ({ ctx }) => ctx.isAdmin });
    // @ts-expect-error the constructor's use starts from an empty ctx
    new LixnetServer({ use: [admin] });
    new LixnetServer({
        use: [auth],
        routes: { k: { schema: z.object({}), use: [admin], handler: ({ ctx }) => ctx.isAdmin } },
    });
    // @ts-expect-error routes entry: admin needs ctx.user
    new LixnetServer({ routes: { l: { use: [admin], handler: () => 1 } } });

    // --- LixnetServer: `on` with an Events contract ---
    type Events = { whoami: () => string };
    new LixnetServer<Events>().on({ event: "whoami", use: [auth, admin], handler: ({ ctx }) => String(ctx.isAdmin) });
    new LixnetServer<Events>().use(auth).on({ event: "whoami", use: [admin], handler: ({ ctx }) => ctx.user.id });
    // @ts-expect-error on: admin needs ctx.user
    new LixnetServer<Events>().on({ event: "whoami", use: [admin], handler: () => "x" });

    // --- LixnetStreamServer ---
    const ss = new LixnetStreamServer();
    ss.route("a", { use: [auth, admin], handler: async function* ({ ctx }) { yield ctx.isAdmin; } });
    ss.use(auth).route("b", { use: [admin], handler: async function* ({ ctx }) { yield ctx.user.id; } });
    // @ts-expect-error stream route: admin needs ctx.user
    ss.route("c", { use: [admin], handler: async function* () {} });
    // @ts-expect-error stream constructor use
    new LixnetStreamServer({ use: [admin] });
    // @ts-expect-error stream routes entry
    new LixnetStreamServer({ routes: { d: { use: [admin], handler: async function* () {} } } });
    // @ts-expect-error stream .use order
    new LixnetStreamServer().use(admin, auth);
    type StreamEvents = { ticks: () => number };
    new LixnetStreamServer<StreamEvents>().on({ event: "ticks", use: [auth, admin], handler: ({ ctx }) => ctx.isAdmin });
    // @ts-expect-error stream on: admin needs ctx.user
    new LixnetStreamServer<StreamEvents>().on({ event: "ticks", use: [admin], handler: () => 1 });

    // --- Reserved input keys ---
    // @ts-expect-error schema output has "ctx"
    s.route("r1", { schema: z.object({ ctx: z.string() }), handler: () => 1 });
    // @ts-expect-error "request"
    s.route("r2", { schema: z.object({ request: z.string() }), handler: () => 1 });
    // @ts-expect-error "response"
    s.route("r3", { schema: z.object({ response: z.string() }), handler: () => 1 });
    // Only the output counts: a transform that drops the key is fine.
    s.route("r4", { schema: z.object({ ctx: z.string() }).transform(({ ctx }) => ({ c: ctx })), handler: ({ c }) => c });
    // `stream` is reserved on stream routes only.
    s.route("r5", { schema: z.object({ stream: z.string() }), handler: ({ stream }) => stream });
    // @ts-expect-error stream route: "stream"
    ss.route("r6", { schema: z.object({ stream: z.string() }), handler: async function* () {} });
    // @ts-expect-error stream route: "ctx"
    ss.route("r7", { schema: z.object({ ctx: z.string() }), handler: async function* () {} });
    // @ts-expect-error routes option schema
    new LixnetServer({ routes: { r8: { schema: z.object({ ctx: z.string() }), handler: () => 1 } } });
    // @ts-expect-error stream routes option schema
    new LixnetStreamServer({ routes: { r9: { schema: z.object({ stream: z.string() }), handler: async function* () {} } } });

    // Events contracts: the contract's input can't use a reserved key either.
    type Bad = { bad: (input: { ctx: string }) => string; good: (input: { n: number }) => string };
    const contract = new LixnetServer<Bad>();
    contract.on({ event: "good", handler: ({ n }) => String(n) });
    // @ts-expect-error contract input has "ctx"
    contract.on({ event: "bad", handler: () => "x" });
    // @ts-expect-error array form too
    contract.on([{ event: "bad", handler: () => "x" }]);
    type BadStream = { s: (input: { stream: number }) => number };
    // @ts-expect-error stream contract input has "stream"
    new LixnetStreamServer<BadStream>().on({ event: "s", handler: () => 1 });
}
types;

console.log("middleware-types: all checks passed");
