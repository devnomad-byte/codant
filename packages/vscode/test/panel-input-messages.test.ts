import { describe, expect, it } from "vitest";
import type { SessionInputViewWire } from "@codant/api/session-input-view-protocol";
import {
  finishInputRead,
  mergeLocalInput,
  mergeStartedInput,
} from "../src/panel-input-messages.js";
import type { PanelMessage } from "../src/panel-types.js";

const wire = (submissionId: string, turnId = "turn-a"): SessionInputViewWire => ({
  recordId: submissionId,
  taskId: "task-" + submissionId,
  turnId,
  generation: 1,
  submissionId,
  imageCount: 1,
  fileCount: 2,
  version: 1,
  units: 4,
  available: true,
  sha256: "0".repeat(64),
});
const local = (submissionId: string): PanelMessage => ({
  key: "queued-user:" + submissionId,
  role: "user",
  text: "same",
  at: null,
  origin: null,
  streaming: false,
  input: {
    instanceId: "instance",
    sessionId: "session",
    submissionId,
    state: "local",
    local: true,
  },
});
const answer: PanelMessage = {
  key: "assistant",
  role: "assistant",
  text: "answer",
  at: 1,
  origin: { instanceId: "instance", sessionId: "session", turnId: "turn-a", seq: 2 },
  streaming: false,
};

describe("IDE original input identities", () => {
  it("merges a later local handoff into the earlier remote row and keeps queue identity", () => {
    const started = mergeStartedInput([answer], "instance", "session", wire("a"), false);
    const finished = finishInputRead(started.messages, "instance", "session", "a", "same");
    const merged = mergeLocalInput(finished, local("a"));
    expect(merged.map((row) => row.key)).toEqual(["queued-user:a", "assistant"]);
    expect(merged[0]).toMatchObject({
      text: "same",
      input: { taskId: "task-a", turnId: "turn-a", local: true },
    });
  });

  it("merges an earlier local row, preserves its text, and keeps equal texts from distinct submissions", () => {
    const first = mergeStartedInput([answer, local("a")], "instance", "session", wire("a"), false);
    expect(first.local).toBe(true);
    expect(first.messages.map((row) => row.key)).toEqual(["queued-user:a", "assistant"]);
    const unchanged = finishInputRead(first.messages, "instance", "session", "a", "not-local-text");
    const second = mergeStartedInput(unchanged, "instance", "session", wire("b", "turn-b"), false);
    expect(second.messages.filter((row) => row.role === "user")).toHaveLength(2);
    expect(second.messages[0]?.text).toBe("same");
  });

  it("does not merge conflicting original task identities", () => {
    const first = mergeStartedInput([], "instance", "session", wire("a"), false);
    const conflict = mergeStartedInput(
      first.messages,
      "instance",
      "session",
      { ...wire("a"), taskId: "other" },
      false,
    );
    expect(conflict.conflict).toBe(true);
    expect(conflict.messages).toEqual(first.messages);
  });
});
