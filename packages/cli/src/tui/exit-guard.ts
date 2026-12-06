import { useCallback, useEffect, useRef, useState, type RefObject } from "react";

type ExitIntent = "quit" | "exit";
interface ExitGuardOptions {
  ascii?: boolean;
  signalExit?: RefObject<(() => void) | undefined>;
  hasVolatileInputs(): boolean;
  hasDraft(): boolean;
  canConfirm(owner: object): boolean;
  exit(): void;
  saveAndExit(): Promise<void>;
}

/** A local confirmation never cancels a Task or grants an approval. */
export function useExitGuard(options: ExitGuardOptions) {
  const pending = useRef<{ intent: ExitIntent; volatile: boolean; owner: object } | undefined>(
    undefined,
  );
  const [confirmation, setConfirmation] = useState<typeof pending.current>(undefined);
  const cancelExit = useCallback((): void => {
    pending.current = undefined;
    setConfirmation(undefined);
  }, []);
  const requestExit = useCallback(
    (intent?: ExitIntent): void => {
      // A repeated slash command is not the explicit second Ctrl+C.
      const original = pending.current;
      if (intent === undefined && original !== undefined) {
        if (!options.canConfirm(original.owner)) return;
        cancelExit();
        if (original.intent === "exit") void options.saveAndExit().catch(() => undefined);
        else options.exit();
        return;
      }
      if (original !== undefined) return;
      const chosen = intent ?? "quit";
      const volatile = options.hasVolatileInputs();
      if (volatile || options.hasDraft()) {
        const value = { intent: chosen, volatile, owner: {} };
        pending.current = value;
        setConfirmation(value);
      } else if (chosen === "exit") void options.saveAndExit().catch(() => undefined);
      else options.exit();
    },
    [options, cancelExit],
  );
  useEffect(() => {
    const target = options.signalExit;
    if (!target) return;
    const request = () => requestExit("quit");
    target.current = request;
    return () => {
      if (target.current === request) target.current = undefined;
    };
  }, [options.signalExit, requestExit]);
  return {
    requestExit,
    cancelExit,
    exitConfirm: confirmation !== undefined,
    exitConfirmation: confirmation?.owner,
    exitWarning:
      confirmation === undefined
        ? undefined
        : options.ascii
          ? confirmation.volatile
            ? "Draft or attachments are only in memory and may be lost. Ctrl+C or Y exits | Esc cancels"
            : "Unsaved draft or attachments will be discarded. Ctrl+C or Y exits | Esc cancels"
          : confirmation.volatile
            ? "原稿或附件仅保留在客户端内存，退出可能丢失。Ctrl+C 或 Y 确认退出 · Esc 取消"
            : "当前草稿或附件尚未保存，退出将丢弃。Ctrl+C 或 Y 确认退出 · Esc 取消",
  };
}
