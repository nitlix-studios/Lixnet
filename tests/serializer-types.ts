// lixnetJSON type coverage and strict decoding: binary views, Error, toJSON(key), malformed payloads.
// Types: bunx tsc --noEmit --strict --skipLibCheck --module esnext --moduleResolution bundler --target esnext --verbatimModuleSyntax tests/serializer-types.ts
// Runtime: bun tests/serializer-types.ts
import { LixnetServer, lixnetJSON } from "../src/exports";

function assert(condition: unknown, message: string): asserts condition {
    if (!condition) throw new Error(`FAILED: ${message}`);
}

const wire = (value: unknown) => JSON.parse(JSON.stringify(lixnetJSON.serialize(value)));
const roundTrip = <T>(value: T): T => lixnetJSON.deserialize(wire(value)) as T;
const tagOf = (value: unknown) => Object.prototype.toString.call(value);

// --- Typed arrays, ArrayBuffer, DataView
const views: ArrayBufferView[] = [
    new Int8Array([-128, 0, 127]),
    new Uint8Array([0, 1, 255]),
    new Uint8ClampedArray([0, 128, 255]),
    new Int16Array([-32768, 1, 32767]),
    new Uint16Array([0, 65535]),
    new Int32Array([-2147483648, 7, 2147483647]),
    new Uint32Array([0, 4294967295]),
    new Float32Array([1.5, -0, Infinity]),
    new Float64Array([Math.PI, NaN, -Infinity]),
    new BigInt64Array([-(2n ** 63n), 1n, 2n ** 63n - 1n]),
    new BigUint64Array([0n, 2n ** 64n - 1n]),
];
const F16 = (globalThis as any).Float16Array;
if (F16) views.push(new F16([0.5, -2]));

for (const view of views) {
    const kind = tagOf(view);
    const back = roundTrip(view) as any;
    assert(tagOf(back) === kind, `${kind} keeps its kind`);
    assert(Object.is(back.length, (view as any).length), `${kind} length`);
    assert([...back].every((x, i) => Object.is(x, (view as any)[i])), `${kind} values`);

    const empty = roundTrip(new (view.constructor as any)(0)) as any;
    assert(tagOf(empty) === kind && empty.length === 0, `empty ${kind}`);
}

// A subarray sends only its own bytes, not the whole buffer.
const big = new Int32Array([1, 2, 3, 4, 5, 6]);
const sub = big.subarray(2, 4);
const subWire = wire(sub);
assert(subWire.$t === "Int32Array" && atob(subWire.v).length === 8, "subarray sends only its bytes");
const subBack = roundTrip(sub);
assert(subBack instanceof Int32Array && subBack.join() === "3,4", "subarray round trip");

const buffer = new Uint8Array([9, 8, 7]).buffer;
const bufferBack = roundTrip(buffer);
assert(bufferBack instanceof ArrayBuffer && new Uint8Array(bufferBack).join() === "9,8,7", "ArrayBuffer");
assert(roundTrip(new ArrayBuffer(0)).byteLength === 0, "empty ArrayBuffer");

const dv = new DataView(new Uint8Array([1, 2, 3, 4, 5]).buffer, 1, 3);
const dvBack = roundTrip(dv);
assert(dvBack instanceof DataView && dvBack.byteLength === 3 && dvBack.getUint8(0) === 2 && dvBack.getUint8(2) === 4, "DataView view");

const nodeBuffer = roundTrip(Buffer.from("hi"));
assert(tagOf(nodeBuffer) === "[object Uint8Array]" && new TextDecoder().decode(nodeBuffer) === "hi", "Buffer becomes Uint8Array");

const nested = roundTrip({ list: [new Float64Array([2.5])], map: new Map([["k", new BigInt64Array([5n])]]) });
assert(nested.list[0] instanceof Float64Array && nested.map.get("k")![0] === 5n, "nested views");

// --- Error
const error = new TypeError("boom");
(error as any).cause = "secret";
const errorWire = wire({ error });
assert(!JSON.stringify(errorWire).includes("secret") && !JSON.stringify(errorWire).includes("at "), "no stack or cause");
const errorBack = roundTrip(error);
assert(errorBack instanceof Error && errorBack.name === "TypeError" && errorBack.message === "boom", "Error name and message");
assert(!("cause" in errorBack), "cause not sent");

// --- toJSON(key)
const keyed = { toJSON: (key: string) => `key=${key}` };
const keys = roundTrip({ a: keyed, list: [keyed, keyed] });
const expected = JSON.parse(JSON.stringify({ a: keyed, list: [keyed, keyed] }));
assert(keys.a === expected.a && keys.a === ("key=a" as any), "toJSON gets the property name");
assert(keys.list[1] === expected.list[1] && keys.list[1] === ("key=1" as any), "toJSON gets the array index");
assert(roundTrip(keyed) === ("key=" as any), "toJSON gets '' at the top level");

const self = { x: 1, when: new Date(5), toJSON() { return this; } };
const selfBack = roundTrip(self) as any;
assert(selfBack.x === 1 && selfBack.when instanceof Date && !("toJSON" in selfBack), "self-returning toJSON is a plain object");

const fresh = { toJSON(): unknown { return { toJSON: this.toJSON, y: 2 }; } };
assert(JSON.stringify(roundTrip(fresh)) === JSON.stringify(JSON.parse(JSON.stringify(fresh))), "toJSON result is not toJSON'd again");

// --- Sparse arrays stay null like JSON
// eslint-disable-next-line no-sparse-arrays
assert(roundTrip([1, , 3])[1] === null, "sparse hole -> null");

// --- Malformed payloads are rejected, directly and through a real server
const malformed: [string, unknown][] = [
    ["object tag with string v", { $t: "object", v: "abc" }],
    ["object tag with number v", { $t: "object", v: 5 }],
    ["object tag with array v", { $t: "object", v: [1, 2] }],
    ["object tag with null v", { $t: "object", v: null }],
    ["Date with object v", { $t: "Date", v: { x: 1 } }],
    ["Date with garbage string", { $t: "Date", v: "not a date" }],
    ["Date with number v", { $t: "Date", v: 5 }],
    ["number with finite string", { $t: "number", v: "12" }],
    ["number with number v", { $t: "number", v: 1 }],
    ["bigint garbage", { $t: "bigint", v: "abc" }],
    ["bigint empty", { $t: "bigint", v: "" }],
    ["bigint hex", { $t: "bigint", v: "0x10" }],
    ["bigint number v", { $t: "bigint", v: 5 }],
    ["RegExp missing v", { $t: "RegExp" }],
    ["RegExp bad pattern", { $t: "RegExp", v: ["(", ""] }],
    ["RegExp bad flags", { $t: "RegExp", v: ["a", "zz"] }],
    ["RegExp wrong length", { $t: "RegExp", v: ["a"] }],
    ["URL garbage", { $t: "URL", v: "not a url" }],
    ["URL number", { $t: "URL", v: 1 }],
    ["Map non-array v", { $t: "Map", v: 5 }],
    ["Map bad entry", { $t: "Map", v: [[1, 2, 3]] }],
    ["Set null v", { $t: "Set", v: null }],
    ["Error bad v", { $t: "Error", v: { message: "x" } }],
    ["Error non-string message", { $t: "Error", v: ["Error", 5] }],
    ["Uint8Array bad base64", { $t: "Uint8Array", v: "@@@" }],
    ["Uint8Array unpadded base64", { $t: "Uint8Array", v: "AQ" }],
    ["Uint8Array number v", { $t: "Uint8Array", v: 5 }],
    ["ArrayBuffer missing v", { $t: "ArrayBuffer" }],
    ["Int32Array wrong byte length", { $t: "Int32Array", v: btoa("abc") }],
    ["BigInt64Array wrong byte length", { $t: "BigInt64Array", v: btoa("1234") }],
    ["DataView bad base64", { $t: "DataView", v: "!" }],
    ["Uint8Array padding in the middle", { $t: "Uint8Array", v: "AA==AA==" }],
    ["Uint8Array three pads", { $t: "Uint8Array", v: "A===" }],
    ["unknown tag", { $t: "Nope" }],
    ["non-string tag", { $t: 5, v: 1 }],
    ["prototype-ish tag", { $t: "toString" }],
    ["nested bad tag", { ok: [1, { $t: "Date", v: [] }] }],
];

const server = new LixnetServer({ serializer: lixnetJSON }).route("echo", { handler: (input: unknown) => typeof input });
for (const [name, input] of malformed) {
    let threw: unknown;
    try {
        lixnetJSON.deserialize(input);
    } catch (e) {
        threw = e;
    }
    assert(threw instanceof TypeError, `${name}: deserialize throws TypeError`);

    const res = await server.handle(
        new Request("http://local/rpc", {
            method: "POST",
            body: JSON.stringify({ event: "echo", input, serializer: "lixnet-json" }),
        })
    );
    assert(res.status >= 400 && res.status < 500, `${name}: server answers 4xx (got ${res.status})`);
}

// Well-formed tagged input still goes through.
assert(lixnetJSON.deserialize({ $t: "Date", v: null }) instanceof Date, "null Date is an Invalid Date");
assert(Object.is(lixnetJSON.deserialize({ $t: "number", v: "-0" }), -0), "-0 tag");

console.log("serializer-types: all checks passed");
