import { useEffect, useRef, useState } from "react";

export interface ListStatus {
  readonly phase: "loading" | "ready" | "error";
  readonly error?: string;
  readonly notice?: string;
}

/** The two overlays share atomic cursor/data updates and ignore superseded reads. */
export function useSelectableList<T extends { readonly id: string }>(): {
  readonly items: T[];
  readonly cursor: number;
  readonly status: ListStatus;
  load: (read: () => Promise<T[]>) => Promise<void>;
  move: (delta: number) => void;
  remove: (id: string) => void;
  setError: (message: string) => void;
} {
  const revision = useRef(0);
  const [state, setState] = useState<{
    items: T[];
    cursor: number;
    request: number;
    status: ListStatus;
  }>({ items: [], cursor: 0, request: 0, status: { phase: "ready" } });
  useEffect(
    () => () => {
      revision.current++;
    },
    [],
  );
  const request = state.request;
  return {
    items: state.items,
    cursor: state.cursor,
    status: state.status,
    async load(read) {
      const next = ++revision.current;
      setState({ items: [], cursor: 0, request: next, status: { phase: "loading" } });
      try {
        const items = await read();
        if (revision.current === next)
          setState({ items, cursor: 0, request: next, status: { phase: "ready" } });
      } catch {
        if (revision.current === next)
          setState({
            items: [],
            cursor: 0,
            request: next,
            status: { phase: "error", error: "读取失败，请返回后重试" },
          });
      }
    },
    move(delta) {
      setState((prev) => ({
        ...prev,
        cursor: Math.max(0, Math.min(prev.items.length - 1, prev.cursor + delta)),
      }));
    },
    remove(id) {
      setState((prev) => {
        if (prev.request !== request || revision.current !== request) return prev;
        const removed = prev.items.findIndex((item) => item.id === id);
        if (removed < 0) return prev;
        const items = prev.items.filter((item) => item.id !== id);
        const cursor = Math.max(
          0,
          Math.min(items.length - 1, prev.cursor - (removed < prev.cursor ? 1 : 0)),
        );
        return { ...prev, items, cursor, status: { phase: "ready" } };
      });
    },
    setError(error) {
      setState((prev) =>
        prev.request === request && revision.current === request
          ? { ...prev, status: { phase: "ready", error } }
          : prev,
      );
    },
  };
}
