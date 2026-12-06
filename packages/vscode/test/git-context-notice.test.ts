import { expect, it } from "vitest";
import { GIT_CONTEXT_UNAVAILABLE_SUMMARY } from "@codant/api/protocol";
import type { BridgeClient } from "../src/bridge-client.js";
import { PanelScene } from "../src/panel-scene.js";

it("shows the Git notice only for the current session and original event", () => {
  const scene = new PanelScene(() => undefined);
  const client = { connected: true, generation: 1 } as unknown as BridgeClient;
  scene.bind(client);
  scene.selected("session", false, "confirm");
  const notice = {
    sessionId: "session",
    turnId: "turn",
    seq: 1,
    at: 1,
    type: "model/started" as const,
    summary: GIT_CONTEXT_UNAVAILABLE_SUMMARY,
  };
  scene.event(client, notice);
  scene.event(client, notice);
  scene.event(client, { ...notice, sessionId: "other", seq: 2 });
  expect(scene.snapshot.messages).toHaveLength(1);
  expect(scene.snapshot.messages[0]).toMatchObject({
    role: "system",
    text: GIT_CONTEXT_UNAVAILABLE_SUMMARY,
    origin: { sessionId: "session", turnId: "turn", seq: 1 },
  });
});
