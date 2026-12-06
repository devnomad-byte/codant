import { renderConversation } from "./panel-conversation.js";
import { renderInputQueue } from "./panel-input-queue.js";
import { renderHistory, renderPlan, renderContext, renderUsage } from "./panel-history.js";
import { renderDiff, renderSwarm } from "./panel-inspect.js";
import { visible, enabled, draftArgs, element, button } from "./panel-dom.js";

// The host is the only source of scene identity, draft UUID/revision and business success.
const vscode = acquireVsCodeApi();
const expectedViewId = document.body.dataset.viewId;
const nodes = Object.fromEntries(
  [
    "messages",
    "submissions",
    "input-queue",
    "approvals",
    "attachments",
    "suggestions",
    "input",
    "status",
    "workspace",
    "session",
    "notice",
    "mode",
    "local-error",
    "history",
    "history-image",
    "plan",
    "context",
    "usage",
    "diff",
    "swarm",
  ].map((id) => [id, document.getElementById(id)]),
);
const tabs = ["chat", "history", "plan", "context", "usage", "diff", "swarm"];
const stored = vscode.getState();
let selectedTab = tabs.includes(stored?.tab) ? stored.tab : "chat";
/** @type {import('../panel-types.js').PanelSnapshot|null} */
let state = null;
let localText = "",
  dirty = false,
  pendingReplace = null,
  deferred = null,
  submittedId = null,
  originalCopyPending = null;
let composing = false,
  pasteInProgress = false,
  syncFailed = false,
  scrollRestored = false;
const recovered = stored?.drafts && typeof stored.drafts === "object" ? { ...stored.drafts } : {};
const pasted = [];
// Keep browser-owned image files available until the user resolves an uncertain result.
const parkedPastes = new Map();
let pastePending = null;
let pasteUncertain = false;
let replaceTimer = null;
let shownParked = null;
let previewedParked = null;
let parkedPreviewState = "empty";
let historyImage = null;
function selectedParked() {
  if (!state || state.historyOnly) return null;
  const key = JSON.stringify([state.sessionId, state.draft.submissionId]);
  const own = parkedPastes.get(key);
  if (own && own.sessionId === state.sessionId) return { key, entry: own, sameDraft: true };
  const first = parkedPastes.entries().next();
  return first.done ? null : { key: first.value[0], entry: first.value[1], sameDraft: false };
}
function showParkedPreview(selected) {
  const file = selected?.entry.files[0];
  shownParked = file ? { key: selected.key, file } : null;
  if (previewedParked?.key === selected?.key && previewedParked?.file === file) return;
  previewedParked = shownParked;
  parkedPreviewState = file ? "loading" : "empty";
  const preview = document.getElementById("paste-parked-preview");
  preview.src = "";
  if (!file) return;
  const current = () => shownParked?.key === selected.key && shownParked?.file === file;
  const fail = () => {
    if (!current()) return;
    parkedPreviewState = "failed";
    error("暂存图片预览失败，原图片副本仍在当前页面；可重试或明确丢弃。");
    updateEditor();
  };
  const reader = new FileReader();
  reader.addEventListener("load", () => {
    if (!current()) return;
    if (typeof reader.result !== "string" || !reader.result.startsWith("data:image/")) {
      fail();
      return;
    }
    const data = reader.result;
    const decoded = new Image();
    decoded.addEventListener("load", () => {
      if (!current()) return;
      preview.src = data;
      parkedPreviewState = "ready";
      updateEditor();
    });
    decoded.addEventListener("error", fail);
    decoded.src = data;
  });
  reader.addEventListener("error", fail);
  try {
    reader.readAsDataURL(file);
  } catch {
    fail();
  }
}
function sameOrigin(left, right) {
  return (
    left &&
    right &&
    left.viewId === right.viewId &&
    left.sceneRevision === right.sceneRevision &&
    left.sessionId === right.sessionId
  );
}
function error(message) {
  nodes["local-error"].textContent = message;
}
function persist() {
  if (state)
    recovered[state.draft.submissionId] = {
      sessionId: state.sessionId,
      revision: state.draft.revision,
      text: localText,
    };
  try {
    vscode.setState({
      tab: selectedTab,
      drafts: recovered,
      messageScroll: state ? nodes.messages.scrollTop : stored?.messageScroll || 0,
    });
  } catch {
    error("编辑器暂未保存页面草稿状态；原输入仍保留，请勿关闭面板。");
  }
}
function post(command) {
  if (!state) return;
  vscode.postMessage({
    version: 1,
    viewId: state.viewId,
    sceneRevision: state.sceneRevision,
    sessionId: state.sessionId,
    ...command,
  });
}
function clearHistoryImage(notify = false, returnFocus = false) {
  const previous = historyImage;
  if (previous === null) return;
  historyImage = null;
  const panel = nodes["history-image"];
  panel.replaceChildren();
  panel.hidden = true;
  if (notify && sameOrigin(previous.origin, state)) {
    post({
      command: "history.imageCancel",
      readerId: previous.readerId,
      requestId: previous.requestId,
    });
  }
  if (returnFocus) {
    const key = JSON.stringify({
      command: "history.image",
      readerId: previous.readerId,
      lineOffset: previous.lineOffset,
      partIndex: previous.partIndex,
    });
    const trigger = Array.from(document.querySelectorAll("[data-focus]")).find(
      (node) => node.dataset.focus === key && !node.disabled,
    );
    trigger?.focus();
  }
}
function renderHistoryImage() {
  const image = historyImage;
  if (image === null) return;
  const panel = nodes["history-image"];
  const title = element("h2", "历史原图预览");
  const status = element(
    "p",
    image.phase === "reading"
      ? "正在读取保存的原图…"
      : image.phase === "available"
        ? `已核对原图 · ${image.mime} · ${image.bytes} 字节`
        : "无法预览原图，已读历史和附件引用保留。",
  );
  status.setAttribute("role", "status");
  const source = element(
    "p",
    `${image.source === "archives" ? "归档" : "保存的会话"} · 原记录偏移 ${image.lineOffset} · 有序内容 #${image.partIndex + 1}`,
  );
  panel.replaceChildren(
    title,
    source,
    status,
    button("关闭原图预览", { command: "history.imageCancel" }, () => clearHistoryImage(true, true)),
  );
  if (image.phase === "available") {
    const preview = element("img");
    preview.alt = `保存的历史原图，有序内容 #${image.partIndex + 1}`;
    preview.addEventListener("error", () => {
      if (historyImage !== image) return;
      const selection = { ...image, phase: "failed" };
      delete selection.dataUrl;
      historyImage = selection;
      renderHistoryImage();
    });
    panel.append(preview);
    preview.src = image.dataUrl;
  }
  panel.hidden = false;
}
function historyImageCurrent(image, snapshot) {
  const history = snapshot?.history?.value;
  return (
    selectedTab === "history" &&
    snapshot?.historyOnly !== true &&
    sameOrigin(image.origin, snapshot) &&
    enabled(snapshot, "history") &&
    snapshot.history.phase === "available" &&
    history &&
    !history.readerClosed &&
    history.imagePreview?.phase === "available" &&
    history.imagePreview.readerId === image.readerId
  );
}
function requestHistoryImage(command) {
  if (!state || historyImage?.phase === "reading") return;
  const history = state.history.value;
  const { viewId, sceneRevision, sessionId } = state;
  const image = {
    ...command,
    origin: { viewId, sceneRevision, sessionId },
    source: history?.source,
    phase: "reading",
  };
  if (!historyImageCurrent(image, state)) return;
  let requestId;
  try {
    const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
    requestId = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  } catch {
    error("无法建立原图预览请求，已读历史保留。");
    return;
  }
  clearHistoryImage(true);
  historyImage = { ...image, requestId };
  renderHistoryImage();
  nodes["history-image"].focus?.();
  post({ ...command, requestId });
}
function receiveHistoryImage(reply) {
  const image = historyImage;
  if (
    !image ||
    image.phase !== "reading" ||
    reply.version !== 1 ||
    !historyImageCurrent(image, state) ||
    !sameOrigin(image.origin, reply) ||
    reply.readerId !== image.readerId ||
    reply.requestId !== image.requestId
  )
    return;
  if (reply.phase === "available") {
    if (
      typeof reply.mime !== "string" ||
      !/^image\/(png|jpeg|gif|webp)$/u.test(reply.mime) ||
      !Number.isSafeInteger(reply.bytes) ||
      reply.bytes < 1 ||
      reply.bytes > 5 * 1024 * 1024 ||
      typeof reply.sha256 !== "string" ||
      !/^[0-9a-f]{64}$/u.test(reply.sha256) ||
      typeof reply.dataUrl !== "string"
    )
      return;
    const prefix = `data:${reply.mime};base64,`;
    const encoded = reply.dataUrl.slice(prefix.length);
    if (
      !reply.dataUrl.startsWith(prefix) ||
      encoded.length !== 4 * Math.ceil(reply.bytes / 3) ||
      !/^[A-Za-z0-9+/]+={0,2}$/u.test(encoded)
    )
      return;
    historyImage = {
      ...image,
      phase: "available",
      mime: reply.mime,
      bytes: reply.bytes,
      dataUrl: reply.dataUrl,
    };
  } else if (reply.phase === "failed") historyImage = { ...image, phase: "failed" };
  else return;
  renderHistoryImage();
}
function busyDraft() {
  return (
    state?.draft.saving === true ||
    originalCopyPending !== null ||
    state?.localOriginalCopy?.phase === "pending" ||
    (state?.draft.editing !== undefined && state.draft.editing.phase !== "editing") ||
    submittedId === state?.draft.submissionId ||
    state?.submissions.some(
      (item) =>
        item.submissionId === state.draft.submissionId &&
        ["sending", "pending", "unknown"].includes(item.phase),
    )
  );
}
function flushText() {
  if (
    !state ||
    !dirty ||
    pendingReplace ||
    pastePending ||
    pasteUncertain ||
    syncFailed ||
    busyDraft()
  )
    return;
  if (new TextEncoder().encode(localText).length > 32 * 1024 * 1024) {
    syncFailed = true;
    error("输入超过原 32MiB 上限，请缩短后再发送；原输入保留。");
    return;
  }
  pendingReplace = { ...draftArgs(state), text: localText, origin: state };
  const pending = pendingReplace;
  replaceTimer = setTimeout(() => {
    if (pendingReplace !== pending) return;
    pendingReplace = null;
    replaceTimer = null;
    deferred = null;
    syncFailed = true;
    error("原稿同步未确认；文字仍在输入框，请检查连接或工作区信任后重试。");
    updateEditor();
  }, 10000);
  post({ command: "draft.replace", ...draftArgs(state), text: localText });
}
function dispatch(command) {
  if (!state) return;
  error("");
  if (command.command === "history.image") {
    requestHistoryImage(command);
    return;
  }
  if (command.command === "history.open" || command.command === "history.close")
    clearHistoryImage(true);
  if (
    (pastePending || pasteUncertain) &&
    ["image.choose", "image.remove", "image.paste"].includes(command.command)
  ) {
    error("请先确认正在添加的图片；原图仍保留在当前页面。");
    return;
  }
  if (
    ["draft.submit", "draft.deliver", "queue.editSave"].includes(command.command) &&
    ((state.draft.permissionCeiling !== undefined && !enabled(state, "inputQueue")) ||
      unconfirmedFiles())
  )
    return;
  const ownedDraftAction = "submissionId" in command && "revision" in command;
  if (
    (originalCopyPending !== null || state.localOriginalCopy?.phase === "pending") &&
    ownedDraftAction
  ) {
    error("正在复制本机保稿，请等待原操作完成。");
    return;
  }
  const changesScene = [
    "bridge.select",
    "bridge.connect",
    "session.new",
    "session.resume",
    "session.attach",
    "localDraft.attach",
    "localDraft.copy",
  ].includes(command.command);
  if (changesScene && pasteUncertain) {
    error("原图片添加结果未确认；请先保留图片并核对当前原稿，暂不能切换或自动重试。");
    return;
  }
  if (ownedDraftAction || changesScene) syncFailed = false;
  if (
    command.command !== "file.dismiss" &&
    (ownedDraftAction || changesScene) &&
    (dirty ||
      pendingReplace ||
      pastePending ||
      (command.command !== "image.remove" && pasted.length))
  ) {
    if (deferred) {
      error("已有操作等待原输入稿同步，请保留当前输入。");
      return;
    }
    deferred = { command, origin: state, submissionId: state.draft.submissionId };
    flushText();
    continuePaste();
    if (syncFailed) deferred = null;
    updateEditor();
    return;
  }
  if (["draft.submit", "draft.deliver"].includes(command.command)) {
    if (!enabled(state, command.operation === "init" ? "init" : "send") || busyDraft()) return;
    submittedId = state.draft.submissionId;
  }
  if (["originals.copy", "localDraft.copy"].includes(command.command)) {
    if (busyDraft()) return;
    let requestId;
    try {
      const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
      requestId = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
    } catch {
      error("当前编辑器无法安全创建保稿请求身份；原稿保留，请更新编辑器后重试。");
      return;
    }
    command = { ...command, requestId };
    originalCopyPending = {
      ...command,
      operationId: command.command === "localDraft.copy" ? command.token : command.operationId,
      origin: state,
    };
    error("正在复制本机保稿，请稍候；输入框暂时锁定。");
  }
  post(command);
  updateEditor();
}
function unconfirmedFiles() {
  if (!state || state.draft.files.length === 0) return false;
  const binding = state.draft.fileBinding;
  return (
    (state.draft.unconfirmedFileIndexes?.length ?? 0) > 0 ||
    (binding !== undefined &&
      (binding.sceneRevision !== state.sceneRevision || binding.sessionId !== state.sessionId))
  );
}
function flushDeferred() {
  if (
    !deferred ||
    dirty ||
    pendingReplace ||
    pastePending ||
    (pasted.length && deferred.command.command !== "image.remove") ||
    !state
  )
    return;
  const queued = deferred;
  deferred = null;
  if (!sameOrigin(queued.origin, state) || queued.submissionId !== state.draft.submissionId) return;
  const command =
    "revision" in queued.command
      ? { ...queued.command, revision: state.draft.revision }
      : queued.command;
  dispatch(command);
}
function updateEditor() {
  if (!state) return;
  document.getElementById("paste-resolution").hidden = state.historyOnly || !pasteUncertain;
  const parked = selectedParked();
  showParkedPreview(parked);
  document.getElementById("paste-parked").hidden = parked === null;
  document.getElementById("paste-parked-label").textContent = parked
    ? `当前第 1 / ${parked.entry.files.length} 张：${visible(parked.entry.files[0]?.name || "剪贴板图片")}，来源会话：${visible(parked.entry.sessionId ?? "未选择")}。仅保留在当前页面，页面重载或回收可能丢失；请先检查附件，重新添加可能重复。`
    : "";
  document.getElementById("paste-restore").textContent = parked?.sameDraft
    ? "核对后重新添加"
    : "核对后复制到当前稿";
  document.getElementById("paste-restore").disabled =
    parkedPreviewState !== "ready" || !!pastePending || pasteUncertain || !enabled(state, "images");
  document.getElementById("paste-discard").disabled = parkedPreviewState !== "ready";
  document.getElementById("paste-preview-retry").hidden = parkedPreviewState !== "failed";
  document.getElementById("paste-discard-unpreviewed").hidden = parkedPreviewState !== "failed";
  const locked =
    busyDraft() ||
    [
      "draft.submit",
      "draft.deliver",
      "queue.editSave",
      "originals.copy",
      "localDraft.copy",
    ].includes(deferred?.command.command);
  const restrictedRestore =
    state.draft.permissionCeiling !== undefined && !enabled(state, "inputQueue");
  const editing = state.draft.editing;
  const readOnlyDraft = state.draft.saving === true || (editing && editing.phase !== "editing");
  nodes.input.disabled = readOnlyDraft ? false : !enabled(state, "send") || locked;
  nodes.input.readOnly = Boolean(readOnlyDraft);
  document.getElementById("send").disabled =
    !enabled(state, "send") ||
    restrictedRestore ||
    unconfirmedFiles() ||
    locked ||
    pastePending !== null ||
    pasted.length > 0 ||
    (!localText.length && !state.draft.images.length && !state.draft.files.length);
  const queue = enabled(state, "inputQueue"),
    activity = state.inputQueue.value?.activity;
  document.getElementById("send").textContent = editing
    ? "保存队列编辑"
    : queue
      ? "排队发送"
      : "发送";
  for (const [id, mode] of [
    ["send-steer", "steer"],
    ["send-interrupt", "interrupt-send"],
  ]) {
    const button = document.getElementById(id);
    button.hidden = !queue || editing !== undefined;
    button.disabled =
      document.getElementById("send").disabled ||
      !activity?.activity?.identity ||
      activity.activity.phase !== "running" ||
      (mode === "steer" && !activity.guidanceOpen);
  }
  const target = document.getElementById("send-target");
  target.hidden = !queue;
  document.getElementById("queue-edit-controls").hidden = editing === undefined;
  document.getElementById("queue-edit-label").textContent = editing
    ? `编辑 ${visible(editing.inputId)} · 原修订 ${editing.revision} · ${editing.phase}`
    : "";
  document.getElementById("queue-edit-refresh").disabled =
    !queue || !editing || editing.phase !== "editing";
  document.getElementById("queue-edit-cancel").disabled =
    !enabled(state, "send") || !editing || editing.phase !== "editing";
  document.getElementById("queue-edit-status").disabled = !queue || editing?.phase !== "unknown";
  document.getElementById("queue-edit-release").disabled =
    !queue || editing?.phase !== "close_unknown";
  target.textContent = activity?.activity?.identity
    ? "指导或打断目标：" +
      visible(activity.activity.identity.taskId) +
      " · " +
      visible(activity.activity.identity.agentId) +
      " · " +
      activity.activity.identity.generation
    : "普通发送会进入队列；当前没有可指导或打断的任务。";
  document.getElementById("init").disabled =
    !enabled(state, "init") ||
    restrictedRestore ||
    unconfirmedFiles() ||
    editing !== undefined ||
    locked ||
    pastePending !== null ||
    pasted.length > 0;
  document.getElementById("choose-image").disabled =
    !enabled(state, "images") || locked || !!pastePending || pasteUncertain;
  document.getElementById("choose-file").disabled = !enabled(state, "files") || locked;
  document.getElementById("find-file").disabled = !enabled(state, "files") || locked;
}
function selectTab(tab, query = false) {
  if (state?.historyOnly) tab = "history";
  if (!tabs.includes(tab)) return;
  if (tab !== "history") clearHistoryImage(true);
  selectedTab = tab;
  for (const name of tabs) {
    document.getElementById("tab-" + name).hidden = !!state?.historyOnly && name !== "history";
    document.getElementById("tab-" + name).setAttribute("aria-selected", String(name === tab));
    document.getElementById("tab-" + name).tabIndex = name === tab ? 0 : -1;
    document.getElementById("section-" + name).hidden = name !== tab;
  }
  if (query && state) {
    const reads = {
      history: ["catalog", { command: "catalog.open", source: "sessions" }],
      plan: ["plan", { command: "plan.read" }],
      context: ["context", { command: "context.read" }],
      usage: ["usage", { command: "usage.read" }],
      swarm: ["swarm", { command: "swarm.read" }],
    };
    const read = reads[tab];
    if (read && state[read[0]].phase === "idle" && enabled(state, tab)) dispatch(read[1]);
  }
  if (state) {
    const original = state;
    renderTools(original, (command) => {
      if (state === original) dispatch(command);
    });
  }
  persist();
}
function renderTools(snapshot, postFrom) {
  const views = {
    history: renderHistory,
    plan: renderPlan,
    context: renderContext,
    usage: renderUsage,
    diff: renderDiff,
    swarm: renderSwarm,
  };
  views[selectedTab]?.(snapshot, nodes[selectedTab], postFrom);
}
function render(snapshot) {
  const focused = document.activeElement;
  const focusKey = focused?.dataset.focus;
  const selection =
    focused && "selectionStart" in focused ? [focused.selectionStart, focused.selectionEnd] : null;
  const postFrom = (command) => {
    if (state === snapshot) dispatch(command);
  };
  nodes.status.textContent = snapshot.connection.text;
  nodes.workspace.textContent = visible(snapshot.workspace.label);
  nodes.session.textContent =
    (snapshot.sessionId === null ? "未开始会话" : visible(snapshot.sessionId)) +
    " · " +
    (snapshot.session.busy ? "工作中" : "空闲") +
    (snapshot.session.phase ? " · " + snapshot.session.phase : "");
  nodes.notice.textContent = snapshot.connection.error || snapshot.notice || "";
  nodes["local-error"].hidden = snapshot.historyOnly === true;
  nodes.mode.value = snapshot.session.mode || "";
  nodes.mode.disabled =
    snapshot.connection.status !== "connected" ||
    snapshot.sessionId === null ||
    snapshot.session.mode === null;
  // First use chooses its workspace in the original host action; availability is not a prerequisite.
  document.getElementById("new-session").disabled =
    snapshot.historyOnly || snapshot.connection.status !== "connected";
  document.getElementById("connect-bridge").disabled = snapshot.historyOnly === true;
  renderConversation(snapshot, nodes, postFrom);
  renderInputQueue(snapshot, nodes["input-queue"], postFrom);
  // Read-only full pages render only when visible; streaming chat does not rebuild hidden views.
  selectTab(selectedTab);
  updateEditor();
  if (focusKey) {
    const replacement = Array.from(document.querySelectorAll("[data-focus]")).find(
      (node) => node.dataset.focus === focusKey,
    );
    if (replacement && !replacement.disabled) {
      replacement.focus({ preventScroll: true });
      if (selection && "setSelectionRange" in replacement)
        replacement.setSelectionRange(...selection);
    }
  }
}
function snapshotShape(value) {
  return (
    value &&
    value.kind === "snapshot" &&
    value.version === 1 &&
    (value.historyOnly === undefined || value.historyOnly === true) &&
    typeof value.viewId === "string" &&
    Number.isSafeInteger(value.sceneRevision) &&
    value.sceneRevision >= 0 &&
    (value.sessionId === null || typeof value.sessionId === "string") &&
    value.draft &&
    typeof value.draft.submissionId === "string" &&
    Number.isSafeInteger(value.draft.revision) &&
    typeof value.draft.text === "string" &&
    Array.isArray(value.features) &&
    Array.isArray(value.messages) &&
    Array.isArray(value.submissions) &&
    Array.isArray(value.approvals)
  );
}
window.addEventListener("message", (event) => {
  const next = event.data;
  if (
    next?.kind === "history-image-reset" &&
    next.version === 1 &&
    next.viewId === expectedViewId
  ) {
    clearHistoryImage();
    return;
  }
  if (next?.kind === "history-image") {
    receiveHistoryImage(next);
    return;
  }
  if (!snapshotShape(next) || next.viewId !== expectedViewId) return;
  if (
    state &&
    (next.viewId !== state.viewId ||
      next.sceneRevision < state.sceneRevision ||
      (next.sceneRevision === state.sceneRevision && next.sessionId !== state.sessionId))
  )
    return;
  const original = state;
  if (originalCopyPending !== null) {
    const receipt = next.localOriginalCopy;
    if (!sameOrigin(originalCopyPending.origin, next)) {
      originalCopyPending = null;
      error("");
    } else if (
      receipt &&
      receipt.operationId === originalCopyPending.operationId &&
      receipt.submissionId === originalCopyPending.submissionId &&
      receipt.revision === originalCopyPending.revision &&
      receipt.requestId === originalCopyPending.requestId &&
      ["completed", "failed"].includes(receipt.phase)
    ) {
      originalCopyPending = null;
      error(receipt.phase === "failed" ? "原保稿未复制，输入框已保留；请重新查看。" : "");
    }
  }
  if (original) persist();
  const sameDraft =
    original &&
    original.viewId === next.viewId &&
    original.sessionId === next.sessionId &&
    original.draft.submissionId === next.draft.submissionId;
  if (original && !sameOrigin(original, next)) {
    if (replaceTimer !== null) clearTimeout(replaceTimer);
    replaceTimer = null;
    pendingReplace = null;
    if (deferred !== null) {
      deferred = null;
      error("原现场已变化；输入保留，请确认后重新操作。");
    }
  }
  state = next;
  if (historyImage && !historyImageCurrent(historyImage, next)) clearHistoryImage();
  if (!sameDraft) {
    pendingReplace = null;
    deferred = null;
    submittedId = null;
    syncFailed = false;
    const saved = recovered[next.draft.submissionId];
    localText =
      saved && saved.sessionId === next.sessionId && typeof saved.text === "string"
        ? saved.text
        : next.draft.text;
    dirty = localText !== next.draft.text;
    nodes.input.value = localText;
    if (original && (pasted.length || pastePending)) {
      const files = [...pasted];
      if (pastePending) {
        clearTimeout(pastePending.timer);
        files.unshift(pastePending.file);
      }
      const key = JSON.stringify([original.sessionId, original.draft.submissionId]);
      const previous = parkedPastes.get(key);
      parkedPastes.set(key, {
        sessionId: original.sessionId,
        files: [...(previous?.files ?? []), ...files],
      });
    }
    pasted.length = 0;
    pasteUncertain = false;
    pastePending = null;
  } else if (
    pendingReplace &&
    next.draft.revision > pendingReplace.revision &&
    next.draft.text === pendingReplace.text
  ) {
    if (replaceTimer !== null) clearTimeout(replaceTimer);
    replaceTimer = null;
    pendingReplace = null;
    dirty = localText !== next.draft.text;
  } else if (
    pendingReplace &&
    next.draft.error !== null &&
    next.draft.text !== pendingReplace.text
  ) {
    if (replaceTimer !== null) clearTimeout(replaceTimer);
    replaceTimer = null;
    pendingReplace = null;
    deferred = null;
    syncFailed = true;
  } else if (!pendingReplace && localText === next.draft.text) {
    dirty = false;
    syncFailed = false;
  } else if (!dirty && !pendingReplace && localText !== next.draft.text) {
    localText = next.draft.text;
    nodes.input.value = localText;
  }
  if (
    submittedId &&
    (next.submissions.some(
      (item) => item.submissionId === submittedId && item.phase === "not_sent",
    ) ||
      (next.draft.submissionId === submittedId && next.draft.error !== null))
  )
    submittedId = null;
  if (
    pastePending &&
    sameDraft &&
    sameOrigin(pastePending.origin, next) &&
    pastePending.sent &&
    pastePending.preview !== null &&
    next.draft.revision > pastePending.revision &&
    next.draft.images.length === pastePending.count + 1 &&
    pastePending.imageIds.every((id, index) => next.draft.images[index]?.id === id) &&
    next.draft.images[pastePending.count]?.preview === pastePending.preview
  ) {
    clearTimeout(pastePending.timer);
    const wasUncertain = pasteUncertain;
    pastePending = null;
    pasteUncertain = false;
    if (wasUncertain) {
      syncFailed = false;
      error("图片内容已出现在原稿附件中，请核对后继续。");
    }
  } else if (pastePending && next.draft.error !== null) {
    clearTimeout(pastePending.timer);
    if (pastePending.sent) pasteUncertain = true;
    else {
      pasted.unshift(pastePending.file);
      pastePending = null;
    }
    deferred = null;
    syncFailed = true;
  }
  if (next.draft.error !== null) error(next.draft.error);
  render(next);
  if (!scrollRestored) {
    scrollRestored = true;
    if (Number.isFinite(stored?.messageScroll)) nodes.messages.scrollTop = stored.messageScroll;
  }
  flushText();
  flushDeferred();
  continuePaste();
  persist();
});
nodes.input.addEventListener("compositionstart", () => {
  composing = true;
});
nodes.input.addEventListener("compositionend", () => {
  composing = false;
  flushText();
  flushDeferred();
  continuePaste();
  updateEditor();
});
nodes.input.addEventListener("input", () => {
  localText = nodes.input.value;
  dirty = !state || localText !== state.draft.text;
  syncFailed = false;
  error("");
  persist();
  if (!composing) flushText();
  updateEditor();
});
nodes.input.addEventListener("keydown", (event) => {
  if (
    event.key === "Enter" &&
    !event.shiftKey &&
    !event.isComposing &&
    !composing &&
    !pasteInProgress
  ) {
    event.preventDefault();
    if (state)
      dispatch(
        state.draft.editing
          ? { command: "queue.editSave", ...draftArgs(state) }
          : { command: "draft.submit", ...draftArgs(state), operation: "message" },
      );
  }
});
function continuePaste() {
  if (
    !state ||
    pastePending ||
    !pasted.length ||
    composing ||
    syncFailed ||
    pasteUncertain ||
    dirty ||
    pendingReplace ||
    busyDraft()
  )
    return;
  const file = pasted.shift();
  if (state.draft.images.length >= 4) {
    pasted.unshift(file);
    syncFailed = true;
    error("原图片上限为四张；待处理图片仍在当前页面，请先移除附件。");
    return;
  }
  const original = state,
    reader = new FileReader();
  const capturedPending = {
    ...draftArgs(state),
    origin: state,
    count: state.draft.images.length,
    imageIds: state.draft.images.map((image) => image.id),
    file,
    timer: null,
    sent: false,
    preview: null,
  };
  pastePending = capturedPending;
  capturedPending.timer = setTimeout(() => {
    if (pastePending !== capturedPending) return;
    if (capturedPending.sent) pasteUncertain = true;
    else {
      pastePending = null;
      pasted.unshift(file);
    }
    deferred = null;
    syncFailed = true;
    error("图片同步未确认；待处理图片保留在当前页面，请检查后重试。");
    updateEditor();
  }, 10000);
  reader.addEventListener("load", () => {
    if (pastePending !== capturedPending) return;
    if (
      original.viewId !== state.viewId ||
      original.sessionId !== state.sessionId ||
      original.draft.submissionId !== state.draft.submissionId ||
      original.draft.revision !== state.draft.revision
    ) {
      clearTimeout(capturedPending.timer);
      pastePending = null;
      pasted.unshift(file);
      deferred = null;
      syncFailed = true;
      error("读取图片时原输入稿已变化；待处理图片保留，请确认后重试。");
      updateEditor();
      return;
    }
    const result = typeof reader.result === "string" ? reader.result : "";
    const comma = result.indexOf(",");
    if (comma < 0) {
      clearTimeout(capturedPending.timer);
      pastePending = null;
      pasted.unshift(file);
      deferred = null;
      syncFailed = true;
      error("粘贴图片没有有效原始数据。");
      updateEditor();
      return;
    }
    capturedPending.sent = true;
    capturedPending.preview = "data:" + file.type + ";base64," + result.slice(comma + 1);
    post({
      command: "image.paste",
      ...draftArgs(state),
      image: { mime: file.type, dataB64: result.slice(comma + 1) },
    });
  });
  const failed = () => {
    if (pastePending !== capturedPending) return;
    clearTimeout(capturedPending.timer);
    pastePending = null;
    pasted.unshift(file);
    deferred = null;
    syncFailed = true;
    error("读取粘贴图片失败，原输入稿保留。");
    updateEditor();
  };
  reader.addEventListener("error", failed);
  try {
    reader.readAsDataURL(file);
  } catch {
    failed();
  }
  updateEditor();
}
nodes.input.addEventListener("paste", (event) => {
  if (nodes.input.readOnly) {
    event.preventDefault();
    error("原操作尚未确认；输入暂为只读，可复制但不能修改。");
    return;
  }
  pasteInProgress = true;
  queueMicrotask(() => {
    pasteInProgress = false;
  });
  const files = Array.from(event.clipboardData?.files || []);
  if (!files.length) return;
  event.preventDefault();
  const text = event.clipboardData?.getData("text/plain");
  if (text) {
    nodes.input.setRangeText(text, nodes.input.selectionStart, nodes.input.selectionEnd, "end");
    nodes.input.dispatchEvent(new Event("input", { bubbles: true }));
  }
  if (pastePending || pasteUncertain) {
    error("请先确认正在添加的图片，再粘贴其他图片。");
    return;
  }
  for (const file of files) {
    const parkedCount = [...parkedPastes.values()].reduce(
      (sum, entry) => sum + entry.files.length,
      0,
    );
    if (
      !["image/png", "image/jpeg", "image/gif", "image/webp"].includes(file.type) ||
      file.size > 5 * 1024 * 1024 ||
      file.size === 0
    )
      error("仅支持原 PNG/JPEG/GIF/WebP，每张最多 5MiB；此文件未加入。");
    else if (parkedCount + pasted.length + (pastePending ? 1 : 0) >= 8)
      error("当前页面暂存的图片已满；请先处理已有暂存副本。");
    else if ((state?.draft.images.length || 0) + pasted.length + (pastePending ? 1 : 0) >= 4)
      error("原图片上限为四张；超过上限的粘贴图片未加入。");
    else pasted.push(file);
  }
  continuePaste();
});
document.getElementById("paste-stop-waiting").addEventListener("click", () => {
  if (!state || !pasteUncertain) return;
  const count = [...parkedPastes.values()].reduce((sum, entry) => sum + entry.files.length, 0);
  if (count >= 8) {
    error("当前面板暂存图片已满；请先核对并处理已有暂存副本。");
    return;
  }
  const file = pastePending?.file ?? pasted[0];
  if (!file) {
    error("原图片副本未确认，未停止等待。");
    return;
  }
  const key = JSON.stringify([state.sessionId, state.draft.submissionId]);
  const prior = parkedPastes.get(key);
  if (prior && prior.sessionId !== state.sessionId) {
    error("原图片所属会话未确认，未停止等待。");
    return;
  }
  parkedPastes.set(key, { sessionId: state.sessionId, files: [...(prior?.files ?? []), file] });
  if (pastePending) {
    clearTimeout(pastePending.timer);
    pastePending = null;
  } else pasted.shift();
  pasteUncertain = false;
  syncFailed = false;
  deferred = null;
  error("图片已暂存在当前面板，原稿中已加入的附件保留；请核对后再操作。");
  flushText();
  continuePaste();
  updateEditor();
});
document.getElementById("paste-restore").addEventListener("click", () => {
  if (!state || pastePending || pasteUncertain) return;
  const selected = selectedParked();
  if (
    !selected ||
    parkedPreviewState !== "ready" ||
    !enabled(state, "images") ||
    selected.entry.files.length === 0
  )
    return;
  if (shownParked?.key !== selected.key || shownParked?.file !== selected.entry.files[0]) {
    error("暂存图片已变化，请重新核对。");
    updateEditor();
    return;
  }
  const { key, entry } = selected;
  if (state.draft.images.length + pasted.length >= 4) {
    error("原图片上限为四张；暂存副本保留，请先移除附件。");
    return;
  }
  const [file, ...rest] = entry.files;
  if (rest.length) parkedPastes.set(key, { ...entry, files: rest });
  else parkedPastes.delete(key);
  pasted.push(file);
  syncFailed = false;
  error("已重新排队图片；如果附件中已有相同图片，请核对并移除重复项。");
  flushText();
  continuePaste();
  updateEditor();
});
function discardParked(expectedState) {
  if (!state) return;
  const selected = selectedParked();
  if (!selected || parkedPreviewState !== expectedState) return;
  if (shownParked?.key !== selected.key || shownParked?.file !== selected.entry.files[0]) {
    error("暂存图片已变化，请重新核对。");
    updateEditor();
    return;
  }
  const { key, entry } = selected;
  const remaining = entry.files.slice(1);
  if (remaining.length) parkedPastes.set(key, { ...entry, files: remaining });
  else parkedPastes.delete(key);
  error("已丢弃这张暂存副本；原稿中已加入的附件不受影响。");
  updateEditor();
}
document.getElementById("paste-discard").addEventListener("click", () => discardParked("ready"));
document
  .getElementById("paste-discard-unpreviewed")
  .addEventListener("click", () => discardParked("failed"));
document.getElementById("paste-preview-retry").addEventListener("click", () => {
  if (parkedPreviewState !== "failed") return;
  previewedParked = null;
  updateEditor();
});
for (const tab of tabs)
  document.getElementById("tab-" + tab).addEventListener("click", () => selectTab(tab, true));
document.getElementById("tabs").addEventListener("keydown", (event) => {
  if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
  const index = tabs.findIndex(
    (tab) => document.getElementById("tab-" + tab) === document.activeElement,
  );
  if (index < 0) return;
  const next =
    event.key === "Home"
      ? 0
      : event.key === "End"
        ? tabs.length - 1
        : (index + (event.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length;
  event.preventDefault();
  selectTab(tabs[next], true);
  document.getElementById("tab-" + tabs[next]).focus();
});
for (const [id, command] of [
  ["select-bridge", "bridge.select"],
  ["connect-bridge", "bridge.connect"],
  ["new-session", "session.new"],
])
  document.getElementById(id).addEventListener("click", () => dispatch({ command }));
for (const [id, command] of [
  ["choose-image", "image.choose"],
  ["choose-file", "file.choose"],
])
  document.getElementById(id).addEventListener("click", () => {
    if (state) dispatch({ command, ...draftArgs(state) });
  });
for (const [id, mode] of [
  ["send-steer", "steer"],
  ["send-interrupt", "interrupt-send"],
]) {
  document.getElementById(id).addEventListener("click", () => {
    const target = state?.inputQueue.value?.activity?.activity?.identity;
    if (!state || !target || document.getElementById(id).disabled) return;
    dispatch({ command: "draft.deliver", ...draftArgs(state), mode, target: { ...target } });
  });
}
for (const [id, command] of [
  ["queue-edit-refresh", "queue.editRefresh"],
  ["queue-edit-cancel", "queue.editCancel"],
  ["queue-edit-status", "queue.editStatus"],
  ["queue-edit-release", "queue.editRelease"],
]) {
  document.getElementById(id).addEventListener("click", () => {
    if (state && !document.getElementById(id).disabled) dispatch({ command, ...draftArgs(state) });
  });
}
for (const [id, operation] of [
  ["send", "message"],
  ["init", "init"],
])
  document.getElementById(id).addEventListener("click", () => {
    if (state)
      dispatch(
        state.draft.editing
          ? { command: "queue.editSave", ...draftArgs(state) }
          : { command: "draft.submit", ...draftArgs(state), operation },
      );
  });
document.getElementById("find-file").addEventListener("click", () => {
  if (state)
    dispatch({
      command: "file.query",
      ...draftArgs(state),
      query: document.getElementById("file-query").value,
    });
});
nodes.mode.addEventListener("change", () =>
  dispatch({ command: "mode.set", mode: nodes.mode.value }),
);
document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape" || event.isComposing || composing || !state) return;
  if (historyImage) {
    event.preventDefault();
    clearHistoryImage(true, true);
    return;
  }
  if (!nodes.suggestions.hidden) {
    event.preventDefault();
    dispatch({ command: "file.dismiss", ...draftArgs(state) });
    return;
  }
  if (
    state.approvals.length ||
    /^(INPUT|TEXTAREA|SELECT)$/u.test(document.activeElement?.tagName || "")
  )
    return;
  const candidates = state.submissions.filter(
    (item) =>
      item.receipt?.sessionId === state.sessionId && ["accepted", "pending"].includes(item.phase),
  );
  const original = candidates.length === 1 ? candidates[0] : null;
  if (original && enabled(state, "cancel")) {
    event.preventDefault();
    dispatch({ command: "submission.cancel", submissionId: original.submissionId });
  }
});
selectTab(selectedTab);
vscode.postMessage({ version: 1, command: "ready" });
