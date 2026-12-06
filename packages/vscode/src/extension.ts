import * as vscode from "vscode";
import { randomBytes } from "node:crypto";
import { isAbsolute, resolve } from "node:path";
import { realpath } from "node:fs/promises";
import { PanelHostController } from "./panel-host-controller.js";
import { PanelImageInputs } from "./panel-image-inputs.js";
import { renderWebviewHtml } from "./panel-html.js";
import { parsePanelCommand } from "./panel-command.js";
import { PanelSnapshotPublisher } from "./panel-snapshot-publisher.js";
import { matchesWorkspacePath } from "./workspace-path.js";
import type { PanelSnapshot, PanelActionCommand } from "./panel-types.js";

let closing: Promise<void> | undefined;
let closeCurrent: (() => Promise<void>) | undefined;

function resetHistoryImage(view: vscode.WebviewView, viewId: string): void {
  try {
    void Promise.resolve(
      view.webview.postMessage({ kind: "history-image-reset", version: 1, viewId }),
    ).catch(() => false);
  } catch {
    // A discarded Webview no longer holds a rendered preview.
  }
}

/** Registered sidebar owner. Recycle restores display-only state; accepted jobs and cursors remain in host. */
class CodantViewProvider implements vscode.WebviewViewProvider {
  #view: vscode.WebviewView | undefined;
  #page: object | undefined;
  #host: PanelHostController | undefined;
  #closed = false;
  readonly #snapshots = new PanelSnapshotPublisher();
  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly status: vscode.StatusBarItem,
  ) {}
  bind(host: PanelHostController): void {
    this.#host = host;
  }
  get visible(): boolean {
    return this.#view?.visible === true;
  }
  publish(snapshot: PanelSnapshot): void {
    if (this.#closed) return;
    this.status.text =
      snapshot.connection.status === "connected"
        ? snapshot.session.busy
          ? "$(loading~spin) Codant · " + (snapshot.session.phase ?? "原会话工作中")
          : "$(circle-filled) Codant"
        : "$(debug-disconnect) Codant";
    const mode =
      snapshot.connection.status === "connected" && snapshot.sessionId !== null
        ? (snapshot.session.mode ?? "模式未知")
        : "模式未知";
    this.status.text += " · " + mode;
    this.status.tooltip = snapshot.connection.text + " · 当前模式：" + mode;
    this.#snapshots.publish(snapshot);
  }
  resolveWebviewView(view: vscode.WebviewView): void {
    if (this.#closed) return;
    const host = this.#host;
    if (host === undefined) throw new Error("Codant view host is not bound");
    // Retire the old page before publishing the new page's identity.
    if (this.#view !== undefined) {
      resetHistoryImage(this.#view, host.scene.snapshot.viewId);
      this.#snapshots.detach(this.#view);
    }
    host.reads.cancelHistoryImage();
    this.#view = undefined;
    this.#page = undefined;
    const viewId = host.scene.attachView();
    const page = {};
    this.#view = view;
    this.#page = page;
    this.#snapshots.attach(view);
    const dist = vscode.Uri.joinPath(this.extensionUri, "dist");
    const scriptUri = view.webview.asWebviewUri(vscode.Uri.joinPath(dist, "webview.js"));
    let visibilityGeneration = 0;
    const samePage = () => this.#view === view && this.#page === page;
    const message = view.webview.onDidReceiveMessage((raw) => {
      if (!samePage()) return;
      if (parsePanelCommand(raw)?.command === "ready") this.#snapshots.ready(view);
      const generation = visibilityGeneration;
      const current = () => samePage() && view.visible && visibilityGeneration === generation;
      void host.receive(raw, {
        current,
        reply: async (reply) => {
          if (!current()) return;
          try {
            await view.webview.postMessage(reply);
          } catch {
            // The original page may have been disposed before VS Code accepted the message.
          }
        },
      });
    });
    // VS Code may reload the current HTML when options change; keep that interim page locked down.
    view.webview.html = `<!DOCTYPE html><html><head><meta http-equiv="Content-Security-Policy" content="default-src 'none'"></head><body></body></html>`;
    view.webview.options = { enableScripts: true, localResourceRoots: [dist] };
    view.webview.html = renderWebviewHtml(
      randomBytes(16).toString("hex"),
      view.webview.cspSource,
      scriptUri.toString(),
      viewId,
    );
    const visibility = view.onDidChangeVisibility(() => {
      if (!samePage()) return;
      visibilityGeneration++;
      host.reads.cancelHistoryImage();
      // Send again when shown in case the hidden Webview was suspended by the host.
      resetHistoryImage(view, viewId);
      if (view.visible) this.#snapshots.resume(view, host.viewSnapshot());
    });
    view.onDidDispose(() => {
      message.dispose();
      visibility.dispose();
      if (samePage()) {
        host.reads.cancelHistoryImage();
        this.#snapshots.detach(view);
        this.#view = undefined;
        this.#page = undefined;
      }
    });
  }
  dispose(): void {
    this.#closed = true;
    this.#host?.reads.cancelHistoryImage();
    if (this.#view !== undefined) this.#snapshots.detach(this.#view);
    this.#view = undefined;
    this.#page = undefined;
  }
}
function local(uri: vscode.Uri): string {
  if (uri.scheme !== "file" || uri.authority.length !== 0 || !isAbsolute(uri.fsPath))
    throw new Error("请选择本机文件系统路径。");
  return uri.fsPath;
}
async function workspace(): Promise<{ path: string; label: string } | undefined> {
  if (!vscode.workspace.isTrusted) throw new Error("此操作需要受信任工作区。");
  const folders = vscode.workspace.workspaceFolders ?? [];
  const selected =
    folders.length === 1
      ? folders[0]
      : await vscode.window.showWorkspaceFolderPick({
          placeHolder: "明确选择新建或恢复会话的工作区",
        });
  if (selected === undefined) {
    void vscode.window.showInformationMessage("请先打开本机工作区文件夹，再明确新建或恢复会话。");
    return undefined;
  }
  return { path: local(selected.uri), label: selected.name };
}
export function activate(context: vscode.ExtensionContext): void {
  let deferredAutoConnect = !vscode.workspace.isTrusted;
  let pendingRecordSelection: { path: string; trusted: boolean } | undefined;
  const requireRestrictedLocalBridge = (): void => {
    if (
      !vscode.workspace.isTrusted &&
      (vscode.env.uiKind !== vscode.UIKind.Desktop || vscode.env.remoteName !== undefined)
    )
      throw new Error("受限模式仅支持在本机桌面扩展宿主明确选择桥记录。");
  };
  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  status.command = "codant.focus";
  status.text = "$(debug-disconnect) Codant";
  status.show();
  const provider = new CodantViewProvider(context.extensionUri, status);
  const images = new PanelImageInputs();
  const host = new PanelHostController({
    trusted: () => vscode.workspace.isTrusted,
    recordPath: () => {
      if (!vscode.workspace.isTrusted) {
        deferredAutoConnect = false;
        requireRestrictedLocalBridge();
        return undefined;
      }
      return vscode.workspace.getConfiguration("codant").inspect<string>("ideBridgeRecord")
        ?.globalValue;
    },
    chooseRecord: async () => {
      const trusted = vscode.workspace.isTrusted;
      pendingRecordSelection = undefined;
      if (!trusted) {
        deferredAutoConnect = false;
        requireRestrictedLocalBridge();
      }
      const selected = await vscode.window.showOpenDialog({
        title: "选择 codant serve --ide 返回的准确记录",
        canSelectFiles: true,
        canSelectFolders: false,
        canSelectMany: false,
        filters: { "IDE bridge record": ["json"] },
      });
      if (vscode.workspace.isTrusted !== trusted)
        throw new Error("工作区信任状态已变化，请重新选择桥记录。");
      requireRestrictedLocalBridge();
      if (selected?.[0] === undefined) return undefined;
      const path = local(selected[0]);
      if (trusted) pendingRecordSelection = { path, trusted };
      return path;
    },
    saveRecord: async (path) => {
      const selected = pendingRecordSelection;
      pendingRecordSelection = undefined;
      if (
        selected === undefined ||
        selected.path !== path ||
        selected.trusted !== vscode.workspace.isTrusted
      )
        throw new Error("原桥选择或工作区信任状态已变化，请重新选择。");
      if (!vscode.workspace.isTrusted) {
        requireRestrictedLocalBridge();
        return;
      }
      await vscode.workspace
        .getConfiguration("codant")
        .update("ideBridgeRecord", path, vscode.ConfigurationTarget.Global);
    },
    chooseWorkspace: workspace,
    workspaceCurrent: (path) =>
      (vscode.workspace.workspaceFolders ?? []).some(
        (folder) =>
          folder.uri.scheme === "file" &&
          folder.uri.authority.length === 0 &&
          matchesWorkspacePath(folder.uri.fsPath, path, "exact"),
      ),
    chooseImage: async (current) => {
      const selected = await vscode.window.showOpenDialog({
        title: "添加图片（每张5MiB内，最多四张）",
        canSelectFiles: true,
        canSelectFolders: false,
        canSelectMany: false,
        filters: { Images: ["png", "jpg", "jpeg", "gif", "webp"] },
      });
      if (!vscode.workspace.isTrusted || !current())
        throw new Error("当前工作区或原稿不再有效，未读取图片。");
      return selected?.[0] === undefined ? undefined : images.read(local(selected[0]));
    },
    chooseFile: async (paths) =>
      vscode.window.showQuickPick([...paths], {
        placeHolder: "仅选择当前原会话颁发的文件；可在面板继续其他建议页",
      }),
    openDiffFile: async (root, path, current) => {
      if (!vscode.workspace.isTrusted || !current()) throw new Error("原差异场景已失效。");
      const full = resolve(root, path);
      if (!matchesWorkspacePath(root, full, "within")) throw new Error("原差异路径超出捕获根。");
      const physicalRoot = await realpath(root),
        physicalFile = await realpath(full);
      if (!current() || !matchesWorkspacePath(physicalRoot, physicalFile, "within"))
        throw new Error("原差异文件现场已变化或符号链接超出捕获根。");
      const document = await vscode.workspace.openTextDocument(vscode.Uri.file(physicalFile));
      if (!current()) return;
      await vscode.window.showTextDocument(document, { preview: true });
    },
    notifyApproval: async (notice) => {
      if (!vscode.workspace.isTrusted || provider.visible) return undefined;
      const identity =
        notice.executionIdentity === undefined
          ? "执行身份未知"
          : "task=" +
            notice.executionIdentity.taskId +
            " action=" +
            notice.executionIdentity.actionId +
            " agent=" +
            notice.executionIdentity.agentId +
            " generation=" +
            String(notice.executionIdentity.generation);
      const choice = await vscode.window.showInformationMessage(
        "Codant 原审批：" + notice.tool + " → " + notice.path + " · " + identity,
        { modal: true, detail: notice.preview ?? "原预览未提供" },
        "批准",
        "拒绝",
      );
      if (!vscode.workspace.isTrusted) return undefined;
      return choice === "批准" ? "approved" : choice === "拒绝" ? "denied" : undefined;
    },
    publish: (snapshot) => provider.publish(snapshot),
  });
  provider.bind(host);
  const command = (action: PanelActionCommand): void => {
    const snapshot = host.viewSnapshot();
    void host.receive({
      version: 1,
      viewId: snapshot.viewId,
      sceneRevision: snapshot.sceneRevision,
      sessionId: snapshot.sessionId,
      ...action,
    });
  };
  const close = (): Promise<void> => {
    closing ??= (async () => {
      provider.dispose();
      const outcomes = await Promise.allSettled([host.close(), images.close()]);
      const failures = outcomes.flatMap((result) =>
        result.status === "rejected" ? [result.reason as unknown] : [],
      );
      if (failures.length > 0)
        throw new AggregateError(failures, "原扩展资源未确认关闭。", { cause: failures[0] });
    })();
    return closing;
  };
  closeCurrent = close;
  const autoConnect = (): void => {
    if (
      !vscode.workspace.isTrusted ||
      !vscode.workspace.getConfiguration("codant").get<boolean>("autoConnect", true)
    )
      return;
    void host
      .connect()
      .catch(() =>
        vscode.window.showInformationMessage("所选原桥未安全连接，请明确选择或核对记录。"),
      );
  };
  context.subscriptions.push(
    status,
    vscode.window.registerWebviewViewProvider("codant.panel", provider),
    vscode.commands.registerCommand("codant.focus", () =>
      vscode.commands.executeCommand("codant.panel.focus"),
    ),
    vscode.commands.registerCommand("codant.selectBridge", () =>
      command({ command: "bridge.select" }),
    ),
    vscode.commands.registerCommand("codant.newSession", () => command({ command: "session.new" })),
    vscode.commands.registerCommand("codant.interrupt", () => {
      void host
        .interrupt()
        .catch(() => vscode.window.showInformationMessage("原会话中断未确认，未猜测完成。"));
    }),
    vscode.workspace.onDidGrantWorkspaceTrust(() => {
      host.trustChanged();
      if (deferredAutoConnect) {
        deferredAutoConnect = false;
        autoConnect();
      }
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => host.trustChanged()),
    {
      dispose: () => {
        void close().catch(() => undefined);
      },
    },
  );
  autoConnect();
}
export function deactivate(): Promise<void> {
  return closeCurrent?.() ?? Promise.resolve();
}
