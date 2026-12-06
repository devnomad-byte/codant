import { describe, expect, it } from "vitest";

import { desktopActionRequirement, desktopActionSchema } from "../src/desktop/action-schema.js";
import {
  DESKTOP_FRAME_BYTES,
  encodeDesktopActionRequest,
  parseDesktopActionReply,
  type DesktopActionRequest,
} from "../src/desktop/action-protocol.js";

// Pure schemas and in-memory byte arrays only; no platform owner or external IO is imported.
const targetId = "d266908e-cb67-41d3-83fc-112ab58b1c12";
const elementId = "06a34e58-af27-498b-8e7d-094947b93659";
const actionId = "4e0ce94e-f2a1-4c07-8a40-47c999e25471";
const grantId = "c88c8b8e-a715-4d61-b87d-7c14620f40a8";
const png =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jZfQAAAAASUVORK5CYII=";
function request(action: DesktopActionRequest["action"]): DesktopActionRequest {
  return { version: 1, id: 1, actionId, grantId, targetRevision: 0, action };
}
function reply(fields: object): Uint8Array {
  return Buffer.from(JSON.stringify({ version: 1, id: 1, actionId, targetId, ...fields }));
}

describe("DDD41 bounded desktop action contract", () => {
  it("preserves an API-return receipt without inventing an OS input queue count", () => {
    const original = request({ kind: "key", targetId, key: "Tab", modifiers: [] });
    const raw = reply({
      outcome: "accepted",
      payload: { kind: "effect", acceptance: "apiReturned" },
    });
    expect(parseDesktopActionReply(raw, original)).toMatchObject({
      outcome: "accepted",
      payload: { kind: "effect", acceptance: "apiReturned" },
    });
    expect(() => parseDesktopActionReply(raw, request({ kind: "capture", targetId }))).toThrow();
    expect(() =>
      parseDesktopActionReply(raw, request({ kind: "clipboardRead", targetId, format: "text" })),
    ).toThrow();
  });
  it("maps complete operations to fixed host capabilities and rejects model authority/code", () => {
    const examples = [
      ["observe", { kind: "capture", targetId }],
      ["observe", { kind: "inspect", targetId }],
      ["windowAction", { kind: "setValue", targetId, elementId, text: "界面文本" }],
      ["desktopInput", { kind: "key", targetId, key: "c", modifiers: ["Control"] }],
      [
        "desktopInput",
        {
          kind: "drag",
          targetId,
          from: { x: -10, y: 0 },
          to: { x: 20, y: 30 },
          button: "left",
          durationMs: 500,
        },
      ],
      ["clipboardRead", { kind: "clipboardRead", targetId, format: "text" }],
      ["clipboardWrite", { kind: "clipboardWrite", targetId, text: "" }],
    ] as const;
    for (const [capability, input] of examples) {
      const action = desktopActionSchema.parse(input);
      expect(desktopActionRequirement(action).capability).toBe(capability);
      for (const forbidden of ["capability", "confirmed", "owner", "agent", "generation", "script"])
        expect(desktopActionSchema.safeParse({ ...input, [forbidden]: true }).success).toBe(false);
    }
    expect(
      desktopActionSchema.safeParse({ kind: "type", targetId, text: "界".repeat(3000) }).success,
    ).toBe(false);
    expect(desktopActionSchema.safeParse({ kind: "type", targetId, text: "\ud800" }).success).toBe(
      false,
    );
    expect(
      desktopActionSchema.safeParse({
        kind: "key",
        targetId,
        key: "c",
        modifiers: ["Control", "Control"],
      }).success,
    ).toBe(false);
  });

  it("requires the original request/target and preserves partial input as unknown", () => {
    const original = request({ kind: "key", targetId, key: "Tab", modifiers: [] });
    expect(JSON.parse(Buffer.from(encodeDesktopActionRequest(original)).toString("utf8"))).toEqual(
      original,
    );
    const accepted = {
      outcome: "accepted",
      payload: { kind: "queued", accepted: 2, requested: 2 },
    };
    expect(parseDesktopActionReply(reply(accepted), original).outcome).toBe("accepted");
    for (const mismatch of [
      { id: 2 },
      { actionId: grantId },
      { targetId: elementId },
      { physicalClosed: true },
    ])
      expect(() =>
        parseDesktopActionReply(reply({ ...accepted, ...mismatch }), original),
      ).toThrow();
    expect(() =>
      parseDesktopActionReply(
        reply({ outcome: "accepted", payload: { kind: "queued", accepted: 1, requested: 2 } }),
        original,
      ),
    ).toThrow(/unknown/);
    const partial = { outcome: "unknown", reason: "partialInput", accepted: 1, requested: 2 };
    expect(parseDesktopActionReply(reply(partial), original)).toMatchObject(partial);
    expect(() => parseDesktopActionReply(reply({ ...partial, requested: 0 }), original)).toThrow();
    expect(() =>
      parseDesktopActionReply(reply({ outcome: "unknown", reason: "partialInput" }), original),
    ).toThrow();
    expect(() =>
      parseDesktopActionReply(
        reply({ outcome: "accepted", payload: { kind: "text", text: "not a key receipt" } }),
        original,
      ),
    ).toThrow();
  });

  it("checks bounded UTF8 and real PNG dimensions before admitting captured bytes", () => {
    const original = request({ kind: "capture", targetId });
    const payload = { kind: "image", mime: "image/png", dataB64: png, width: 1, height: 1 };
    expect(parseDesktopActionReply(reply({ outcome: "accepted", payload }), original).outcome).toBe(
      "accepted",
    );
    for (const changed of [
      { width: 2 },
      { width: 16_384, height: 16_384 },
      { dataB64: "aGVsbG8=" },
    ])
      expect(() =>
        parseDesktopActionReply(
          reply({ outcome: "accepted", payload: { ...payload, ...changed } }),
          original,
        ),
      ).toThrow();
    expect(() =>
      parseDesktopActionReply(new Uint8Array(DESKTOP_FRAME_BYTES + 1), original),
    ).toThrow(/预算/);
    expect(() => parseDesktopActionReply(Uint8Array.from([0xff]), original)).toThrow();
  });

  it("bounds accessibility views and rejects duplicate, missing and cyclic ancestry", () => {
    const original = request({ kind: "inspect", targetId });
    const first = {
      id: elementId,
      parentId: null,
      role: "button",
      name: "继续",
      actions: ["invoke"],
    };
    const tree = (elements: object[]) =>
      reply({ outcome: "accepted", payload: { kind: "tree", elements, omitted: 3 } });
    expect(parseDesktopActionReply(tree([first]), original)).toMatchObject({
      payload: { omitted: 3 },
    });
    for (const elements of [
      [first, first],
      [{ ...first, parentId: grantId }],
      [
        { ...first, parentId: targetId },
        { ...first, id: targetId, parentId: elementId },
      ],
      [{ ...first, name: "x".repeat(8192) }],
    ])
      expect(() => parseDesktopActionReply(tree(elements), original)).toThrow();
  });
});
