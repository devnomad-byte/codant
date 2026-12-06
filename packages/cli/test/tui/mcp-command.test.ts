/** DDD23: the actual MCP command route preserves invalid drafts and preselects operations. */
import { describe, expect, it } from "vitest";
import { Composer } from "../../src/tui/composer.js";
import { runMcpCommand } from "../../src/tui/mcp-commands.js";
import type { McpEntry, useMcpPanel } from "../../src/tui/mcp-panel.js";

describe("W-M10 /mcp command", () => {
  it("routes through the current panel entry without dispatching an operation", () => {
    const entries: McpEntry[] = [],
      messages: string[] = [];
    const composer = new Composer();
    const state = { loading: false, operating: false };
    const panel = {
      browser: { state },
      openPanel: (entry: McpEntry) => entries.push(entry),
    } as unknown as ReturnType<typeof useMcpPanel>;
    const invoke = (text: string) => {
      composer.clear();
      composer.insert(text);
      return runMcpCommand({
        text,
        panel,
        composerRef: { current: composer },
        addMessage: (text) => messages.push(text),
      });
    };
    expect(invoke("/mcp show server_1")).toBe(true);
    expect(entries).toEqual([{ kind: "show", serverId: "server_1" }]);
    expect(composer.text).toBe("");
    expect(invoke("/mcp disable server_1")).toBe(true);
    expect(entries[1]).toEqual({ kind: "action", action: "disable", serverId: "server_1" });
    expect(invoke("/mcp tool server_1")).toBe(true);
    expect(composer.text).toBe("/mcp tool server_1");
    expect(entries).toHaveLength(2);
    state.operating = true;
    expect(invoke("/mcp reload")).toBe(true);
    expect(composer.text).toBe("/mcp reload");
    expect(entries).toHaveLength(2);
    expect(invoke("/mcp list")).toBe(true);
    expect(entries[2]).toEqual({ kind: "list" });
    expect(invoke("ordinary draft")).toBe(false);
    expect(composer.text).toBe("ordinary draft");
    expect(messages).toHaveLength(2);
  });

  it("MCP ASCII help and in-flight notices keep the original command behavior", () => {
    const entries: McpEntry[] = [],
      messages: string[] = [];
    const composer = new Composer();
    const state = { loading: false, operating: false };
    const panel = {
      browser: { state },
      openPanel: (entry: McpEntry) => entries.push(entry),
    } as unknown as ReturnType<typeof useMcpPanel>;
    const invoke = (text: string, ascii: boolean) => {
      composer.clear();
      composer.insert(text);
      return runMcpCommand({
        text,
        panel,
        composerRef: { current: composer },
        addMessage: (value) => messages.push(value),
        ascii,
      });
    };
    expect(invoke("/mcp help", true)).toBe(true);
    expect(composer.text).toBe("");
    expect(messages.at(-1)).toContain("MCP management:");
    expect(messages.at(-1)).toMatch(/^[\x20-\x7e]+$/u);
    expect(invoke("/mcp tool server_1", true)).toBe(true);
    expect(composer.text).toBe("/mcp tool server_1");
    expect(messages.at(-1)).toContain("MCP management:");
    state.operating = true;
    expect(invoke("/mcp reload", true)).toBe(true);
    expect(composer.text).toBe("/mcp reload");
    expect(messages.at(-1)).toContain("awaiting a receipt");
    expect(entries).toEqual([]);
    expect(invoke("/mcp help", false)).toBe(true);
    expect(messages.at(-1)).toContain("MCP完整管理");
  });
});
