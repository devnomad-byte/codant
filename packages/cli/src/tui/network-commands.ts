import type { RefObject } from "react";
import { NetworkClientError } from "@codant/api/network-client";
import type { Composer } from "./composer.js";
import type { DaemonHook } from "./daemon-types.js";
import { asciiSubmissionDetail } from "./daemon-submission.js";
import { networkStatusText } from "../network-status-view.js";

const asciiErrors: Record<NetworkClientError["kind"], string> = {
  not_sent:
    "Network status request was not sent. Connect to a supported daemon and retry /network.",
  unknown: "Network status is unconfirmed. Retry /network to read the complete status.",
  invalid_response:
    "Network status or snapshot is invalid. Read from the first page with /network.",
};

/** Read-only local command; it never submits a model prompt or consumes attachments. */
export function runNetworkCommand(options: {
  text: string;
  daemon: Pick<DaemonHook, "networkStatus">;
  composerRef: RefObject<Composer>;
  addMessage(text: string): void;
  ascii?: boolean;
}): boolean {
  if (!/^\s*\/network(?=\s|$)/u.test(options.text)) return false;
  const ascii = options.ascii === true;
  const args = options.text.trim().split(/\s+/u);
  if (
    /[\r\n]/u.test(options.text) ||
    args.length > 2 ||
    (args[1] !== undefined && args[1] !== "status" && args[1] !== "help")
  ) {
    options.addMessage(
      ascii
        ? "Usage: /network [status|help]. Read-only status, attachments kept."
        : "用法：/network [status|help]；只读完整配置，原附件保留。",
    );
    return true;
  }
  if (options.composerRef.current.text === options.text) options.composerRef.current.clear();
  if (args[1] === "help") {
    options.addMessage(
      ascii
        ? "/network reads the complete tool network status and rules. PgUp/PgDn to scroll. Configuration changes require a daemon restart."
        : "/network读取当前daemon的完整工具网络状态和规则；PgUp/PgDn浏览。配置修改需重启daemon，不改变审批或文件权限。",
    );
    return true;
  }
  options.addMessage(
    ascii ? "Reading the complete network status..." : "正在读取当前daemon的完整网络状态…",
  );
  void options.daemon.networkStatus().then(
    (result) =>
      options.addMessage(
        networkStatusText(result, ascii) +
          (ascii
            ? "\n/network to refresh | PgUp/PgDn to scroll."
            : "\n/network重查；PgUp/PgDn浏览完整输出。"),
      ),
    (error: unknown) => {
      if (ascii) {
        const text =
          error instanceof NetworkClientError
            ? asciiErrors[error.kind]
            : "Network status is unconfirmed. " +
              (error instanceof Error
                ? asciiSubmissionDetail(error.message)
                : "Reconnect and retry /network.");
        options.addMessage(text);
        return;
      }
      options.addMessage(
        "网络状态未确认：" +
          (error instanceof Error ? error.message : "请重连daemon后再用/network读取。"),
      );
    },
  );
  return true;
}
