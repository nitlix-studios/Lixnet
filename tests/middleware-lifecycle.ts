// Middleware `next()` lifecycle: idle -> called -> returned.
// Types: bunx tsc --noEmit --strict --skipLibCheck --module esnext --moduleResolution bundler --target esnext --verbatimModuleSyntax tests/middleware-lifecycle.ts
// Runtime: bun tests/middleware-lifecycle.ts
import { LixnetError, LixnetServer, lixnetMiddleware, type LixnetNext } from "../src/exports";

function assert(condition: unknown, message: string): asserts condition {
    if (!condition) throw new Error(`FAILED: ${message}`);
}

const unhandled: unknown[] = [];
process.on("unhandledRejection", (reason) => unhandled.push(reason));

const tick = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms));
const call = (server: LixnetServer<any>, event: string) =>
    server.handle(new Request("http://x/rpc", { method: "POST", body: JSON.stringify({ event, input: {} }) }));

const addA = lixnetMiddleware(async ({ next }) => next({ a: 1 }));
const addB = lixnetMiddleware(async ({ next }) => next({ b: 2 }));

let handlerRuns = 0;
let lateNext: LixnetNext | undefined;
let thrownNext: LixnetNext | undefined;
let mappedSeen = false;

const server = new LixnetServer()
    // Short-circuits, keeps next() for later.
    .route("late", {
        use: [
            async ({ next }) => {
                lateNext = next;
                return { output: "short" };
            },
        ],
        handler: () => ++handlerRuns,
    })
    // Throws, keeps next() for later.
    .route("thrown", {
        use: [
            async ({ next }) => {
                thrownNext = next;
                throw new LixnetError("FORBIDDEN");
            },
        ],
        handler: () => ++handlerRuns,
    })
    // Fire-and-forget next() with a handler that throws.
    .route("fireForget", {
        use: [
            async ({ next }) => {
                next();
                return { output: "x" };
            },
        ],
        handler: () => {
            throw new Error("boom");
        },
    })
    .route("twice", {
        use: [
            async ({ next }) => {
                await next();
                return next();
            },
        ],
        handler: () => 1,
    })
    .route("noResult", {
        use: [
            // @ts-expect-error -- deliberately returns nothing.
            async ({ next }) => {
                await next();
            },
        ],
        handler: () => 1,
    })
    // Awaiting next() still sees the handler's rejection.
    .route("mapped", {
        use: [
            lixnetMiddleware(async ({ next }) => {
                try {
                    return await next();
                } catch {
                    mappedSeen = true;
                    throw new LixnetError("CONFLICT", "mapped");
                }
            }),
        ],
        handler: () => {
            throw new Error("inner");
        },
    })
    .route("ok", {
        use: [addA, addB],
        handler: ({ ctx }) => ctx.a + ctx.b,
    });

// next() after the middleware returned: rejects, never runs the handler.
{
    const res = await call(server, "late");
    assert((await res.json()).data === "short", "short-circuit output sent");
    let error: unknown;
    await lateNext!().catch((e) => (error = e));
    assert(error instanceof Error && /after the middleware returned/.test(error.message), "late next() rejects clearly");
    await lateNext!().catch(() => {});
    await tick();
    assert(handlerRuns === 0, "handler never runs after the response");
}

// next() after the middleware threw: same.
{
    const res = await call(server, "thrown");
    assert(res.status === 403, "thrown LixnetError sent");
    let error: unknown;
    await thrownNext!().catch((e) => (error = e));
    assert(error instanceof Error && /after the middleware returned/.test(error.message), "next() after throw rejects");
    await tick();
    assert(handlerRuns === 0, "handler never runs after a throw");
}

// Un-awaited next() with a failing handler: no unhandled rejection.
{
    const res = await call(server, "fireForget");
    assert((await res.json()).data === "x", "fire-and-forget output sent");
    await tick(20);
    assert(unhandled.length === 0, `no unhandled rejection (got ${unhandled.length})`);
}

// Existing misuse checks still answer 500 "Handler error".
for (const event of ["twice", "noResult"]) {
    const res = await call(server, event);
    const body = await res.json();
    assert(res.status === 500 && body.error === "Handler error", `${event}: 500 Handler error`);
}

// Awaiting next() still sees the rejection.
{
    const res = await call(server, "mapped");
    assert(mappedSeen && res.status === 409, "awaited next() rejects with the handler's error");
}

// Happy path.
{
    const res = await call(server, "ok");
    assert((await res.json()).data === 3, "ctx merged through the chain");
}

await tick(20);
assert(unhandled.length === 0, "no unhandled rejections overall");

console.log("middleware-lifecycle: all checks passed");
