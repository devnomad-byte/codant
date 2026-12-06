import {
  element,
  visible,
  button,
  heading,
  row,
  details,
  readStatus,
  enabled,
  draftArgs,
} from "./panel-dom.js";

const queuedSubmissionStates = {
  saving: "正在本地保稿，尚未确认保存",
  upload_wait: "原稿已保存在本机，等待传输",
  sending: "正在传输，入队未确认",
  stored: "原提交已持久记录",
  not_sent: "未确认入队，原稿保留",
  unknown: "结果未知，请查原操作",
  transferred: "原稿已恢复到新输入框，尚未发送",
};
const queuedSubmissionModes = {
  queue: "依次执行",
  "interrupt-send": "打断后发送",
  steer: "指导当前任务",
};

/** @param {import('../panel-types.js').PanelSnapshot} snapshot */
export function renderConversation(snapshot, nodes, post) {
  const pinned =
    nodes.messages.scrollHeight - nodes.messages.scrollTop - nodes.messages.clientHeight < 24;
  const oldScroll = nodes.messages.scrollTop;
  const old = new Map(Array.from(nodes.messages.children).map((node) => [node.dataset.key, node]));
  const next = [];
  for (const message of snapshot.messages) {
    let node = old.get(message.key);
    if (!node) {
      node = element("article", null, "message");
      node.dataset.key = message.key;
      node.append(element("header"), element("pre"), element("small"));
    }
    const [header, body, source] = node.children;
    const isQueuedInput = message.role === "user" && message.key.startsWith("queued-user:");
    const queuedInput = isQueuedInput
      ? snapshot.queuedSubmissions?.find(
          (input) => "queued-user:" + input.submissionId === message.key,
        )
      : undefined;
    header.textContent = isQueuedInput
      ? "user · " +
        (queuedInput === undefined
          ? "状态未确认，请查看共享队列或历史"
          : queuedSubmissionModes[queuedInput.mode] +
            " · " +
            queuedSubmissionStates[queuedInput.phase])
      : message.role +
        (message.input?.recovered && !message.input.local
          ? " · 恢复的实时输入（可能重复，历史未完整）"
          : message.streaming
            ? " · 输出中"
            : "");
    body.textContent = message.text;
    source.textContent =
      message.origin === null
        ? isQueuedInput
          ? queuedInput === undefined
            ? message.input?.imageCount === undefined || message.input.fileCount === undefined
              ? "本窗口原始输入；附件数量与队列状态未确认，请查看共享队列或历史。"
              : `本窗口原始输入 · ${message.input.imageCount} 张图片 · ${message.input.fileCount} 个文件引用；队列状态未确认，请查看共享队列或历史。`
            : `本窗口原始输入 · ${queuedInput.imageCount} 张图片 · ${queuedInput.fileCount} 个文件引用；执行状态请查看共享队列。`
          : message.input === undefined
            ? "未提供事件身份"
            : message.input.local
              ? message.input.imageCount === undefined || message.input.fileCount === undefined
                ? "本窗口原始输入；附件数量未确认。"
                : `本窗口原始输入 · ${message.input.imageCount} 张图片 · ${message.input.fileCount} 个文件引用；附件内容未在此展示。`
              : `其他入口输入 · 会话 ${visible(message.input.sessionId)} · 轮次 ${visible(message.input.turnId ?? "未确认")} · ${message.input.imageCount ?? 0} 张图片 · ${message.input.fileCount ?? 0} 个文件引用；附件内容未在此展示。`
        : "会话 " +
          visible(message.origin.sessionId) +
          " · 轮次 " +
          visible(message.origin.turnId) +
          " · 序列 " +
          message.origin.seq;
    node.dataset.role = message.role;
    next.push(node);
  }
  nodes.messages.replaceChildren(...next);
  if (!next.length)
    nodes.messages.append(element("p", "选择已有会话，或在当前工作区开始新会话。", "empty"));
  nodes.messages.scrollTop = pinned ? nodes.messages.scrollHeight : oldScroll;
  renderSubmissions(snapshot, nodes.submissions, post);
  renderSessionResult(snapshot, nodes.submissions, post);
  renderApprovals(snapshot, nodes.approvals, post);
  renderAttachments(snapshot, nodes.attachments, post);
  renderSuggestions(snapshot, nodes.suggestions, post);
}
function renderSubmissions(snapshot, parent, post) {
  const expanded = parent.querySelector("[data-queue-records]")?.dataset.expanded;
  const originalsExpanded = parent.querySelector("[data-local-originals]")?.dataset.expanded;
  parent.replaceChildren();
  renderQueuedSubmissions(snapshot, parent, post, expanded);
  renderLocalOriginals(snapshot, parent, post, originalsExpanded);
  if (!snapshot.submissions.length) return;
  heading(parent, "提交队列");
  parent.append(
    element("small", "保留在途原UUID与最近32份已结算摘要；完整永久对话请从历史视图读取。"),
  );
  const names = {
    queued: "本地排队（尚未持久入队）",
    sending: "正在发送",
    pending: "宿主正在核实",
    accepted: "已受理",
    completed: "已完成",
    not_sent: "未发送",
    unknown: "结果未知，保留原稿；请查询原提交",
  };
  for (const submission of snapshot.submissions) {
    const card = element("article", null, "card");
    row(card, "提交", submission.submissionId);
    row(card, "状态", names[submission.phase]);
    if (submission.receipt !== null) {
      row(card, "任务", submission.receipt.taskId);
      row(card, "根任务", submission.receipt.rootTaskId);
    }
    if (submission.query !== undefined) {
      row(card, "原UUID查询的任务", submission.query.taskId);
      row(card, "查询水位", submission.query.throughSeq);
      row(card, "原任务查询状态", submission.query.status);
    }
    if (submission.acquired !== undefined)
      details(
        card,
        "原提交已获完整结果（与清理确认状态分开）",
        JSON.stringify(submission.acquired, null, 2),
      );
    if (submission.error !== null) card.append(element("p", submission.error, "error"));
    details(card, "原始用户输入", submission.text);
    card.append(
      button(
        "查询原提交",
        { command: "submission.status", submissionId: submission.submissionId },
        post,
        snapshot.connection.status !== "connected",
      ),
    );
    if (
      (submission.receipt !== null || submission.query !== undefined) &&
      submission.phase !== "completed"
    )
      card.append(
        button(
          "取消该任务",
          { command: "submission.cancel", submissionId: submission.submissionId },
          post,
          !enabled(snapshot, "cancel"),
        ),
      );
    parent.append(card);
  }
}
function renderLocalOriginals(snapshot, parent, post, expanded) {
  const records = element("details");
  const list = snapshot.localOriginals;
  records.dataset.localOriginals = "true";
  if (expanded !== undefined) records.dataset.expanded = expanded;
  records.open = expanded === undefined ? list.phase !== "idle" : expanded === "true";
  const summary = element("summary", "本机保稿");
  summary.addEventListener("click", (event) => {
    event.preventDefault();
    records.open = !records.open;
    records.dataset.expanded = String(records.open);
  });
  records.append(summary);
  records.append(
    element(
      "small",
      "从当前所选桥的数据根查看。未连接时可在同机器、同数据根的 CLI 使用 /queue drafts。",
    ),
    button(
      "读取本机保稿",
      { command: "originals.list" },
      post,
      snapshot.connection.status !== "connected",
    ),
  );
  if (list.phase !== "idle") {
    records.append(button("关闭本机保稿", { command: "originals.close" }, post));
    readStatus(records, list);
  }
  if (list.value !== null) {
    if (list.value.length === 0) records.append(element("p", "当前数据根没有本地保稿。", "empty"));
    for (const original of list.value) {
      const card = element("article", null, "card");
      row(card, "原会话", original.sessionId);
      row(card, "原操作", original.operationId);
      row(
        card,
        "状态",
        original.status === "unknown"
          ? "未确认：可能已执行或仍在发送"
          : "已记录拒绝；原上传状态需核对",
      );
      row(card, "附件", `${original.imageCount} 张图片 · ${original.fileCount} 个文件引用`);
      card.append(element("p", visible(original.preview)));
      card.append(
        button(
          "查看完整原稿",
          { command: "originals.show", operationId: original.operationId },
          post,
        ),
      );
      records.append(card);
    }
  }
  const detail = snapshot.localOriginal;
  if (detail.phase !== "idle") {
    const card = element("article", null, "card");
    heading(card, "本机完整原稿", "h3");
    readStatus(card, detail);
    if (detail.value !== null) {
      const original = detail.value,
        envelope = original.envelope,
        body = envelope.body;
      row(card, "原会话", envelope.sessionId);
      row(card, "原实例", envelope.instanceId);
      row(card, "原操作", envelope.operationId);
      row(card, "原发送方式", queuedSubmissionModes[envelope.mode]);
      row(card, "原执行意图", body.operation?.kind ?? body.intent ?? "message");
      row(card, "原权限上限", body.permissionCeiling ?? "未确认");
      if (original.attempt) row(card, "原尝试权限上限", original.attempt.permissionCeiling);
      if (envelope.edit) row(card, "原编辑权限上限", envelope.edit.input.permissionCeiling);
      if (envelope.target) row(card, "原目标", JSON.stringify(envelope.target));
      row(card, "原工作区", envelope.workspaceRoot ?? "未记录；文件引用需重新选择");
      card.append(
        element(
          "p",
          "原操作可能已经执行或仍在发送；复制只创建未发送的新稿，原记录保留。请检查正文中的旧路径。",
          "error",
        ),
      );
      details(card, "完整正文", body.text, true);
      for (const [index, image] of (body.images ?? []).entries()) {
        const preview = element("img");
        preview.src = `data:${image.mime};base64,${image.dataB64}`;
        preview.alt = `原稿图片 ${index + 1}`;
        card.append(preview);
      }
      for (const file of body.files ?? []) row(card, "原文件引用（需重新选择）", file.path);
      if (original.recordedPhase === "attempted" && original.attempt) {
        card.append(
          element(
            "p",
            "查询上方原会话的原操作；不切换会话、不重发。只有回执完全匹配时才清理对应本机临时保稿。",
          ),
        );
        if (snapshot.connection.status !== "connected")
          card.append(element("p", "请重新连接原数据根的后台后查回；原稿保留。"));
        else if (!enabled(snapshot, "inputQueue"))
          card.append(element("p", "当前无法查回；请确认工作区受信任、后台支持共享队列。"));
        else if (detail.phase === "loading")
          card.append(element("p", "正在查回原操作，请等待结果。"));
        card.append(
          button(
            "查回并清理已确认的本地副本",
            { command: "originals.check", operationId: envelope.operationId },
            post,
            !enabled(snapshot, "inputQueue") ||
              detail.phase === "loading" ||
              snapshot.localOriginalCopy?.phase === "pending",
          ),
        );
      }
      row(card, "复制目标会话", snapshot.sessionId ?? "尚未选择");
      if (snapshot.sessionId === null)
        card.append(
          element("p", "请先新建或选择目标会话，再重新读取本机保稿。原文及附件仍可查看。"),
        );
      else
        card.append(
          element(
            "p",
            "将复制到当前会话；目标工作区路径未由此操作确认。请核对正文中的旧路径和 @，原文件引用须重新选择。",
          ),
        );
      const draft = snapshot.draft;
      const occupied =
        draft.text.length > 0 ||
        draft.images.length > 0 ||
        draft.files.length > 0 ||
        draft.editing !== undefined ||
        draft.permissionCeiling !== undefined;
      if (occupied) card.append(element("p", "当前输入框已有内容，请先保留或清空后重新查看原稿。"));
      card.append(
        button(
          "了解可能重复，复制为未发送新稿",
          { command: "originals.copy", operationId: envelope.operationId, ...draftArgs(snapshot) },
          post,
          snapshot.sessionId === null ||
            occupied ||
            !enabled(snapshot, "send") ||
            detail.phase === "loading" ||
            snapshot.localOriginalCopy?.phase === "pending",
        ),
      );
    }
    records.append(card);
  }
  parent.append(records);
}
function renderQueuedSubmissions(snapshot, parent, post, expanded) {
  if (!snapshot.queuedSubmissions?.length) return;
  const records = element("details");
  records.dataset.queueRecords = "true";
  const unresolved = snapshot.queuedSubmissions.filter(
    (item) =>
      !["stored", "transferred"].includes(item.phase) ||
      (item.phase === "stored" && Boolean(item.error)),
  ).length;
  if (expanded !== undefined) records.dataset.expanded = expanded;
  records.open = expanded === undefined ? unresolved > 0 : expanded === "true";
  const summary = element(
    "summary",
    `本窗口发送记录（${snapshot.queuedSubmissions.length}）${unresolved ? ` · ${unresolved} 份待处理` : ""}`,
  );
  summary.addEventListener("click", (event) => {
    event.preventDefault();
    records.open = !records.open;
    records.dataset.expanded = String(records.open);
  });
  records.append(summary);
  records.append(
    element(
      "small",
      "在扩展宿主所在机器、同一用户的终端，将 CODANT_DATA_DIR 设为下列数据根，启动 codant 后运行 /queue drafts 或 /queue show <原操作ID>。",
    ),
  );
  parent.append(records);
  for (const input of snapshot.queuedSubmissions) {
    const card = element("article", null, "card");
    row(card, "输入", input.inputId);
    row(card, "原操作", input.operationId);
    row(card, "原桥数据根", input.dataDirectory);
    row(card, "状态", queuedSubmissionStates[input.phase]);
    row(card, "附件", `${input.imageCount} 张图片 · ${input.fileCount} 个文件引用`);
    if (input.receipt !== null) {
      row(card, "队列状态", input.receipt.input.delivery);
      row(card, "指导采用", input.receipt.input.adoption);
      row(card, "任务状态", input.receipt.input.taskOutcome);
    }
    if (input.error) card.append(element("p", input.error, "error"));
    if (input.phase === "stored" && input.error)
      card.append(
        element(
          "p",
          "请先关闭或重新加载持有原操作的 VS Code 窗口，再连接同一数据根并查看本机原稿后查回。",
        ),
      );
    details(card, "完整原始输入文本", input.text);
    card.append(
      button(
        "查询原操作",
        { command: "submission.status", submissionId: input.submissionId },
        post,
        snapshot.connection.status !== "connected",
      ),
    );
    card.append(
      button(
        "恢复到空白新稿（含附件）",
        { command: "submission.copy", submissionId: input.submissionId },
        post,
        !enabled(snapshot, "inputQueue") || !["stored", "not_sent"].includes(input.phase),
      ),
    );
    records.append(card);
  }
}
function renderSessionResult(snapshot, parent, post) {
  const original = snapshot.sessionResult;
  if (original === undefined) return;
  const card = element("article", null, "card");
  row(card, "原会话调用", original.method);
  row(card, "已取得会话ID", original.result.sessionId);
  row(card, "附着确认", original.ready ? "原附着已确认" : "尚未确认当前附着；不是新建失败证明");
  if (original.currentSource !== true)
    card.append(element("p", "此回执来自先前现场，仅供核对；不会自动附着。"));
  details(card, "完整原会话回执", JSON.stringify(original.result, null, 2));
  if (!original.ready)
    card.append(
      button(
        "明确附着此原会话",
        { command: "session.attach", id: original.result.sessionId },
        post,
        snapshot.connection.status !== "connected" ||
          original.attachable !== true ||
          !enabled(snapshot, "sessionAttach"),
      ),
    );
  parent.append(card);
}
function renderApprovals(snapshot, parent, post) {
  parent.replaceChildren();
  parent.hidden = snapshot.approvals.length === 0;
  if (parent.hidden) return;
  const pending = snapshot.approvals.filter((value) => value.phase === "pending").length;
  heading(parent, `审批（${snapshot.approvals.length}） · 待处理 ${pending}`);
  for (const approval of snapshot.approvals) {
    const card = element("article", null, "card approval");
    row(card, "审批", approval.approvalId);
    row(card, "工具", approval.tool);
    row(card, "路径", approval.path);
    if (approval.identity === null)
      card.append(element("p", "执行身份未提供；不推定属于当前任务。"));
    else {
      row(card, "任务", approval.identity.taskId);
      row(card, "动作", approval.identity.actionId);
      row(card, "蚁", approval.identity.agentId);
      row(card, "世代", approval.identity.generation);
    }
    details(card, "完整预览", approval.preview, true);
    if (approval.error !== null) card.append(element("p", approval.error, "error"));
    if (approval.phase !== "pending")
      card.append(
        element(
          "p",
          approval.phase === "responding" ? "正在提交决定；保留此审批" : "审批当前不可处理",
        ),
      );
    const actions = element("div", null, "actions");
    for (const [label, decision] of [
      ["批准一次", "approved"],
      ["批准本会话", "approved_for_session"],
      ["拒绝", "denied"],
      ["中止", "abort"],
    ])
      actions.append(
        button(
          label,
          { command: "approval.respond", approvalId: approval.approvalId, decision },
          post,
          snapshot.connection.status !== "connected" || approval.phase !== "pending",
        ),
      );
    card.append(actions);
    parent.append(card);
  }
}
function renderAttachments(snapshot, parent, post) {
  parent.replaceChildren();
  const args = draftArgs(snapshot);
  const copying = snapshot.localOriginalCopy?.phase === "pending";
  const binding = snapshot.draft.fileBinding;
  const staleFiles =
    binding !== undefined &&
    (binding.sceneRevision !== snapshot.sceneRevision || binding.sessionId !== snapshot.sessionId);
  const unconfirmed = new Set(snapshot.draft.unconfirmedFileIndexes ?? []);
  if (snapshot.draft.recoveredFrom?.mayHaveRun)
    parent.append(element("p", "原操作可能已经执行或仍在发送；当前是未发送的新稿。", "error"));
  if (snapshot.draft.permissionCeiling !== undefined) {
    parent.append(
      element(
        "small",
        `恢复稿权限上限：${snapshot.draft.permissionCeiling}；当前会话和后台审批可能进一步收紧。`,
      ),
    );
    if (!enabled(snapshot, "inputQueue"))
      parent.append(
        element(
          "p",
          snapshot.connection.status === "connected"
            ? "当前后台不能安全保留恢复稿权限上限；原稿未发送，请升级并重新连接。"
            : "请重新连接支持保留恢复稿权限上限的后台；原稿未发送。",
          "error",
        ),
      );
  }
  for (const image of snapshot.draft.images) {
    const chip = element("div", null, "attachment");
    if (
      image.preview !== null &&
      /^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/]+=*$/u.test(image.preview)
    ) {
      const preview = element("img");
      preview.src = image.preview;
      preview.alt = image.label;
      chip.append(preview);
    }
    chip.append(
      element("span", visible(image.label) + " · " + image.mime),
      button(
        "移除图片",
        { command: "image.remove", ...args, imageId: image.id },
        post,
        !enabled(snapshot, "images") || snapshot.draft.saving === true || copying,
      ),
    );
    parent.append(chip);
  }
  snapshot.draft.files.forEach((file, index) => {
    const chip = element("div", null, "attachment");
    chip.append(
      element(
        "span",
        visible(file.path) + (staleFiles || unconfirmed.has(index) ? " · 待重新选择" : ""),
      ),
      button(
        "移除附件",
        { command: "file.remove", ...args, index },
        post,
        !enabled(snapshot, "send") || snapshot.draft.saving === true || copying,
      ),
    );
    parent.append(chip);
  });
  if (snapshot.draft.files.length > 0 && (staleFiles || unconfirmed.size > 0))
    parent.append(
      element("p", "请移除未确认文件，再从当前会话的文件建议重新选择，之后才能发送。", "error"),
    );
  if (snapshot.draft.images.length || snapshot.draft.files.length)
    parent.append(element("small", "按显示顺序发送；附件建议不授予文件读取权限。"));
  if (snapshot.draft.saving === true)
    parent.append(element("small", "正在本地保稿，尚未确认；关闭扩展可能丢失，文本可选择复制。"));
  if (snapshot.draft.error !== null) parent.append(element("p", snapshot.draft.error, "error"));
}
function renderSuggestions(snapshot, parent, post) {
  parent.replaceChildren();
  parent.hidden = snapshot.suggestions.phase === "idle";
  if (parent.hidden) return;
  heading(parent, "工作区文件建议");
  readStatus(parent, snapshot.suggestions);
  parent.append(button("关闭建议", { command: "file.dismiss", ...draftArgs(snapshot) }, post));
  const value = snapshot.suggestions.value;
  if (value === null) return;
  if (value.draftRevision !== snapshot.draft.revision) {
    parent.append(element("p", "原输入稿已变化，请重新查询建议。"));
    return;
  }
  for (const suggestion of value.page.items)
    parent.append(
      button(
        visible(suggestion.path),
        { command: "file.select", ...draftArgs(snapshot), path: suggestion.path },
        post,
        !enabled(snapshot, "files"),
      ),
    );
  if (!value.page.complete)
    parent.append(element("p", "本次建议不是完整列表：" + value.page.reasons.join("、")));
  if (snapshot.suggestions.more)
    parent.append(
      button(
        "读取下一页建议",
        { command: "file.more", ...draftArgs(snapshot) },
        post,
        !enabled(snapshot, "files"),
      ),
    );
}
