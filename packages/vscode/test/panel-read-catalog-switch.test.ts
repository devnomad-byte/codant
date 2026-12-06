import { expect, it } from "vitest";

import type { BridgeClient } from "../src/bridge-client.js";
import { PanelReadController } from "../src/panel-read-controller.js";
import { PanelScene } from "../src/panel-scene.js";

// Only the external bridge port is replaced. The scene, controller and response schema are real.
class RamBridge {
  connected = true;
  generation = 1;
  readonly calls: Array<{
    method: string;
    params: Record<string, unknown>;
    resolve: (value: unknown) => void;
    reject: (reason: unknown) => void;
  }> = [];

  call(method: string, params: Record<string, unknown>): Promise<unknown> {
    return new Promise((resolve, reject) => {
      this.calls.push({ method, params, resolve, reject });
    });
  }
}

function response(id: string) {
  return { data: [{ id, messages: 1, size: 5, updatedAt: 1 }] };
}

function fixture() {
  const scene = new PanelScene(() => undefined);
  const bridge = new RamBridge();
  scene.workspace("D:/fixture", "fixture");
  scene.bind(bridge as unknown as BridgeClient);
  return { scene, bridge, reads: new PanelReadController(scene) };
}

it("reads the new bridge while its previous catalog request remains pending", async () => {
  const { scene, bridge: oldBridge, reads } = fixture();
  const old = reads.catalog("sessions");
  await reads.catalog("archives");
  expect(oldBridge.calls).toHaveLength(1);

  const newBridge = new RamBridge();
  scene.bind(newBridge as unknown as BridgeClient);
  const current = reads.catalog("sessions");
  expect(newBridge.calls).toHaveLength(1);
  expect(newBridge.calls[0]?.method).toBe("session/catalog");
  newBridge.calls[0]?.resolve(response("new-entry"));
  await current;
  expect(scene.snapshot.catalog.value?.entries.map((entry) => entry.id)).toEqual(["new-entry"]);

  oldBridge.calls[0]?.resolve(response("old-entry"));
  await old;
  expect(scene.snapshot.catalog.value?.entries.map((entry) => entry.id)).toEqual(["new-entry"]);
  expect(reads.catalogEntry("new-entry", "sessions")).toBe(true);
  expect(reads.catalogEntry("old-entry", "sessions")).toBe(false);
});

it("keeps the new connection's in-flight guard when an old request fails late", async () => {
  const { scene, bridge, reads } = fixture();
  const old = reads.catalog("sessions");
  bridge.generation++;
  const current = reads.catalog("sessions");
  expect(bridge.calls).toHaveLength(2);

  bridge.calls[0]?.reject(new Error("old connection failed"));
  await old;
  expect(reads.failureCause).toBeUndefined();
  expect(scene.snapshot.catalog.phase).toBe("loading");
  await reads.catalog("sessions");
  expect(bridge.calls).toHaveLength(2);

  bridge.calls[1]?.resolve(response("current-entry"));
  await current;
  expect(scene.snapshot.catalog.value?.entries.map((entry) => entry.id)).toEqual(["current-entry"]);
  expect(reads.catalogEntry("current-entry", "sessions")).toBe(true);
});
