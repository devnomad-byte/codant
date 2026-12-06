import { expect, it, vi } from "vitest";
import { TuiDaemonClient } from "../../src/tui/connection.js";

it("sends the explicit session identity with the mode request", async () => {
  const client = new TuiDaemonClient("unused");
  const call = vi.spyOn(client, "call").mockResolvedValue(undefined);
  try {
    await client.modeSet("plan", "chat-scoped");
    expect(call).toHaveBeenCalledWith("mode/set", { mode: "plan", sessionId: "chat-scoped" });
  } finally {
    call.mockRestore();
    client.disconnect();
  }
});
