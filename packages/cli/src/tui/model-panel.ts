import { useEffect, useRef, useState } from "react";
import type { Key } from "ink";
import { ModelBrowser } from "./model-browser.js";
import type { ModelEntry } from "./model-browser.js";
import type { ModelSelectionTransport } from "./daemon-model-selection.js";
import type { ScreenModel } from "./view.js";

export function useModelPanel(transport: ModelSelectionTransport): {
  open: boolean;
  browser: ModelBrowser;
  openPanel(entry?: ModelEntry): void;
  handleKey(input: string, key: Key, model: ScreenModel | undefined): void;
} {
  const [, changed] = useState(0),
    [open, setOpen] = useState(false);
  const ref = useRef<ModelBrowser | undefined>(undefined);
  const browser = (ref.current ??= new ModelBrowser(transport, () =>
    changed((value) => value + 1),
  ));
  useEffect(() => {
    browser.bind(transport);
  }, [browser, transport, transport.state, transport.current, transport.status, transport.error]);
  useEffect(() => () => browser.cancel(), [browser]);
  return {
    open,
    browser,
    openPanel: (entry = { kind: "catalog" }) => {
      browser.bind(transport);
      browser.show();
      setOpen(true);
      void browser.load(entry);
    },
    handleKey: (input, key, model) => {
      if (key.eventType === "release" || key.meta || key.shift || key.super || key.hyper) return;
      if (key.escape || (key.ctrl && input === "g")) {
        if (browser.state.mode !== "catalog") browser.back();
        else {
          browser.cancel();
          setOpen(false);
        }
        return;
      }
      if (key.ctrl) return;
      const viewport = model?.modelViewport,
        proof = model?.modelSelection;
      const detail = browser.state.mode !== "catalog" || browser.state.models.length === 0;
      if (input === "r") {
        void browser.recheck();
        return;
      }
      if (input === "i" && browser.state.mode === "catalog") {
        browser.inherit();
        return;
      }
      if (key.upArrow || key.downArrow || key.pageUp || key.pageDown) {
        const delta = key.upArrow || key.pageUp ? -1 : 1;
        const amount = key.pageUp || key.pageDown ? (viewport?.capacity ?? 1) : 1;
        if (detail && viewport) browser.scroll(delta * amount, viewport.total, viewport.capacity);
        else if (proof?.owner === browser.owner) browser.move(delta * amount);
      } else if (key.home || key.end) {
        const delta = key.home ? -Number.MAX_SAFE_INTEGER : Number.MAX_SAFE_INTEGER;
        if (detail && viewport) browser.scroll(delta, viewport.total, viewport.capacity);
        else if (proof?.owner === browser.owner) browser.move(delta);
      } else if (key.return && proof?.owner === browser.owner) {
        if (
          proof.kind === "row" &&
          proof.alias !== undefined &&
          proof.alias === browser.selected?.alias
        )
          void browser.openAlias(proof.alias);
        else if (proof.kind === "confirm") void browser.confirm(proof);
      }
    },
  };
}
