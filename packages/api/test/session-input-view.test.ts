import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";

import { SessionInputViews } from "../src/session-input-view.js";
import type { SessionInputViewChange } from "../src/session-input-view.js";

const id = "chat-one";
const message = (sessionOwner: object, taskId: string, text: string) => ({
  sessionOwner,
  sessionId: id,
  taskId,
  turnId: `turn-${taskId}`,
  generation: 1,
  submissionId: `submission-${taskId}`,
  imageCount: 0,
  fileCount: 0,
  text,
});

describe("started input projection", () => {
  it("keeps original UTF-16 units behind the original owner and sends metadata only", () => {
    const views = new SessionInputViews();
    const owner = {},
      observer = vi.fn();
    views.observe(id, owner, observer, vi.fn());
    const text = `内容\\\"😀\ud800${"x".repeat(4100)}`;
    const original = { ...message(owner, "one", text), images: [{ dataB64: "private-image" }] };
    views.publish(original);
    const snapshot = views.snapshot(id, owner);
    const input = snapshot.inputs[0];
    expect(input?.sha256).toBe(createHash("sha256").update(text, "utf16le").digest("hex"));
    expect(JSON.stringify(observer.mock.calls)).not.toContain("private-image");
    expect(JSON.stringify(observer.mock.calls)).not.toContain(text.slice(0, 10));
    if (input === undefined) throw new Error("missing input");
    const selector = { epoch: snapshot.epoch, ...input };
    const first = views.read(id, owner, selector, 0, 5);
    const second = views.read(id, owner, selector, first.nextOffset ?? -1, 4096);
    const third = views.read(id, owner, selector, second.nextOffset ?? -1, 4096);
    expect(first.text + second.text + third.text).toBe(text);
    expect(third.nextOffset).toBeUndefined();
    expect(() => views.read(id, {}, selector, 0, 5)).toThrow(/unavailable/);
    expect(() => views.read(id, owner, { ...selector, generation: 2 }, 0, 5)).toThrow(
      /unavailable/,
    );
  });

  it("marks eviction gaps and rejects stale epochs, versions and impossible cursors", () => {
    const views = new SessionInputViews({ entries: 2, units: 10 });
    const owner = {},
      changes = vi.fn((change: SessionInputViewChange) => change.reason);
    const stop = views.observe(id, owner, changes, vi.fn());
    views.publish(message(owner, "one", "1111"));
    const first = views.snapshot(id, owner);
    views.publish(message(owner, "two", "2222"));
    views.publish(message(owner, "three", "3333"));
    const current = views.snapshot(id, owner);
    expect(current.gap).toBe(true);
    expect(current.historyUnknown).toBe(true);
    expect(current.droppedThrough).toBe(first.inputs[0]?.version);
    expect(changes.mock.calls.map(([change]) => change.reason)).toEqual([
      "started",
      "started",
      "evicted",
      "started",
    ]);
    expect(() =>
      views.snapshot(id, owner, { epoch: first.epoch, version: first.version }, 0),
    ).toThrow(/changed/);
    expect(() =>
      views.snapshot(
        id,
        owner,
        { epoch: current.epoch, version: current.version },
        current.version + 1,
      ),
    ).toThrow(/cursor/);
    const selector = first.inputs[0];
    if (selector === undefined) throw new Error("missing original input");
    expect(() => views.read(id, owner, { epoch: first.epoch, ...selector }, 0, 2)).toThrow(
      /unavailable/,
    );
    stop();
  });

  it("does not retain an oversize body or silently retain a failed observer", () => {
    const views = new SessionInputViews({ entries: 2, units: 2 });
    const owner = {},
      failed = vi.fn(),
      good = vi.fn();
    views.observe(
      id,
      owner,
      () => {
        throw new Error("private content");
      },
      failed,
    );
    views.observe(id, owner, good, vi.fn());
    views.publish(message(owner, "large", "larger than budget"));
    expect(failed).toHaveBeenCalledOnce();
    expect(good).toHaveBeenCalledOnce();
    const snapshot = views.snapshot(id, owner);
    expect(snapshot.inputs[0]).toMatchObject({ available: false, units: 18 });
    expect(snapshot.inputs[0]).not.toHaveProperty("sha256");
    const input = snapshot.inputs[0];
    if (input === undefined) throw new Error("missing input");
    expect(() => views.read(id, owner, { epoch: snapshot.epoch, ...input }, 0, 2)).toThrow(
      /unavailable/,
    );
  });

  it("does not confuse a recreated session with the same textual id", () => {
    const views = new SessionInputViews({ entries: 1, units: 10 });
    const firstOwner = {},
      secondOwner = {};
    views.publish(message(firstOwner, "one", "old"));
    const first = views.snapshot(id, firstOwner);
    views.publish(message(secondOwner, "two", "new"));
    views.observe(id, secondOwner, vi.fn(), vi.fn());
    const next = views.snapshot(id, secondOwner);
    expect(next.epoch).not.toBe(first.epoch);
    expect(next.historyUnknown).toBe(true);
    expect(() =>
      views.snapshot(id, secondOwner, { epoch: first.epoch, version: first.version }, 0),
    ).toThrow(/changed/);
    const input = first.inputs[0];
    if (input === undefined) throw new Error("missing original input");
    expect(() => views.read(id, secondOwner, { epoch: first.epoch, ...input }, 0, 3)).toThrow(
      /unavailable/,
    );
  });
});
