import { useEffect, useRef, useState } from "react";
import type { Key } from "ink";
import type { DaemonMcp } from "./daemon-mcp.js";
import { McpBrowser } from "./mcp-browser.js";
import type { McpAction } from "./mcp-actions.js";
import type { ScreenModel } from "./view.js";

export type McpEntry =
  | { kind: "list" }
  | { kind: "show" | "tools"; serverId: string }
  | { kind: "tool"; serverId: string; toolId: string }
  | { kind: "action"; action: "reload" }
  | { kind: "action"; action: Exclude<McpAction, "reload">; serverId: string };

export function useMcpPanel(transport: DaemonMcp): {
  open: boolean;
  browser: McpBrowser;
  openPanel: (entry?: McpEntry) => void;
  handleKey: (input: string, key: Key, model: ScreenModel | undefined) => void;
} {
  const [, changed] = useState(0),
    [open, setOpen] = useState(false);
  const ref = useRef<McpBrowser | undefined>(undefined),
    visible = useRef(false),
    command = useRef(0);
  const browser = (ref.current ??= new McpBrowser(transport, () => changed((value) => value + 1)));
  useEffect(() => {
    browser.bind(transport);
  }, [browser, transport]);
  useEffect(
    () => () => {
      visible.current = false;
      ++command.current;
      browser.cancel();
    },
    [browser],
  );
  return {
    open,
    browser,
    openPanel: (entry = { kind: "list" }) => {
      visible.current = true;
      setOpen(true);
      browser.show();
      const original = ++command.current;
      void (async () => {
        let accepted = false;
        if (entry.kind === "list" || (entry.kind === "action" && entry.action === "reload"))
          accepted = await browser.list();
        else if (entry.kind === "show" || entry.kind === "action")
          accepted = await browser.openServer(entry.serverId);
        else {
          accepted = await browser.openTools(entry.serverId);
          if (accepted && entry.kind === "tool" && visible.current && command.current === original)
            accepted = await browser.openTool(entry.toolId);
        }
        if (
          accepted &&
          entry.kind === "action" &&
          visible.current &&
          command.current === original &&
          browser.isCurrent()
        )
          browser.openMenu(entry.action);
      })();
    },
    handleKey: (input, key, model) => {
      if (key.eventType === "release" || key.meta || key.shift || key.super || key.hyper) return;
      if (key.escape || (key.ctrl && input === "g")) {
        ++command.current;
        if (browser.state.menu) browser.closeMenu();
        else if (browser.state.layer !== "servers") void browser.back();
        else {
          visible.current = false;
          browser.cancel();
          setOpen(false);
        }
        return;
      }
      if (key.ctrl) return;
      const proof = model?.mcpSelection,
        viewport = model?.mcpViewport;
      if (input === "r") {
        void browser.retry();
        return;
      }
      if (browser.state.menu) {
        if (proof?.kind !== "action" || proof.owner !== browser.owner) return;
        if (key.upArrow || key.downArrow) browser.moveMenu(key.upArrow ? -1 : 1);
        else if (key.return) void browser.confirmAction(proof);
        return;
      }
      const detail = browser.state.layer === "server" || browser.state.layer === "tool";
      if (input === "a" && (proof?.owner === browser.owner || model?.mcpActionsVisible))
        browser.openMenu();
      else if (
        input === "t" &&
        proof?.kind === "server" &&
        proof.serverId === browser.selectedServer?.serverId
      )
        void browser.openTools(proof.serverId);
      else if (key.upArrow || key.downArrow) {
        const delta = key.upArrow ? -1 : 1;
        if (detail && viewport) browser.scroll(delta, viewport.total, viewport.capacity);
        else if (!detail && proof?.owner === browser.owner) browser.move(delta);
      } else if (key.pageUp || key.pageDown) {
        if (!detail || viewport) void browser.page(key.pageUp ? -1 : 1);
      } else if (key.home) {
        if (!detail || viewport) void browser.home();
      } else if (key.return && proof?.owner === browser.owner) {
        if (
          browser.state.layer === "servers" &&
          proof.kind === "server" &&
          proof.serverId === browser.selectedServer?.serverId
        )
          void browser.openServer(proof.serverId);
        else if (
          browser.state.layer === "tools" &&
          proof.kind === "tool" &&
          proof.toolId === browser.selectedTool?.toolId
        )
          void browser.openTool(proof.toolId);
      }
    },
  };
}
