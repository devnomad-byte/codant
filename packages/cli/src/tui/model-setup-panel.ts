import { useEffect, useRef, useState } from "react";
import type { Key } from "ink";
import { ModelSetupController } from "./model-setup-controller.js";
import type { ModelSetupTransport } from "./daemon-model-setup.js";
import type { ScreenModel } from "./view.js";

export function useModelSetupPanel(
  source: ModelSetupTransport,
  explicit = false,
  onSaved?: () => Promise<void>,
  ascii = false,
): {
  controller: ModelSetupController;
  show(): void;
  paste(text: string, model: ScreenModel | undefined): void;
  handleKey(input: string, key: Key, model: ScreenModel | undefined): void;
} {
  const [, changed] = useState(0),
    alive = useRef(true),
    started = useRef(false);
  const ref = useRef<ModelSetupController | undefined>(undefined);
  const savedRef = useRef(onSaved);
  savedRef.current = onSaved;
  const controller = (ref.current ??= new ModelSetupController(
    source,
    () => {
      if (alive.current) changed((value) => value + 1);
    },
    () => savedRef.current?.() ?? Promise.resolve(),
    ascii,
  ));
  useEffect(() => {
    controller.bind(source);
  }, [controller, source]);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  useEffect(() => {
    if (started.current || !source.ready || !source.isCurrent() || (!explicit && !source.supported))
      return;
    let current = true;
    if (explicit) {
      started.current = true;
      void controller.show();
    } else {
      const original = source.models.list();
      void original.then(
        (result) => {
          if (!current || !alive.current || !source.isCurrent()) return;
          started.current = true;
          if (result.models.length === 0) void controller.show();
        },
        () => {
          /* A failed authoritative read does not mean an empty model catalogue. */
        },
      );
    }
    return () => {
      current = false;
    };
  }, [controller, source, explicit]);
  const paste = (text: string, model: ScreenModel | undefined): void => {
    if (model?.setupInput === controller.view.field?.owner && model?.setupInput !== undefined)
      controller.edit("insert", text);
  };
  return {
    controller,
    show: () => {
      void controller.show();
    },
    paste,
    handleKey: (input, key, model) => {
      if (key.eventType === "release" || key.meta || key.super || key.hyper) return;
      if (key.ctrl && input === "l" && !key.shift && key.eventType !== "repeat") {
        controller.toggleLanguage();
        return;
      }
      if (key.escape || (key.ctrl && (input === "c" || input === "g"))) {
        void controller.dismiss();
        return;
      }
      if (key.ctrl) return;
      const view = controller.view,
        viewport = model?.setupViewport?.owner === view.owner ? model.setupViewport : undefined;
      if (input === "r" && view.field === undefined) {
        void controller.recheck();
        return;
      }
      if (key.pageUp || key.pageDown || (view.field === undefined && (key.home || key.end))) {
        if (viewport)
          controller.scroll(
            key.home
              ? -Number.MAX_SAFE_INTEGER
              : key.end
                ? Number.MAX_SAFE_INTEGER
                : (key.pageUp ? -1 : 1) * viewport.capacity,
            viewport.total,
            viewport.capacity,
          );
      } else if (view.field !== undefined && model?.setupInput === view.field.owner) {
        if (key.backspace || key.delete) controller.edit(key.backspace ? "backspace" : "delete");
        else if (key.leftArrow || key.rightArrow || key.home || key.end)
          controller.edit(
            key.leftArrow ? "left" : key.rightArrow ? "right" : key.home ? "home" : "end",
          );
        else if (!key.return && input) controller.edit("insert", input);
      } else if (key.upArrow || key.downArrow) controller.move(key.upArrow ? -1 : 1);
      if (key.return && model?.setupSelection?.owner === controller.view.owner)
        void controller.act(model.setupSelection.action);
    },
  };
}
