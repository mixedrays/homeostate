import { describe, expect, it, vi } from "vitest";
import { jsonEqual, toJsonValue } from "../index.js";
import { replaceLoneSurrogates } from "../json.js";
import {
  cutEmoji,
  loneSurrogates,
  nonJsonWrites,
  prototypeHijacks,
  prototypeMemberKeys,
} from "./helpers.js";

describe("toJsonValue", () => {
  it.each(nonJsonWrites)(
    "stores %s as JSON.stringify does",
    (_, _before, next, expected) => {
      expect(toJsonValue(next)).toStrictEqual(expected);
      expect(toJsonValue(next)).toStrictEqual(JSON.parse(JSON.stringify(next)));
    },
  );

  it("returns values that are already JSON as they are", () => {
    const value = { a: [1, { b: "x" }], c: null, d: false };

    expect(toJsonValue(value)).toBe(value);
    expect(toJsonValue("x")).toBe("x");
    expect(toJsonValue(null)).toBe(null);
  });

  it("leaves object entries out at any depth", () => {
    const result = toJsonValue({
      a: { b: [{ c: undefined, d: () => 1, e: 1 }] },
    }) as { a: { b: object[] } };

    expect(result).toEqual({ a: { b: [{ e: 1 }] } });
    expect(Object.keys(result.a.b[0])).toEqual(["e"]);
  });

  it("copies only the containers on a path to a change and never mutates its input", () => {
    const kept = { x: 1 };
    const changed = { a: undefined, b: 1 };
    const value = { kept, list: [kept, changed] };

    const result = toJsonValue(value) as typeof value;

    expect(result).toEqual({ kept: { x: 1 }, list: [{ x: 1 }, { b: 1 }] });
    expect(result).not.toBe(value);
    expect(result.list).not.toBe(value.list);
    expect(result.kept).toBe(kept);
    expect(result.list[0]).toBe(kept);
    expect(Object.keys(changed)).toEqual(["a", "b"]);
  });

  it("leaves out __proto__ keys without replacing the copy's prototype", () => {
    const result = toJsonValue(
      JSON.parse('{"a":{"__proto__":{"isAdmin":true},"b":1}}'),
    );

    expect(JSON.stringify(result)).toBe('{"a":{"b":1}}');
    expect(prototypeHijacks(result)).toEqual([]);
  });
});

describe("lone surrogates", () => {
  it("toJsonValue replaces them with U+FFFD in strings and keys at any depth", () => {
    expect(toJsonValue(loneSurrogates.next)).toEqual(loneSurrogates.expected);
    expect(toJsonValue(cutEmoji)).toBe("hi \uFFFD");
  });

  it("toJsonValue returns well-formed values as they are, supplementary characters included", () => {
    const value = { name: "hi 🙂", m: { "🙂": ["😀"] } };

    expect(toJsonValue(value)).toBe(value);
  });

  it("toJsonValue keeps the last value of keys that become equal", () => {
    expect(toJsonValue({ "\uD800": 1, "\uFFFD": 2, "\uDC00": 3 })).toEqual({
      "\uFFFD": 3,
    });
  });

  it("jsonEqual compares them in strings as U+FFFD", () => {
    expect(jsonEqual({ s: [cutEmoji] }, { s: ["hi \uFFFD"] })).toBe(true);
    expect(jsonEqual({ s: cutEmoji }, { s: "hi 🙂" })).toBe(false);
  });

  it.each([
    ["hi \uD83D", "hi \uFFFD"],
    ["\uDE42hi", "\uFFFDhi"],
    ["\uDE42\uD83D", "\uFFFD\uFFFD"],
    ["a\uD83D\uD83D\uDE42", "a\uFFFD🙂"],
    ["hi 🙂", "hi 🙂"],
    ["", ""],
  ])(
    "replaces them in %j without toWellFormed, as toWellFormed does",
    (value, expected) => {
      expect(replaceLoneSurrogates(value)).toBe(expected);
      expect(
        (value as unknown as { toWellFormed: () => string }).toWellFormed(),
      ).toBe(expected);
    },
  );
});

describe("jsonEqual", () => {
  it.each(nonJsonWrites)(
    "compares %s as JSON.stringify stores them",
    (_, _before, next, expected) => {
      expect(jsonEqual(next, expected)).toBe(true);
      expect(jsonEqual(expected, next)).toBe(true);
    },
  );

  it("compares a Date as its ISO string and a Map as {}", () => {
    const iso = "1970-01-01T00:00:00.000Z";

    expect(jsonEqual(new Date(0), iso)).toBe(true);
    expect(jsonEqual({ d: [new Date(0)] }, { d: [iso] })).toBe(true);
    expect(jsonEqual(new Date(0), new Date(0))).toBe(true);
    expect(jsonEqual(new Date(0), new Date(1))).toBe(false);
    expect(jsonEqual({ d: new Date(NaN) }, { d: null })).toBe(true);
    expect(jsonEqual(new Map([["a", 1]]), {})).toBe(true);
    expect(jsonEqual({ a: { toJSON: () => undefined } }, {})).toBe(true);
  });

  it("calls toJSON only on values that differ by identity", () => {
    const toJSON = vi.fn(() => "X");
    const shared = { toJSON };

    expect(jsonEqual(shared, shared)).toBe(true);
    expect(jsonEqual({ a: shared }, { a: shared })).toBe(true);
    expect(jsonEqual([shared], [shared])).toBe(true);
    expect(toJSON).not.toHaveBeenCalled();

    expect(jsonEqual({ a: shared }, { a: "X" })).toBe(true);
    expect(toJSON).toHaveBeenCalledWith("a");
  });

  it("tells different values apart at any depth", () => {
    expect(jsonEqual({ a: [{ b: 1 }] }, { a: [{ b: 2 }] })).toBe(false);
    expect(jsonEqual({ a: [1] }, { a: [1, 2] })).toBe(false);
    expect(jsonEqual({ a: 1 }, { a: 1, b: 2 })).toBe(false);
    expect(jsonEqual([1], { 0: 1 })).toBe(false);
    expect(jsonEqual(null, {})).toBe(false);
  });

  it.each(prototypeMemberKeys)(
    "never finds a %s key on an object that lacks it",
    (key) => {
      expect(jsonEqual({ [key]: {} }, {})).toBe(false);
      expect(jsonEqual({}, { [key]: {} })).toBe(false);
      expect(jsonEqual({ a: { [key]: 1 } }, { a: {} })).toBe(false);
      expect(jsonEqual({ [key]: 1 }, { [key]: 1 })).toBe(true);
    },
  );

  it("ignores __proto__ keys and prototypes on both sides", () => {
    const owned = JSON.parse('{"a":1,"__proto__":{"isAdmin":true}}');
    const inherited = Object.assign(Object.create({ isAdmin: true }), {
      a: 1,
    }) as object;

    expect(jsonEqual(owned, { a: 1 })).toBe(true);
    expect(jsonEqual({ a: 1 }, owned)).toBe(true);
    expect(jsonEqual(inherited, { a: 1 })).toBe(true);
    expect(jsonEqual(JSON.parse('{"__proto__":{}}'), {})).toBe(true);
    expect(jsonEqual(JSON.parse('{"__proto__":{}}'), { b: 1 })).toBe(false);
  });
});
