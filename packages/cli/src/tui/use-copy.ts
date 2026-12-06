import { useEffect, useRef } from "react";
import { useStdout } from "ink";
import { parseCopyCommand } from "./copy-command.js";
import { latestCompleteCopy } from "./copy-source.js";
import type { CopyController } from "./copy-controller.js";
import type { Composer } from "./composer.js";
import type { Message } from "./view.js";
import type { HistoryBrowser } from "./history-browser.js";

export function useCopy(
  copy: CopyController,
  messages: readonly Message[],
  composer: Composer,
  sessionId: string | undefined,
  history: HistoryBrowser,
  showHistory: () => void,
  changed: () => void,
) {
  const { stdout } = useStdout();
  const previous = useRef({ sessionId, text: "" });
  if (previous.current.sessionId !== sessionId) previous.current = { sessionId, text: "" };
  if (composer.text.trim() && !composer.text.trimStart().startsWith("/"))
    previous.current.text = composer.text;
  useEffect(() => {
    const release = copy.subscribe(changed);
    return () => {
      release();
      copy.dismiss();
    };
  }, [copy, changed]);
  const command = (text: string): boolean => {
    try {
      const parsed = parseCopyCommand(text, copy.ascii);
      if (!parsed) return false;
      if (!copy.sources(messages, previous.current.text, sessionId)) return true;
      composer.clear();
      if (parsed.target === "select") return true;
      const id = parsed.target === "last" ? latestCompleteCopy(messages)?.id : parsed.target;
      if (!id)
        copy.notice(
          copy.ascii
            ? "No complete reply yet. Use /copy select for other sources."
            : "还没有完整模型回答；/copy select 可明确选择生成片段或恢复预览。",
        );
      else copy.copy(id, stdout, parsed.selector);
    } catch (error) {
      copy.notice(
        error instanceof Error
          ? error.message
          : copy.ascii
            ? "Invalid copy command."
            : "复制命令无效。",
      );
    }
    return true;
  };
  return {
    command,
    latest: () => {
      if (!copy.sources(messages, composer.text || previous.current.text, sessionId)) return;
      const id = latestCompleteCopy(messages)?.id;
      if (id) copy.copy(id, stdout);
      else
        copy.notice(
          copy.ascii
            ? "No complete reply yet. Choose another copy source."
            : "还没有完整模型回答；可从来源列表明确选择片段或恢复预览。",
        );
    },
    selected: (id: string) => copy.copy(id, stdout),
    history: () => {
      const id = copy.state.sessionId;
      if (!id || copy.state.pending) return;
      copy.dismiss();
      showHistory();
      void history.viewSession(id);
    },
  };
}
