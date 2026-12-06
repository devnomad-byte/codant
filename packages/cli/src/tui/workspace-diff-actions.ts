import type { Key } from "ink";
import type { WorkspaceDiffBrowser } from "./workspace-diff-browser.js";
import type { WorkspaceDiffTransport } from "./daemon-workspace-diff.js";
import type { WorkspaceDiffViewport } from "./workspace-diff-view.js";

/** Actions use only the original current rendered viewport; approvals/manage layers route before this. */
export function handleWorkspaceDiffInput(
  input: string,
  key: Key,
  browser: WorkspaceDiffBrowser,
  transport: WorkspaceDiffTransport,
  viewport: WorkspaceDiffViewport | undefined,
): void {
  if (key.eventType === "release" || key.shift || key.meta || key.ctrl || key.super || key.hyper)
    return;
  if (key.escape) {
    if (browser.state.detail) browser.showCatalog();
    else browser.hide();
    return;
  }
  if (viewport === undefined || viewport.revision !== browser.state.revision) return;
  if (input === "1") browser.view("staged");
  else if (input === "2") browser.view("worktree");
  else if (input === "3") browser.view("untracked");
  else if (input === "i") browser.showSummary();
  else if (input === "n") void browser.next();
  else if (input === "r") void browser.open(transport, browser.state.path);
  else if (key.home || key.end) browser.edge(key.end, viewport.total, viewport.capacity);
  else if (key.upArrow || key.downArrow || key.pageUp || key.pageDown) {
    const delta =
      (key.upArrow || key.pageUp ? -1 : 1) *
      (key.pageUp || key.pageDown ? Math.max(1, viewport.capacity) : 1);
    if (viewport.detail) browser.scroll(delta, viewport.total, viewport.capacity);
    else browser.move(delta);
  } else if (key.return && !viewport.detail && viewport.selectedRecord !== undefined)
    browser.showDetail(viewport.selectedRecord);
}
