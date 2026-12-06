import { useEffect, useRef, useState } from "react";
import type { Key } from "ink";
import { SkillBrowser, skillItemId, type SkillTransport } from "./skill-browser.js";
import type { ScreenModel } from "./view.js";

export function useSkillPanel(
  transport: SkillTransport,
  workspaceRoot: string,
  ascii = false,
): {
  open: boolean;
  browser: SkillBrowser;
  openPanel: () => void;
  handleKey: (input: string, key: Key, model: ScreenModel | undefined) => void;
} {
  const [, changed] = useState(0),
    [open, setOpen] = useState(false);
  const ref = useRef<SkillBrowser | undefined>(undefined);
  const browser = (ref.current ??= new SkillBrowser(
    transport,
    workspaceRoot,
    () => changed((n) => n + 1),
    ascii,
  ));
  useEffect(() => {
    browser.bind(transport);
  }, [browser, transport]);
  useEffect(() => () => browser.cancel(), [browser]);
  return {
    open,
    browser,
    openPanel: () => {
      setOpen(true);
      browser.show();
      void browser.home();
    },
    handleKey: (input, key, model) => {
      if (key.eventType === "release" || key.meta || key.shift || key.super || key.hyper) return;
      if (key.escape || (key.ctrl && input === "g")) {
        if (browser.state.mode === "detail") browser.back();
        else {
          browser.cancel();
          setOpen(false);
        }
        return;
      }
      if (key.ctrl) return;
      const detail = browser.state.mode === "detail",
        viewport = model?.skillViewport;
      if (detail && !viewport) return;
      if (key.upArrow || key.downArrow) {
        const delta = key.upArrow ? -1 : 1;
        if (detail && viewport) browser.scroll(delta, viewport.total, viewport.capacity);
        else if (model?.skillSelection) browser.move(delta);
      } else if (key.pageUp || key.pageDown) {
        const delta = key.pageUp ? -1 : 1;
        if (detail && viewport)
          browser.scroll(delta * viewport.capacity, viewport.total, viewport.capacity);
        else void browser.load(delta);
      } else if (key.home) {
        if (detail && viewport)
          browser.scroll(-Number.MAX_SAFE_INTEGER, viewport.total, viewport.capacity);
        else void browser.home();
      } else if (input === "r") void browser.retry();
      else if (key.return || input === "t") {
        const row = detail ? browser.state.detail : browser.selected;
        if (!row || model?.skillSelection?.id !== skillItemId(row)) return;
        if (input === "t") void browser.toggle();
        else if (!detail) browser.open();
      }
    },
  };
}
