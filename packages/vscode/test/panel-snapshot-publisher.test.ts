import { describe, expect, it } from "vitest";

import { PanelSnapshotPublisher } from "../src/panel-snapshot-publisher.js";
import type { PanelSnapshot } from "../src/panel-types.js";

interface Receipt {
  readonly snapshot: PanelSnapshot;
  resolve(value: boolean): void;
  reject(error: Error): void;
}

class TestView {
  visible = true;
  calls = 0;
  active = 0;
  maximum = 0;
  throwNext = false;
  readonly receipts: Receipt[] = [];
  readonly webview = {
    postMessage: (snapshot: PanelSnapshot): Promise<boolean> => {
      this.calls++;
      if (this.throwNext) {
        this.throwNext = false;
        throw new Error("original page unavailable");
      }
      this.active++;
      this.maximum = Math.max(this.maximum, this.active);
      let resolve!: (value: boolean) => void;
      let reject!: (error: Error) => void;
      const result = new Promise<boolean>((accept, fail) => {
        resolve = accept;
        reject = fail;
      });
      void result.then(
        () => this.active--,
        () => this.active--,
      );
      this.receipts.push({ snapshot, resolve, reject });
      return result;
    },
  };
}

function snapshot(viewId: string): PanelSnapshot {
  return {
    version: 1,
    kind: "snapshot",
    viewId,
    sceneRevision: 0,
    sessionId: null,
  } as PanelSnapshot;
}

async function settle(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

describe("IDE original view snapshot delivery", () => {
  it("keeps one send in flight and sends only the newest complete host snapshot next", async () => {
    const publisher = new PanelSnapshotPublisher(),
      view = new TestView(),
      first = snapshot("first"),
      second = snapshot("second"),
      latest = snapshot("latest");
    publisher.attach(view);
    publisher.publish(first);
    publisher.publish(second);
    publisher.publish(latest);
    expect(view.receipts.map((item) => item.snapshot)).toEqual([first]);

    view.receipts[0]?.resolve(true);
    await settle();
    expect(view.receipts.map((item) => item.snapshot)).toEqual([first, latest]);
    expect(view.maximum).toBe(1);
    view.receipts[1]?.resolve(true);
    await settle();
    expect(view.active).toBe(0);
  });

  it("does not let a replaced page's late receipt affect the new view", async () => {
    const publisher = new PanelSnapshotPublisher(),
      old = new TestView(),
      current = new TestView(),
      currentSnapshot = snapshot("current");
    publisher.attach(old);
    publisher.publish(snapshot("old"));
    publisher.attach(current);
    publisher.publish(currentSnapshot);
    expect(old.active).toBe(1);
    expect(current.active).toBe(1);

    old.receipts[0]?.reject(new Error("old page closed"));
    await settle();
    expect(current.receipts.map((item) => item.snapshot)).toEqual([currentSnapshot]);
    expect(current.active).toBe(1);
    current.receipts[0]?.resolve(true);
    await settle();
    expect(current.active).toBe(0);
  });

  it("waits for the original send when the same view object hosts a new page", async () => {
    const publisher = new PanelSnapshotPublisher(),
      view = new TestView(),
      next = snapshot("new-page");
    publisher.attach(view);
    publisher.publish(snapshot("old-page"));
    publisher.attach(view);
    publisher.publish(next);
    expect(view.receipts).toHaveLength(1);

    view.receipts[0]?.resolve(false);
    await settle();
    expect(view.receipts.map((item) => item.snapshot.viewId)).toEqual(["old-page", "new-page"]);
    expect(view.maximum).toBe(1);
    view.receipts[1]?.resolve(true);
    await settle();
  });

  it("retains the latest state after false or failure until ready or visible", async () => {
    const publisher = new PanelSnapshotPublisher(),
      view = new TestView();
    publisher.attach(view);
    publisher.publish(snapshot("not-delivered"));
    view.receipts[0]?.resolve(false);
    await settle();
    publisher.publish(snapshot("newer"));
    expect(view.calls).toBe(1);

    view.visible = false;
    publisher.resume(view, snapshot("hidden-latest"));
    expect(view.calls).toBe(1);
    view.visible = true;
    publisher.resume(view, snapshot("visible-latest"));
    expect(view.receipts[1]?.snapshot.viewId).toBe("visible-latest");
    view.receipts[1]?.reject(new Error("page was reset"));
    await settle();
    publisher.publish(snapshot("after-rejection"));
    expect(view.calls).toBe(2);
    publisher.ready(view);
    expect(view.calls).toBe(2);
    publisher.publish(snapshot("ready-latest"));
    expect(view.receipts[2]?.snapshot.viewId).toBe("ready-latest");
    view.receipts[2]?.resolve(true);
    await settle();
    expect(view.maximum).toBe(1);
  });

  it("honors a ready signal that arrives before the old send reports failure", async () => {
    const publisher = new PanelSnapshotPublisher(),
      view = new TestView();
    publisher.attach(view);
    publisher.publish(snapshot("initial"));
    publisher.ready(view);
    publisher.publish(snapshot("ready"));
    publisher.publish(snapshot("newest"));
    view.receipts[0]?.resolve(false);
    await settle();
    expect(view.receipts.map((item) => item.snapshot.viewId)).toEqual(["initial", "newest"]);
    expect(view.maximum).toBe(1);
    view.receipts[1]?.resolve(true);
    await settle();
  });

  it("handles synchronous send failures and ignores disposed-view callbacks", async () => {
    const publisher = new PanelSnapshotPublisher(),
      view = new TestView();
    publisher.attach(view);
    view.throwNext = true;
    publisher.publish(snapshot("initial"));
    await settle();
    publisher.publish(snapshot("pending"));
    expect(view.calls).toBe(1);
    publisher.resume(view, snapshot("recovered"));
    expect(view.receipts[0]?.snapshot.viewId).toBe("recovered");
    publisher.detach(view);
    publisher.publish(snapshot("not-sent"));
    view.receipts[0]?.resolve(true);
    await settle();
    expect(view.calls).toBe(2);
    expect(view.active).toBe(0);
  });
});
