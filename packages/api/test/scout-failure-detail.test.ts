import { describe, expect, it } from "vitest";

import { summarizeScoutFailure } from "../src/scout-failure-detail.js";

describe("bounded scout startup failure detail", () => {
  it("keeps preparation, close and cause detail without changing original error references", () => {
    const cause = Object.freeze(new Error("fixture native cause"));
    const preparation = Object.freeze(
      Object.assign(new Error("fixture preparation failed", { cause }), {
        name: "FixturePreparation",
        code: "E_FIXTURE_PREPARE",
      }),
    );
    const closing = Object.freeze(
      Object.assign(new Error("fixture close failed"), {
        reason: "fixture_close_unconfirmed",
      }),
    );
    const outerCause = Object.freeze(new Error("fixture outer cause"));
    const failure = new AggregateError([preparation, closing], "fixture startup failed", {
      cause: outerCause,
    });
    const originalErrors = Object.freeze(failure.errors as readonly Error[]);
    Object.freeze(failure);
    const result = summarizeScoutFailure(failure);
    expect(result.truncated).toBe(false);
    expect(result.summary.length).toBeLessThanOrEqual(2400);
    expect(failure.errors).toBe(originalErrors);
    expect(failure.errors[0]).toBe(preparation);
    expect(failure.errors[1]).toBe(closing);
    expect(failure.cause).toBe(outerCause);
    expect(preparation.cause).toBe(cause);
    expect(preparation.message).toBe("fixture preparation failed");
    // Snapshot only stable caller-supplied text, independent of diagnostic labels and delimiters.
    const facts =
      result.summary.match(
        /fixture (?:native cause|outer cause|preparation failed|close failed|startup failed)|E_FIXTURE_PREPARE|fixture_close_unconfirmed/gu,
      ) ?? [];
    expect([...new Set(facts)].sort().join("\n")).toMatchInlineSnapshot(`
      "E_FIXTURE_PREPARE
      fixture close failed
      fixture native cause
      fixture outer cause
      fixture preparation failed
      fixture startup failed
      fixture_close_unconfirmed"
    `);
  });

  it("does not evaluate accessors or coercion hooks and bounds cyclic, deep and wide graphs", () => {
    let calls = 0;
    const forbidden = (): never => {
      calls++;
      throw new Error("fixture accessor/coercion executed");
    };
    const poison = new Error("unused");
    for (const key of ["stack", "name", "message", "errors", "cause", "code", "reason"])
      Object.defineProperty(poison, key, { configurable: true, get: forbidden });
    Object.defineProperties(poison, {
      toString: { value: forbidden },
      toJSON: { value: forbidden },
      [Symbol.toPrimitive]: { value: forbidden },
    });
    const indexed: unknown[] = [poison, new Error("fixture readable sibling")];
    Object.defineProperty(indexed, "0", { get: forbidden });
    const wrapper = Object.assign(new Error("fixture accessors"), {
      errors: indexed,
      cause: poison,
    });
    const hostile = summarizeScoutFailure(wrapper);
    expect(calls).toBe(0);
    expect(hostile.summary).toContain("fixture readable sibling");
    expect(hostile.summary.length).toBeLessThanOrEqual(2400);

    const cycle = new Error("fixture repeated root");
    Object.defineProperty(cycle, "cause", { value: cycle });
    const cyclic = summarizeScoutFailure(cycle);
    expect(cyclic.summary).toContain("fixture repeated root");
    expect(cyclic.summary).not.toBe(
      summarizeScoutFailure(new Error("fixture repeated root")).summary,
    );
    expect(cyclic.summary.length).toBeLessThanOrEqual(2400);

    let deep = new Error("DEPTH_8");
    for (let index = 7; index >= 0; index--) deep = new Error(`DEPTH_${index}`, { cause: deep });
    const depth = summarizeScoutFailure(deep);
    expect(depth.truncated).toBe(true);
    expect(depth.summary).toContain("DEPTH_0");
    expect(depth.summary).not.toContain("DEPTH_5");
    expect(depth.summary).not.toContain("DEPTH_8");

    const nodes = summarizeScoutFailure(
      new AggregateError(
        Array.from(
          { length: 30 },
          (_, index) => new Error(`NODE_${String(index).padStart(2, "0")}`),
        ),
        "fixture wide root",
      ),
    );
    expect(nodes.truncated).toBe(true);
    expect(nodes.summary.match(/NODE_\d{2}/gu)?.length ?? 0).toBeLessThanOrEqual(15);
    expect(nodes.summary.length).toBeLessThanOrEqual(2400);
    const longCauses = Array.from(
      { length: 8 },
      (_, index) =>
        new Error(
          index === 7 ? "fixture final close preserved" : `long cause ${index}: ${"x".repeat(500)}`,
        ),
    );
    const finalClose = summarizeScoutFailure(
      new AggregateError(longCauses, "fixture first and last"),
    );
    expect(finalClose.summary).toContain("long cause 0");
    expect(finalClose.summary).toContain("fixture final close preserved");
    expect(finalClose.summary.length).toBeLessThanOrEqual(2400);
    const chars = summarizeScoutFailure(new Error("z".repeat(4000)));
    expect(chars.truncated).toBe(true);
    expect(chars.summary).toContain("z".repeat(100));
    expect(chars.summary.length).toBeLessThanOrEqual(2400);
    expect(calls).toBe(0);
  });

  it("redacts complete credential shapes before clipping and omits overlong messages entirely", () => {
    const secrets = [
      "FAKE_URL_PASSWORD_123456",
      "FAKE_URL_KEY_123456",
      "FAKE_BEARER_123456",
      "FAKE_API_KEY_123456",
      "sk-FAKE_CREDENTIAL_1234567890",
    ];
    const error = Object.assign(
      new Error(
        [
          `https://fixture-user:${secrets[0]}@example.test/path?api_key=${secrets[1]}&q=ordinary`,
          `Authorization: Bearer ${secrets[2]}`,
          `api_key=${secrets[3]}`,
          secrets[4],
        ].join("\n"),
      ),
      { code: `api_key=${secrets[3]}`, reason: `Authorization: Bearer ${secrets[2]}` },
    );
    const redacted = summarizeScoutFailure(error);
    for (const secret of secrets) expect(redacted.summary).not.toContain(secret);
    expect(redacted.summary).not.toContain("fixture-user");
    expect(redacted.summary).toContain("example.test/path");
    expect(redacted.summary).toContain("q=ordinary");
    expect(redacted.summary).toContain("[REDACTED_SECRET]");

    const crossing = summarizeScoutFailure(
      new Error(`${"x".repeat(300)} Authorization: Bearer ${"FAKE_BOUNDARY_TOKEN_".repeat(100)}`),
    );
    expect(crossing.summary).not.toContain("FAKE_BOUNDARY");
    expect(crossing.summary).toContain("[REDACTED_SECRET]");
    expect(crossing.summary.length).toBeLessThanOrEqual(2400);
    const omitted = summarizeScoutFailure(
      new AggregateError(
        [
          new Error(`OVERLONG_HEAD_${"a".repeat(8200)}_OVERLONG_TAIL`),
          new Error("fixture short reason preserved"),
        ],
        "fixture oversized message",
      ),
    );
    expect(omitted.truncated).toBe(true);
    expect(omitted.summary).not.toContain("OVERLONG_HEAD");
    expect(omitted.summary).not.toContain("OVERLONG_TAIL");
    expect(omitted.summary).toContain("fixture short reason preserved");
    expect(omitted.summary.length).toBeLessThanOrEqual(2400);
  });
});
