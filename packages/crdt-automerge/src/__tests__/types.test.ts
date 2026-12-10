import * as A from "@automerge/automerge";
import { describe, expect, expectTypeOf, it } from "vitest";
import type { CrdtBackend } from "@homeostate/core";
import { createAutomergeBackend, createAutomergeHandle } from "../index.js";

/** A document typed the way Automerge's own docs do, which has no index signature. */
interface SharedRoot {
  shared: { count: number };
}

describe("document types", () => {
  it("accepts an interface-typed handle", () => {
    const backend = createAutomergeBackend(
      createAutomergeHandle<SharedRoot>(),
      "shared",
    );
    expectTypeOf(backend).toEqualTypeOf<CrdtBackend>();
    expect(backend).toBeDefined();
  });

  it("accepts the handle the docs create from A.init()", () => {
    const handle = createAutomergeHandle(A.init());
    const backend = createAutomergeBackend(handle, "shared");
    expectTypeOf(backend).toEqualTypeOf<CrdtBackend>();
    expect(backend).toBeDefined();
  });

  it("accepts a handle created from a typed A.init", () => {
    const backend = createAutomergeBackend(
      createAutomergeHandle(A.init<SharedRoot>()),
      "shared",
    );
    expect(backend).toBeDefined();
  });
});
