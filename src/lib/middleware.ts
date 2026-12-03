import type { LixnetRequest } from "./util/request";
import type { LixnetResponse } from "./util/response";

/**
 * What `next()` resolves to: the handler's (or the next middleware's) `output`. Return it from the
 * middleware. `~ctx` is type-only: it carries the context this middleware added.
 */
export type LixnetMiddlewareResult<TAdd = {}> = {
    output: unknown;
    readonly "~ctx"?: TAdd;
};

/** Runs the rest of the chain. Fields passed in are merged into `ctx` for everything after it. */
export type LixnetNext = <TAdd extends object = {}>(add?: TAdd) => Promise<LixnetMiddlewareResult<TAdd>>;

export type LixnetMiddlewareOptions<TCtx = any> = {
    request: LixnetRequest;
    response: LixnetResponse;
    /** The event being called. */
    event: string;
    /**
     * The input, deserialized but **not yet validated**: the route's schema runs after all
     * middleware, right before the handler. Treat it as untrusted.
     */
    input: unknown;
    /** Context added by the middleware that ran before this one. */
    ctx: TCtx;
    next: LixnetNext;
};

/**
 * Runs before a handler. Call `next()` (optionally with fields to add to `ctx`) and return its
 * result, throw (e.g. a `LixnetError`) to reject the call, or return `{ output }` to answer
 * without running the handler.
 */
export type LixnetMiddleware<TAdd extends object = {}, TCtx = any> = (
    options: LixnetMiddlewareOptions<TCtx>
) => LixnetMiddlewareResult<TAdd> | Promise<LixnetMiddlewareResult<TAdd>>;

type ContextAddedBy<M> = M extends (options: any) => infer R
    ? Awaited<R> extends LixnetMiddlewareResult<infer TAdd>
        ? TAdd
        : {}
    : {};

type UnionToIntersection<U> = (U extends any ? (x: U) => void : never) extends (x: infer I) => void
    ? I
    : never;

/**
 * The `ctx` a list of middleware gives the handler: everything each one adds. The bare
 * `LixnetMiddleware[]` constraint (an omitted, uninferred `use`) adds nothing.
 */
export type LixnetMiddlewareContext<TUse> = readonly LixnetMiddleware<any, any>[] extends TUse
    ? {}
    : TUse extends readonly (infer M)[]
    ? [M] extends [never]
        ? {}
        : UnionToIntersection<ContextAddedBy<M>>
    : {};

/** The `ctx` a middleware reads: its options' `ctx` type (`any` when it doesn't annotate one). */
type ContextRequiredBy<M> = M extends (options: infer O) => any
    ? O extends { ctx: infer TCtx }
        ? TCtx
        : any
    : any;

/**
 * Checks a `use` list against the `ctx` available before it, in order: each middleware may read
 * `TCtx` plus what the ones before it add. A valid list maps to itself; a middleware whose `ctx`
 * isn't provided maps to `LixnetMiddleware<any, …ctx it would get>`, so the compile error points at
 * it and names the missing fields. Non-tuple arrays are checked against `TCtx` only.
 */
export type LixnetCheckMiddleware<TUse, TCtx> = TUse extends readonly [infer M, ...infer Rest]
    ? readonly [
          TCtx extends ContextRequiredBy<M> ? M : LixnetMiddleware<any, TCtx>,
          ...LixnetCheckMiddleware<Rest, TCtx & ContextAddedBy<M>>,
      ]
    : readonly LixnetMiddleware<any, TCtx>[];

/**
 * Intersected into a route (or options) object whose `use` is `TUse`: `{}` when the list passes
 * {@link LixnetCheckMiddleware}, otherwise `{ use: <checked list> }`, so the error lands on the
 * offending middleware while `TUse` (and the handler's `ctx`) is still inferred from `use` alone.
 */
export type LixnetUseCheck<TUse, TCtx> = TUse extends readonly unknown[]
    ? TUse extends LixnetCheckMiddleware<TUse, TCtx>
        ? {}
        : { use?: LixnetCheckMiddleware<TUse, TCtx> }
    : {};

/** {@link LixnetUseCheck} for each entry of the `routes` constructor option (`TUses`: each entry's `use`). */
export type LixnetRouteUsesCheck<TUses, TCtx> = {
    [K in Extract<keyof TUses, string>]: LixnetUseCheck<TUses[K], TCtx>;
};

/**
 * Types a middleware defined on its own, so the context it adds is inferred:
 *
 * ```ts
 * const auth = lixnetMiddleware(async ({ request, next }) => {
 *     const user = await getUser(request.cookies().get("session")?.value);
 *     if (!user) throw new LixnetError("UNAUTHORIZED");
 *     return next({ user });
 * });
 * ```
 *
 * To read context added by an earlier middleware, annotate the options:
 * `async ({ ctx, next }: LixnetMiddlewareOptions<{ user: User }>) => ...`.
 */
export function lixnetMiddleware<TAdd extends object = {}, TCtx = any>(
    middleware: LixnetMiddleware<TAdd, TCtx>
): LixnetMiddleware<TAdd, TCtx> {
    return middleware;
}

const noop = () => {};

/** `next()` lifecycle per middleware. */
const IDLE = 0;
const CALLED = 1;
const RETURNED = 2;

/** Runs `stack` in order, then `handler` with the merged context. Resolves to the final output. */
export async function runMiddleware(
    stack: readonly LixnetMiddleware<any, any>[],
    base: { request: LixnetRequest; response: LixnetResponse; event: string; input: unknown },
    handler: (ctx: object) => unknown
): Promise<unknown> {
    const run = async (index: number, ctx: object): Promise<LixnetMiddlewareResult<any>> => {
        if (index === stack.length) return { output: await handler(ctx) };

        let state = IDLE;
        let result: LixnetMiddlewareResult<any>;
        try {
            result = await stack[index]!({
                ...base,
                ctx,
                next: (add?: object) => {
                    let promise: Promise<LixnetMiddlewareResult<any>>;
                    if (state === IDLE) {
                        state = CALLED;
                        promise = run(index + 1, add ? { ...ctx, ...add } : ctx);
                    } else {
                        const misuse = state === CALLED ? "more than once" : "after the middleware returned";
                        promise = Promise.reject(
                            new Error(`Lixnet middleware called next() ${misuse} (event "${base.event}")`)
                        );
                    }
                    // An un-awaited next() must never become an unhandled rejection; awaiting still rejects.
                    promise.catch(noop);
                    return promise;
                },
            });
        } finally {
            // Thrown or returned: the response is decided, so the rest of the chain must not run.
            state = RETURNED;
        }

        if (result === null || typeof result !== "object" || !("output" in result)) {
            throw new Error(
                `Lixnet middleware must return the result of next() or { output } (event "${base.event}")`
            );
        }
        return result;
    };

    return (await run(0, {})).output;
}
