import { describe, expect, it } from "vitest";

import { backoffDelayMs, BridgeClient } from "../src/bridge-client.js";

/** 原 readBridgeLock/{port,pid} 自动发现已退役；此处只核显式连接前的公共行为。 */
describe("DDD31 B2：显式桥记录消费", () => {
  it("选择记录不自动连接，未就绪请求保留 not_sent，原关闭 Promise 可重复等待", async () => {
    const notifications: string[] = [];
    const bridge = new BridgeClient("C:\\selected\\ide-bridge.json", {
      onStatus: (status) => notifications.push(status),
      onSessionEvent: () => notifications.push("session/event"),
      onSwarmEvent: () => notifications.push("swarm/event"),
      onApprovalRequest: () => notifications.push("approval/request"),
    });
    expect(bridge.generation).toBe(0);
    expect(bridge.connected).toBe(false);
    expect(bridge.negotiated).toBeUndefined();
    await expect(bridge.call("daemon/initialize", {})).rejects.toMatchObject({
      name: "BridgeCallError",
      kind: "not_sent",
    });
    expect(notifications).toEqual([]);
    const closing = bridge.close();
    expect(bridge.close()).toBe(closing);
    await closing;
    expect(bridge.connected).toBe(false);
    await expect(bridge.call("daemon/initialize", {})).rejects.toMatchObject({
      name: "BridgeCallError",
      kind: "not_sent",
    });
    expect(notifications).toEqual([]);
  });
});

describe("DDD31 B2：重连退避", () => {
  it("1s/2s/5s 封顶", () => {
    expect(backoffDelayMs(1)).toBe(1000);
    expect(backoffDelayMs(2)).toBe(2000);
    expect(backoffDelayMs(3)).toBe(5000);
    expect(backoffDelayMs(99)).toBe(5000);
  });
});
