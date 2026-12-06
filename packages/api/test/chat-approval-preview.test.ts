import { createConnection } from "node:net";
import type { Socket } from "node:net";
import { PassThrough } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { DaemonChannel } from "../src/chat.js";

vi.mock("node:net", () => ({ createConnection: vi.fn() }));
const channels: DaemonChannel[] = [];
afterEach(() => {
  for (const channel of channels.splice(0)) channel.close();
  vi.restoreAllMocks();
}); // In-memory transport, no daemon, model, tool, process or filesystem.

it.each(["proposed old/new", undefined])(
  "preserves optional preview=%s on the explicit chat channel",
  (preview) => {
    const stream = new PassThrough();
    // The channel only uses Duplex data/write/destroy here; no socket connection is attempted.
    vi.mocked(createConnection).mockReturnValue(stream as unknown as Socket);
    const channel = new DaemonChannel("unused");
    channels.push(channel);
    const received: unknown[] = [];
    channel.onApprovalRequest = (request) => received.push(request);
    const request = {
      approvalId: "one",
      tool: "edit_file",
      path: "source.ts",
      ...(preview === undefined ? {} : { preview }),
    };
    stream.emit(
      "data",
      Buffer.from(JSON.stringify({ method: "approval/request", params: request }) + "\n"),
    );
    expect(received).toEqual([request]);
  },
);
