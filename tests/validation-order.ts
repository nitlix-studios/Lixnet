// Middleware runs before schema validation; validation is the last step before the handler.
// Runtime: bun tests/validation-order.ts
import { z } from "zod";
import { LixnetError, LixnetServer, LixnetStreamServer, lixnetMiddleware } from "../src/exports";

function assert(condition: unknown, message: string): asserts condition {
    if (!condition) throw new Error(`FAILED: ${message}`);
}

const call = (
    server: { handle(r: Request): Promise<Response> },
    body: Record<string, unknown>,
    headers: Record<string, string> = {}
) => server.handle(new Request("http://local/rpc", { method: "POST", headers, body: JSON.stringify(body) }));

const auth = lixnetMiddleware(async ({ request, next }) => {
    if (request.headers().get("authorization") !== "secret") throw new LixnetError("UNAUTHORIZED");
    return next({ user: "Ada" });
});

let seenInput: unknown;
const sniff = lixnetMiddleware(async ({ input, next }) => {
    seenInput = input;
    return next();
});

let caught: unknown;
const mapErrors = lixnetMiddleware(async ({ next }) => {
    try {
        return await next();
    } catch (error) {
        caught = error;
        if (LixnetError.is(error) && error.code === "INVALID_INPUT") return { output: "mapped" };
        throw error;
    }
});

const secretSchema = z.object({ secretField: z.string().min(40) });
const coerce = z.object({ n: z.coerce.number(), tag: z.string().transform((s) => s.toUpperCase()) });
const asyncSchema = z.object({ n: z.number() }).refine(async (v) => v.n > 0, "must be positive");

const server = new LixnetServer()
    .route("plain", { schema: coerce, handler: ({ n, tag }) => ({ n, tag }) })
    .route("plainAsync", { schema: asyncSchema, handler: ({ n }) => n })
    .route("noSchema", { handler: ({ x }: { x: number }) => x })
    .route("mapped", { schema: coerce, use: [mapErrors], handler: () => "handler" })
    .use(auth)
    .route("secret", { schema: secretSchema, handler: () => 1 })
    .route("sniffed", { schema: coerce, use: [sniff], handler: ({ n, tag, ctx }) => ({ n, tag, user: ctx.user }) });

const authed = { authorization: "secret" };

// Unauthenticated + bad input: 401, no schema issues leaked.
{
    const res = await call(server, { event: "secret", input: { secretField: "x" } });
    const body = await res.text();
    assert(res.status === 401, `unauthenticated bad input -> 401 (got ${res.status})`);
    assert(!body.includes("secretField") && !body.includes("issues"), "no issues leaked to unauthenticated caller");
}

// Authenticated + bad input: still INVALID_INPUT with the same shape as before.
{
    const res = await call(server, { event: "secret", input: { secretField: "x" } }, authed);
    const body = await res.json();
    assert(res.status === 400 && body.code === "INVALID_INPUT", "authed bad input -> INVALID_INPUT");
    assert(body.error === "Invalid input", "INVALID_INPUT message unchanged");
    assert(Array.isArray(body.data?.issues) && body.data.issues[0].path[0] === "secretField", "issues in data");
}

// Middleware sees the raw input; the handler sees the schema's output.
{
    const res = await call(server, { event: "sniffed", input: { n: "42", tag: "abc" } }, authed);
    const body = await res.json();
    assert(res.status === 200, `sniffed -> 200 (got ${res.status})`);
    assert((seenInput as any).n === "42" && (seenInput as any).tag === "abc", "middleware sees raw input");
    assert(body.data.n === 42 && body.data.tag === "ABC" && body.data.user === "Ada", "handler sees schema output");
}

// A middleware try/catch around next() sees INVALID_INPUT and can map it.
{
    const res = await call(server, { event: "mapped", input: { n: "nope", tag: 1 } });
    const body = await res.json();
    assert(LixnetError.is(caught) && (caught as LixnetError).code === "INVALID_INPUT", "middleware caught INVALID_INPUT");
    assert((caught as LixnetError).status === 400, "INVALID_INPUT status 400");
    assert(res.status === 200 && body.data === "mapped", "middleware mapped INVALID_INPUT");
}

// Routes without middleware still validate (sync and async schemas) and still transform.
{
    const ok = await (await call(server, { event: "plain", input: { n: "7", tag: "x" } })).json();
    assert(ok.data.n === 7 && ok.data.tag === "X", "no-middleware route transforms");
    const bad = await call(server, { event: "plain", input: { n: "nope", tag: "x" } });
    assert(bad.status === 400 && (await bad.json()).code === "INVALID_INPUT", "no-middleware route validates");
    const asyncOk = await (await call(server, { event: "plainAsync", input: { n: 3 } })).json();
    assert(asyncOk.data === 3, "async schema passes");
    const asyncBad = await call(server, { event: "plainAsync", input: { n: -1 } });
    assert(asyncBad.status === 400 && (await asyncBad.json()).code === "INVALID_INPUT", "async schema validates");
    const noSchema = await (await call(server, { event: "noSchema", input: { x: 5 } })).json();
    assert(noSchema.data === 5, "no-schema route");
}

// Stream routes: same order; INVALID_INPUT before the first chunk is a normal JSON 400.
{
    const stream = new LixnetStreamServer()
        .route("open", {
            schema: coerce,
            handler: async function* ({ n, tag }) {
                yield n;
                yield tag;
            },
        })
        .use(auth)
        .route("guarded", {
            schema: secretSchema,
            handler: async function* () {
                yield 1;
            },
        });

    const unauth = await call(stream, { event: "guarded", input: { secretField: "x" } });
    assert(unauth.status === 401, `stream: unauthenticated bad input -> 401 (got ${unauth.status})`);
    assert(!(await unauth.text()).includes("issues"), "stream: no issues leaked");

    const bad = await call(stream, { event: "guarded", input: { secretField: "x" } }, authed);
    assert(bad.status === 400, "stream: authed bad input -> 400");
    assert(bad.headers.get("content-type")?.includes("application/json"), "stream: 400 is JSON, not ndjson");
    assert((await bad.json()).code === "INVALID_INPUT", "stream: INVALID_INPUT");

    const ok = await call(stream, { event: "open", input: { n: "9", tag: "q" } });
    const lines = (await ok.text()).trim().split("\n").map((l) => JSON.parse(l));
    assert(lines[0].data === 9 && lines[1].data === "Q", "stream: handler sees schema output");
}

// `serializer: null` from the client is the same as no serializer.
{
    const res = await call(server, { event: "noSchema", input: { x: 1 }, serializer: null });
    assert(res.status === 200 && (await res.json()).data === 1, "serializer: null accepted");
}

console.log("validation-order: all checks passed");
