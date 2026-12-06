/** DDD18 §8.2：api 通道——search 事件类型/字段透传与 query 截断（纯函数）。 */
import { describe, expect, it } from "vitest";

import { sessionEventNotificationSchema, sessionEventTypeSchema } from "../src/protocol.js";
import { SessionEventRouter, toWireSessionEvent } from "../src/session-events.js";
import type { SessionEvent } from "@codant/core/ant";

function baseEvent(type: SessionEvent["type"]): SessionEvent {
  return { sessionId: "s1", turnId: "t1", seq: 1, type, at: 1_000 };
}

describe("W90 schema 与透传", () => {
  it("sessionEventTypeSchema 接受 search/started 与 search/completed", () => {
    expect(sessionEventTypeSchema.parse("search/started")).toBe("search/started");
    expect(sessionEventTypeSchema.parse("search/completed")).toBe("search/completed");
  });

  it("sessionEventNotificationSchema 校验三字段（query/resultCount/searchStatus）", () => {
    const parsed = sessionEventNotificationSchema.parse({
      sessionId: "s1",
      turnId: "t1",
      seq: 1,
      type: "search/completed",
      at: 1,
      query: "glm-4.7",
      resultCount: 3,
      searchStatus: "ok",
    });
    expect(parsed.query).toBe("glm-4.7");
    expect(parsed.resultCount).toBe(3);
    expect(parsed.searchStatus).toBe("ok");
    expect(() =>
      sessionEventNotificationSchema.parse({
        sessionId: "s1",
        turnId: "t1",
        seq: 1,
        type: "search/completed",
        at: 1,
        searchStatus: "bogus",
      }),
    ).toThrow();
  });

  it("toWireSessionEvent：search 字段透传；query 超 120 字截断；失败带 error", () => {
    const started = toWireSessionEvent({
      ...baseEvent("search/started"),
      query: "kimi k3 发布时间",
    });
    expect(started.query).toBe("kimi k3 发布时间");
    const completed = toWireSessionEvent({
      ...baseEvent("search/completed"),
      query: "长".repeat(200),
      resultCount: 5,
      searchStatus: "ok",
    });
    expect(completed.query?.length).toBeLessThanOrEqual(121);
    expect(completed.query?.endsWith("…")).toBe(true);
    const failed = toWireSessionEvent({
      ...baseEvent("search/completed"),
      query: "q",
      resultCount: 0,
      searchStatus: "failed",
      error: "too_many_requests",
    });
    expect(failed.error).toBe("too_many_requests");
    expect(failed.searchStatus).toBe("failed");
  });

  it("非 search 事件不带新字段（零回归）", () => {
    const wire = toWireSessionEvent({
      ...baseEvent("tool/completed"),
      tool: "read_file",
    });
    expect(wire.query).toBeUndefined();
    expect(wire.resultCount).toBeUndefined();
    expect(wire.searchStatus).toBeUndefined();
  });

  it.each(["session", "task"] as const)(
    "routes an unconfirmed search only to the opted-in %s observer",
    (kind) => {
      const router = new SessionEventRouter();
      const old: unknown[] = [],
        current: unknown[] = [];
      const legacy = {
        alive: true,
        protocolVersion: "0.13",
        backlogged: () => false,
        writeNotification: (event: unknown) => old.push(event),
      };
      const modern = {
        alive: true,
        protocolVersion: "0.13",
        supportsSearchStatusEvents: true,
        backlogged: () => false,
        writeNotification: (event: unknown) => current.push(event),
      };
      if (kind === "task") {
        router.bindTask("s1", legacy);
        router.bindTask("s1", modern);
      } else {
        router.bind("s1", legacy);
        router.bind("s1", modern);
      }
      const sink = kind === "task" ? router.sinkForTask("s1") : router.sinkFor("s1");
      sink.emit({ ...baseEvent("search/started"), query: "fixture" });
      sink.emit({
        ...baseEvent("search/completed"),
        seq: 2,
        searchUnconfirmed: true,
        error: "搜索结果未确认",
      });
      sink.emit({ ...baseEvent("turn/completed"), seq: 3, reply: "done" });
      expect(old.map((event) => (event as { seq: number }).seq)).toEqual([1, 3]);
      expect(current.map((event) => (event as { seq: number }).seq)).toEqual([1, 2, 3]);
      expect(sessionEventNotificationSchema.parse(current[1])).toMatchObject({
        error: "搜索结果未确认",
      });
      expect(current[1]).not.toHaveProperty("searchUnconfirmed");
      expect(current[1]).not.toHaveProperty("searchStatus");
    },
  );
});
