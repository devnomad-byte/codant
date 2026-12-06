import { showMemoryUsage } from "./memory-usage-command.js";
import { memoryRecoveryOutput, memoryRecoveryVisible } from "../memory-recovery.js";
import type { DaemonHook } from "./daemon-types.js";
import type { MemoryBrowser } from "./memory-browser.js";

export function runRootMemoryCommand(
  trimmed: string,
  daemonHook: DaemonHook,
  memory: MemoryBrowser,
  addMessage: (text: string) => void,
  setHelpScroll: (value: number) => void,
  setMemoryOpen: (value: boolean) => void,
  ascii: boolean,
  captureScene?: () => () => boolean,
): void {
  {
    const rest = trimmed.slice("/memory".length).trim();
    if (/^recovery(?:\s|$)/u.test(rest)) {
      const current = captureScene?.() ?? (() => true);
      const args = rest.slice("recovery".length).trim();
      void memoryRecoveryOutput(
        args ? args.split(/\s+/u) : [],
        process.cwd(),
        ascii ? "ascii" : "tui",
      )
        .then(({ text, commands }) => {
          if (!current()) return;
          addMessage(text);
          for (const command of commands) addMessage(command);
        })
        .catch((error: unknown) => {
          if (current())
            addMessage(
              (ascii ? "Memory recovery query unconfirmed: " : "记忆候选查询未确认：") +
                memoryRecoveryVisible(
                  error instanceof Error ? error.message : ascii ? "Unknown error" : "未知错误",
                  ascii,
                ),
            );
        });
      return;
    }
    if (/^usage(?:\s|$)/u.test(rest)) {
      void showMemoryUsage(rest.slice("usage".length), daemonHook.memory, addMessage, ascii);
      return;
    }
    // DDD19：/memory rollback <卡id>（日志驱动恢复；manual 卡拒绝）
    if (/^rollback(?:\s|$)/u.test(rest)) {
      const cardId = rest.slice("rollback".length).trim();
      if (cardId.length === 0) {
        addMessage(
          ascii
            ? "Usage: /memory rollback <card-id>. Use the original card ID. Details label escaped IDs."
            : "用法：/memory rollback <卡id>（/memory 面板详情页可复制 id）",
        );
        return;
      }
      void daemonHook
        .memoryRollback(cardId)
        .then((result) => {
          if (result === undefined) {
            addMessage(
              ascii
                ? "Memory rollback was not sent. Daemon disconnected."
                : "未发起回滚：daemon 未连接",
            );
            return;
          }
          if (!result.ok) {
            addMessage(
              ascii
                ? `Memory rollback refused: ${memoryRecoveryVisible(result.reason ?? "Unknown reason", true)}`
                : `回滚被拒绝：${result.reason ?? "未知原因"}`,
            );
            return;
          }
          const originalId = result.restoredId ?? cardId;
          if (ascii) {
            const wasAlreadyReverted = result.reason === "该原变更已完成撤销，未再次修改记忆";
            const confirmation = wasAlreadyReverted
              ? "Memory change was already rolled back. No further change was made."
              : result.action === "removed"
                ? "Memory rollback confirmed. The card was removed."
                : "Memory rollback confirmed. The card was restored.";
            const detail =
              result.reason && !wasAlreadyReverted
                ? ` Detail: ${memoryRecoveryVisible(result.reason, true)}`
                : "";
            addMessage(
              `${confirmation} Original card ID: ${memoryRecoveryVisible(originalId, true)}.${detail}`,
            );
          } else {
            addMessage(
              `${result.reason ?? (result.action === "removed" ? "已回滚：移除该记忆卡" : "已回滚：恢复该记忆卡")}（原卡 id：${originalId}）`,
            );
          }
          void memory.load();
        })
        .catch((error: unknown) => {
          const message = error instanceof Error ? error.message : String(error);
          addMessage(
            ascii
              ? `Memory rollback result unconfirmed: ${memoryRecoveryVisible(message, true)}`
              : `回滚结果未确认：${message}`,
          );
        });
      return;
    }
    if (["write off", "write on", "read off", "read on"].includes(rest)) {
      const field = rest.startsWith("write") ? "write" : "read";
      const enabled = rest.endsWith("on");
      const label = field === "write" ? "写入" : "读取";
      const englishLabel = field === "write" ? "writing" : "reading";
      addMessage(
        ascii
          ? rest === "write off"
            ? "Turning off global memory writing. Waiting for accepted writes to finish..."
            : `Saving the global memory ${englishLabel} setting...`
          : rest === "write off"
            ? "正在关闭全局记忆写入，等待已接受写入完成…"
            : `正在保存全局记忆${label}设置…`,
      );
      void daemonHook
        .memorySet({ [field]: enabled })
        .then((result) => {
          if (enabled && !result[field]) {
            addMessage(
              ascii
                ? `Saved the preference to enable global memory ${englishLabel}. It remains off. Check CODANT_MEMORY=off on the daemon.`
                : `全局记忆${label}开启偏好已保存，当前仍关闭；请检查 daemon 的 CODANT_MEMORY=off。`,
            );
            return;
          }
          const stoppedReading = field === "read" && !result.read;
          const active = result[field];
          addMessage(
            ascii
              ? `Global memory ${englishLabel} is ${active ? "on" : "off"}. Setting saved across connections and restarts.${stoppedReading ? " Future retrieval and injection are off. Existing context is retained." : ""}`
              : `全局记忆${label}已${active ? "开启" : "关闭"}并保存（所有连接及重启生效）${stoppedReading ? "；后续注入/检索已停，已有上下文仍保留。" : ""}`,
          );
        })
        .catch((error: unknown) => {
          const message = error instanceof Error ? error.message : String(error);
          addMessage(
            ascii
              ? `Memory setting result unconfirmed: ${memoryRecoveryVisible(message, true)}`
              : `记忆设置结果未确认：${message}`,
          );
        });
      return;
    }
    if (rest && rest !== "project" && rest !== "user" && rest !== "all") {
      addMessage(
        ascii
          ? "Usage: /memory [project|user|all], /memory recovery list|show, or /memory write|read on|off."
          : "用法：/memory [project|user|all]、/memory recovery list|show 或 /memory write|read on|off",
      );
      return;
    }
    memory.showCatalog();
    setHelpScroll(0);
    setMemoryOpen(true);
    void memory.load(rest === "user" || rest === "all" ? rest : "project");
    return;
  }
}
