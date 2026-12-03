/**
 * Turns values into JSON-safe data and back, for types JSON can't carry (`Date`, `Map`, `BigInt`...).
 * Give the same serializer to both sides: the client sends its `name` and the server rejects
 * requests whose serializer doesn't match its own.
 *
 * Any library fits, e.g. superjson:
 * `{ name: "superjson", serialize: (v) => superjson.serialize(v), deserialize: (v) => superjson.deserialize(v as any) }`.
 */
export type LixnetSerializer = {
    /** Identifies the format on the wire; both sides must use the same one. */
    name: string;
    /** Value to JSON-safe data (passed to `JSON.stringify` afterwards). */
    serialize: (value: unknown) => unknown;
    /** JSON-parsed data back to the value. */
    deserialize: (value: unknown) => unknown;
};

const TAG = "$t";
const SKIP = Symbol("skip");
/** Thrown by the fast encode past `MAX_DEPTH`: the value is encoded again, tracking cycles. */
const DEEP = Symbol("deep");
const MAX_DEPTH = 500;
const OBJECT = Object.prototype;
const ARRAY = Array.prototype;

type ViewConstructor = { new (buffer: ArrayBuffer, byteOffset: number, length: number): ArrayBufferView };

/**
 * Binary views, tagged by kind (their `Symbol.toStringTag`, so a Node/Bun `Buffer` is sent as a
 * `Uint8Array`). The payload is the view's own bytes in base64, in the platform's byte order
 * (little-endian on every runtime Lixnet targets).
 */
const VIEWS = new Map<string, ViewConstructor>(
    Object.entries({
        Int8Array, Uint8Array, Uint8ClampedArray, Int16Array, Uint16Array, Int32Array, Uint32Array,
        Float32Array, Float64Array, BigInt64Array, BigUint64Array, DataView,
        // Feature-detected: not every runtime has it yet.
        ...((globalThis as any).Float16Array && { Float16Array: (globalThis as any).Float16Array }),
    })
);

const NUMBERS = new Map<unknown, number>([["NaN", NaN], ["Infinity", Infinity], ["-Infinity", -Infinity], ["-0", -0]]);
// Padded base64 (length checked separately). A simple class run: no backtracking stack on large payloads.
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
const INTEGER = /^-?\d+$/;

function toBase64(bytes: Uint8Array): string {
    let binary = "";
    for (let i = 0; i < bytes.length; i += 0x8000) {
        binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    }
    return btoa(binary);
}

function fromBase64(base64: unknown): Uint8Array {
    if (typeof base64 !== "string" || base64.length % 4 || !BASE64.test(base64)) fail("invalid base64");
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
}

function fail(message: string): never {
    throw new TypeError(`lixnetJSON: ${message}`);
}

const isArray = (v: unknown, length?: number): v is unknown[] =>
    Array.isArray(v) && (length === undefined || v.length === length);
const isString = (v: unknown): v is string => typeof v === "string";

/** Plain assignment of `__proto__` would set the prototype instead of a key. */
function setKey(target: Record<string, unknown>, key: string, value: unknown) {
    if (key === "__proto__") {
        Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
    } else {
        target[key] = value;
    }
}

/** Array, Map and Set members can't be dropped, so functions/symbols become `null` like in JSON arrays. */
function member(value: unknown, parents: Set<object> | null, depth: number, key: string | number): unknown {
    const encoded = encode(value, parents, depth, key, true);
    return encoded === SKIP ? null : encoded;
}

/** Tagged form of a built-in type JSON can't carry, or `undefined` for anything else. */
function special(object: any): unknown {
    if (object instanceof Date) {
        return { [TAG]: "Date", v: Number.isNaN(object.getTime()) ? null : object.toISOString() };
    }
    if (object instanceof RegExp) return { [TAG]: "RegExp", v: [object.source, object.flags] };
    if (typeof URL !== "undefined" && object instanceof URL) return { [TAG]: "URL", v: object.href };
    // Name and message only: the stack and cause stay on the side that threw.
    if (object instanceof Error) return { [TAG]: "Error", v: [String(object.name), String(object.message)] };
    if (object instanceof ArrayBuffer) return { [TAG]: "ArrayBuffer", v: toBase64(new Uint8Array(object)) };
    if (ArrayBuffer.isView(object) && VIEWS.has((object as any)[Symbol.toStringTag])) {
        // Only the view's own bytes, never the rest of a shared buffer.
        const bytes = new Uint8Array(object.buffer, object.byteOffset, object.byteLength);
        return { [TAG]: (object as any)[Symbol.toStringTag], v: toBase64(bytes) };
    }
    return undefined;
}

/**
 * Copy-on-write: returns `value` itself when `JSON.stringify` already writes it the way lixnetJSON
 * would, so plain JSON costs one read-only walk. An array or object is copied only once one of its
 * members changes (and then only from the first such member on), so untouched subtrees are shared.
 *
 * `key` is what `toJSON(key)` receives, as with `JSON.stringify`. `json` is false for a value that
 * `toJSON` just returned: like `JSON.stringify`, that value's own `toJSON` isn't called again (so
 * if it has one, it's copied into a plain object for `JSON.stringify` not to call it either).
 *
 * `parents` is null on the fast pass, which only counts depth; past `MAX_DEPTH` it throws `DEEP`
 * and `serialize` encodes again with a parents set, which tells a cycle from a deep value.
 * Recursive, so extremely deep values (~10k+ levels) can overflow the stack, as `JSON.stringify` can.
 */
function encode(value: unknown, parents: Set<object> | null, depth: number, key: string | number, json: boolean): unknown {
    switch (typeof value) {
        case "string":
        case "boolean":
            return value;
        case "number":
            if (Number.isFinite(value) && !Object.is(value, -0)) return value;
            return { [TAG]: "number", v: Object.is(value, -0) ? "-0" : String(value) };
        case "bigint":
            return { [TAG]: "bigint", v: value.toString() };
        case "undefined":
            return { [TAG]: "undefined" };
        case "function":
        case "symbol":
            // Dropped, like JSON.stringify does.
            return SKIP;
    }

    if (value === null) return null;
    const object = value as any;

    if (parents === null) {
        if (depth > MAX_DEPTH) throw DEEP;
    } else if (parents.has(object)) {
        fail("cannot serialize a circular structure");
    }

    // Plain objects and arrays (the common case) can't be any of the special types.
    const proto = Object.getPrototypeOf(object);
    const plain = proto === OBJECT || proto === ARRAY;
    if (!plain) {
        const tagged = special(object);
        if (tagged !== undefined) return tagged;
    }
    const hasToJSON = typeof object.toJSON === "function";
    if (json && hasToJSON) return encode(object.toJSON(String(key)), parents, depth, key, false);
    // Only plain objects and arrays without a toJSON can be handed to JSON.stringify as they are:
    // it would call that toJSON, unbox `new Number(1)`, print `JSON.rawJSON` text... So anything
    // else is copied, like before.
    const copy = hasToJSON || !plain;

    parents?.add(object);
    depth++;
    let result: unknown;
    if (Array.isArray(object)) {
        const length = object.length;
        let out: unknown[] | undefined = copy ? new Array(length) : undefined;
        for (let i = 0; i < length; i++) {
            const item = object[i];
            // Holes in sparse arrays become `null`, as with JSON (not `undefined`).
            const encoded = item === undefined && !(i in object) ? null : member(item, parents, depth, i);
            if (out === undefined) {
                if (encoded === item) continue;
                out = new Array(length);
                for (let j = 0; j < i; j++) out[j] = object[j];
            }
            out[i] = encoded;
        }
        result = out ?? object;
    } else if (!plain && object instanceof Map) {
        // Map and Set members get "" as their toJSON key.
        result = { [TAG]: "Map", v: Array.from(object, ([k, item]) => [member(k, parents, depth, ""), member(item, parents, depth, "")]) };
    } else if (!plain && object instanceof Set) {
        result = { [TAG]: "Set", v: Array.from(object, (item) => member(item, parents, depth, "")) };
    } else {
        const keys = Object.keys(object);
        let out: Record<string, unknown> | undefined = copy ? {} : undefined;
        for (let i = 0; i < keys.length; i++) {
            const k = keys[i]!;
            const item = object[k];
            const encoded = encode(item, parents, depth, k, true);
            if (out === undefined) {
                if (encoded === item) continue;
                out = {};
                for (let j = 0; j < i; j++) setKey(out, keys[j]!, object[keys[j]!]);
            }
            if (encoded !== SKIP) setKey(out, k, encoded);
        }
        // A plain object that has a `$t` key of its own is wrapped so it isn't read as a tagged value.
        result = Object.hasOwn(object, TAG) ? { [TAG]: "object", v: out ?? object } : out ?? object;
    }
    parents?.delete(object);
    return result;
}

function decodeObject(object: unknown, owned: boolean): Record<string, unknown> {
    if (object === null || typeof object !== "object" || Array.isArray(object)) fail("object tag needs an object");
    const source = object as Record<string, unknown>;
    const keys = Object.keys(source);
    if (owned) {
        // In place: only members that decode to something else are written back.
        for (let i = 0; i < keys.length; i++) {
            const item = source[keys[i]!];
            if (item === null || typeof item !== "object") continue;
            const decoded = decode(item, true);
            if (decoded !== item) setKey(source, keys[i]!, decoded);
        }
        return source;
    }
    const out: Record<string, unknown> = {};
    for (let i = 0; i < keys.length; i++) setKey(out, keys[i]!, decode(source[keys[i]!], false));
    return out;
}

/**
 * Strict: every tag checks its payload and throws a TypeError on anything the encoder can't produce.
 * `owned` (Lixnet's own call sites, on fresh `JSON.parse` output) decodes arrays and plain objects
 * in place; otherwise they're copied and the input is left untouched.
 */
function decode(value: unknown, owned: boolean): unknown {
    if (value === null || typeof value !== "object") return value;
    if (Array.isArray(value)) {
        if (!owned) return value.map((item) => decode(item, false));
        for (let i = 0; i < value.length; i++) {
            const item = value[i];
            if (item === null || typeof item !== "object") continue;
            const decoded = decode(item, true);
            if (decoded !== item) value[i] = decoded;
        }
        return value;
    }

    const object = value as Record<string, unknown>;
    const tag = object[TAG];
    if (tag === undefined) return decodeObject(object, owned);

    const v = object.v;
    switch (tag) {
        case "number":
            if (!NUMBERS.has(v)) fail("invalid number");
            return NUMBERS.get(v);
        case "bigint":
            if (!isString(v) || !INTEGER.test(v)) fail("invalid bigint");
            return BigInt(v);
        case "undefined":
            return undefined;
        case "Date": {
            if (v !== null && !isString(v)) fail("invalid Date");
            const date = new Date(v === null ? NaN : v);
            if (v !== null && Number.isNaN(date.getTime())) fail("invalid Date");
            return date;
        }
        case "RegExp":
            if (!isArray(v, 2) || !isString(v[0]) || !isString(v[1])) fail("invalid RegExp");
            try {
                return new RegExp(v[0], v[1]);
            } catch {
                fail("invalid RegExp");
            }
        case "URL":
            if (!isString(v)) fail("invalid URL");
            try {
                return new URL(v);
            } catch {
                fail("invalid URL");
            }
        case "Error": {
            if (!isArray(v, 2) || !isString(v[0]) || !isString(v[1])) fail("invalid Error");
            const error = new Error(v[1]);
            error.name = v[0];
            return error;
        }
        case "ArrayBuffer":
            return fromBase64(v).buffer;
        case "Map":
            if (!isArray(v) || !v.every((entry) => isArray(entry, 2))) fail("invalid Map");
            return new Map((v as unknown[][]).map(([key, item]) => [decode(key, owned), decode(item, owned)]));
        case "Set":
            if (!isArray(v)) fail("invalid Set");
            return new Set(v.map((item) => decode(item, owned)));
        case "object":
            return decodeObject(v, owned);
    }

    const View = isString(tag) ? VIEWS.get(tag) : undefined;
    if (!View) fail(`unknown tag ${JSON.stringify(tag)}`);
    const bytes = fromBase64(v);
    const size = (View as any).BYTES_PER_ELEMENT ?? 1;
    if (bytes.length % size) fail(`invalid ${tag} length`);
    return View === Uint8Array ? bytes : new View(bytes.buffer as ArrayBuffer, 0, bytes.length / size);
}

/** Whether a primitive needs a tag: anything but strings, booleans and finite numbers other than -0. */
function taggedPrimitive(v: unknown): boolean {
    // Number.isFinite/Object.is, not arithmetic tricks: those made Bun's JIT unstable here (2-4x).
    return typeof v === "number" ? !Number.isFinite(v) || Object.is(v, -0) : typeof v !== "string" && typeof v !== "boolean";
}

/**
 * The fast check `serialize` runs first: allocates nothing and stops at the first thing
 * `JSON.stringify` wouldn't write the way lixnetJSON does. Conservative: anything other than a
 * plain object or array (`Object.prototype` / `Array.prototype`), any `toJSON` key, an own `$t`
 * key, a tagged primitive or a very deep (or circular) value answers true, and `encode` decides.
 * This walk is the whole cost of plain JSON, so it's tuned for Bun/JSC (see the comments).
 */
function needsEncoding(value: any, depth: number): boolean {
    if (depth > MAX_DEPTH) return true;
    const proto = Object.getPrototypeOf(value);
    if (proto === ARRAY) {
        if (value.toJSON !== undefined) return true;
        for (let i = 0; i < value.length; i++) {
            const item = value[i];
            if (typeof item === "object" ? item !== null && needsEncoding(item, depth + 1) : taggedPrimitive(item)) return true;
        }
        return false;
    }
    if (proto !== OBJECT || value.toJSON !== undefined || Object.hasOwn(value, TAG)) return true;
    // for-in is ~2x faster than Object.keys here. It would also visit enumerable keys someone added
    // to Object.prototype, which can only make the answer more conservative.
    for (const key in value) {
        const item = value[key];
        if (typeof item === "object" ? item !== null && needsEncoding(item, depth + 1) : taggedPrimitive(item)) return true;
    }
    return false;
}

function serialize(value: unknown): unknown {
    // Plain JSON (the common case) is returned as it is.
    if (typeof value === "object" ? value === null || !needsEncoding(value, 0) : !taggedPrimitive(value)) return value;
    let encoded: unknown;
    try {
        encoded = encode(value, null, 0, "", true);
    } catch (error) {
        if (error !== DEEP) throw error;
        // Deep or circular: again, with cycle tracking.
        encoded = encode(value, new Set(), 0, "", true);
    }
    return encoded === SKIP ? { [TAG]: "undefined" } : encoded;
}

/**
 * Internal hint on a `deserialize` function (so a serializer spread from `lixnetJSON` with its own
 * `deserialize` never inherits it). Lixnet's call sites pass the raw JSON text a value was parsed
 * from and decode with the serializer it returns.
 */
export type LixnetReceivedHint = { "~received"?: (text: string) => LixnetSerializer };

const NAME = "lixnet-json";
const ownedDecoder: LixnetSerializer = { name: NAME, serialize, deserialize: (value) => decode(value, true) };
const passThrough: LixnetSerializer = { name: NAME, serialize, deserialize: (value) => value };

/** Public: copies, so a caller's own object is never modified. */
const deserialize = Object.assign((value: unknown) => decode(value, false), {
    // Lixnet only uses this on fresh `JSON.parse` output it owns, so it decodes in place, and skips
    // decoding when the text has no `"$t"` at all (then there's no tagged value to decode). A key
    // written with an escape (`"\u0024t"`) gets past the text check, but then simply stays a plain
    // object: it can't turn into another type, so that's acceptable.
    "~received": (text: string) => (hasTagKey(text) ? ownedDecoder : passThrough),
});

/**
 * Whether `text` contains `"$t"`. Searches for `$t` and checks the quotes around it: much faster
 * than `includes('"$t"')`, whose first character, `"`, is everywhere in JSON.
 */
function hasTagKey(text: string): boolean {
    for (let i = text.indexOf(TAG); i !== -1; i = text.indexOf(TAG, i + 2)) {
        if (text.charCodeAt(i - 1) === 34 && text.charCodeAt(i + 2) === 34) return true;
    }
    return false;
}

/**
 * The built-in serializer. Plain JSON passes through unchanged; on top of it, it keeps `Date`,
 * `Map`, `Set`, `BigInt`, `undefined`, `NaN` / `±Infinity` / `-0`, `RegExp`, `URL`, `Error`
 * (name and message only), `ArrayBuffer`, `DataView` and every typed array (`Buffer` arrives as a
 * `Uint8Array`). Decoding is strict: a malformed tagged value throws a `TypeError`. Other class
 * instances are sent like `JSON.stringify` sends them (`toJSON()`, else their own enumerable fields).
 *
 * `serialize` shares what needs no encoding with its input (plain JSON comes back as the same
 * object), so don't mutate its result. `deserialize` always returns new arrays and objects.
 */
export const lixnetJSON: LixnetSerializer = { name: NAME, serialize, deserialize };
