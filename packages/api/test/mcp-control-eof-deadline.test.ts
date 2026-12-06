import { PassThrough, Writable } from "node:stream";
import { finished } from "node:stream/promises";
import { expect, it, vi } from "vitest";
import { MCP_META, MCP_MODERN_PROTOCOL_VERSION } from "@codant/core/mcp/protocol";
import { McpStdioLifecycleError, runMcpStdio } from "../src/mcp-stdio.js";
import { MCP_STDIO_WRITE_DEADLINE_MS, McpStdioWriteError } from "../src/mcp-stdio-wire.js";

it("DDD31 EOF uses one deadline while retaining the unfinished physical stdout write", async () => {
  vi.useFakeTimers();
  const input = new PassThrough();
  const callbacks: Array<() => void> = [];
  const output = new Writable({
    write(_chunk, _encoding, callback) {
      callbacks.push(callback);
    },
  });
  const detach = vi.fn(() => Promise.resolve());
  const dispatch = vi.fn((): never => {
    throw new Error("Unexpected handler dispatch");
  });
  let failure: unknown;
  const run = runMcpStdio({ input, output, hostMode: "confirm", detach, dispatch }).catch(
    (error: unknown) => {
      failure = error;
    },
  );

  try {
    const _meta = { [MCP_META.version]: MCP_MODERN_PROTOCOL_VERSION, [MCP_META.capabilities]: {} };
    const frames = [1, 2].map((id) =>
      JSON.stringify({ jsonrpc: "2.0", id, method: "ping", params: { _meta } }),
    );
    input.end(Buffer.from(frames.join("\n") + "\n"));
    await vi.advanceTimersByTimeAsync(0);
    expect(callbacks).toHaveLength(1);
    expect(detach).toHaveBeenCalledOnce();

    await vi.advanceTimersByTimeAsync(MCP_STDIO_WRITE_DEADLINE_MS - 1);
    callbacks.shift()?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(callbacks).toHaveLength(1);
    expect(failure).toBeUndefined();

    await vi.advanceTimersByTimeAsync(1);
    if (!(failure instanceof McpStdioLifecycleError))
      throw new Error("EOF deadline left the original request waiting");
    const write = failure.errors.find(
      (error): error is McpStdioWriteError => error instanceof McpStdioWriteError,
    );
    if (write === undefined) throw new Error("The original write confirmation was lost");
    expect(failure.closeOriginal).toContain(write.confirmOriginal);
    expect(vi.getTimerCount()).toBe(0);
    expect(dispatch).not.toHaveBeenCalled();
    let physicalClosed = false;
    const closed = write.confirmOriginal().then(() => {
      physicalClosed = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(physicalClosed).toBe(false);
    callbacks.shift()?.();
    await closed;
  } finally {
    try {
      for (const callback of callbacks.splice(0)) callback();
      output.end();
      await Promise.all([
        run,
        finished(input, { cleanup: true }),
        finished(output, { cleanup: true }),
      ]);
    } finally {
      vi.useRealTimers();
    }
  }
});
