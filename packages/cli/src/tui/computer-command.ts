import { useEffect, useRef } from "react";
import { parseComputerCommand, type ComputerCommand } from "../computer-command.js";
import type { DaemonHook } from "./daemon-types.js";
import type { Composer } from "./composer.js";

/** Both the CLI allow entry and slash commands use this same live TUI connection. */
export function useComputerCommand(
  daemon: DaemonHook,
  composer: Composer,
  report: (text: string) => void,
  initial?: Extract<ComputerCommand, { kind: "allow" }>,
) {
  const started = useRef(false);
  useEffect(() => {
    if (
      !initial ||
      started.current ||
      daemon.state.status !== "connected" ||
      !daemon.state.sessionId
    )
      return;
    started.current = true;
    void daemon.computer.command(initial, composer);
  }, [daemon, composer, initial]);
  return (text: string): boolean => {
    if (!/^\s*\/computer(?:\s|$)/u.test(text)) return false;
    try {
      const command = parseComputerCommand(text.trim().split(/\s+/u).slice(1));
      composer.clear();
      void daemon.computer.command(command, composer);
    } catch (error) {
      report(error instanceof Error ? error.message : "宿主命令无效，原稿保留。");
    }
    return true;
  };
}
