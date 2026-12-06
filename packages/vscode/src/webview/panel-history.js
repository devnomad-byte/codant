import {
  element,
  visible,
  identity,
  json,
  button,
  heading,
  row,
  details,
  table,
  readStatus,
  enabled,
  draftArgs,
} from "./panel-dom.js";

/** @param {import('../panel-types.js').PanelSnapshot} snapshot */
export function renderHistory(snapshot, parent, post) {
  parent.replaceChildren();
  heading(parent, "会话与完整历史");
  const localDrafts = snapshot.localDraftSessions ?? [];
  if (localDrafts.length > 0) {
    heading(parent, "本窗口会话原稿");
    parent.append(
      element("p", "原稿仅保留在当前扩展内存，关闭 VS Code 可能丢失；查看或连接不会发送。"),
    );
    for (const entry of localDrafts) {
      const card = element("article", null, "card");
      row(card, "原会话", entry.sessionId);
      row(card, "编辑器工作区", entry.workspace);
      row(card, "附件", `${entry.imageCount} 张图片 · ${entry.fileCount} 个文件引用`);
      card.append(
        element(
          "p",
          entry.attachable
            ? "原实例与工作区已匹配；连接后仍需核对原稿。"
            : "原实例或工作区尚未确认；可先查看并手动保存原稿。",
        ),
        button("查看本机原稿", { command: "localDraft.show", token: entry.token }, post),
        button(
          "连接原会话",
          { command: "localDraft.attach", token: entry.token },
          post,
          !entry.attachable || !enabled(snapshot, "sessionAttach"),
        ),
      );
      if (entry.editing)
        card.append(
          button(
            "取消未尝试编辑并转为新消息",
            { command: "localDraft.copy", token: entry.token, ...draftArgs(snapshot) },
            post,
            !entry.copyable ||
              !enabled(snapshot, "send") ||
              snapshot.localOriginalCopy?.phase === "pending",
          ),
        );
      if (snapshot.localDraftPreview?.token === entry.token) {
        const draft = snapshot.localDraftPreview.draft;
        card.append(element("p", "完整正文（可选择复制）："), element("pre", draft.text));
        for (const image of draft.images) {
          row(card, "原图片", `${image.label} · ${image.mime}`);
          if (image.preview !== null) {
            const preview = element("img");
            preview.src = image.preview;
            preview.alt = image.label;
            preview.setAttribute("class", "local-draft-preview");
            card.append(preview);
          }
        }
        for (const file of draft.files) row(card, "原文件引用", visible(json(file)));
        card.append(element("p", "如原稿曾提交，请先核对原操作；此预览不能证明请求未执行。"));
        card.append(button("关闭原稿预览", { command: "localDraft.hide" }, post));
      }
      parent.append(card);
    }
  }
  const actions = element("div", null, "actions");
  for (const [label, source] of [
    ["保存的会话", "sessions"],
    ["归档历史", "archives"],
  ])
    actions.append(
      button(label, { command: "catalog.open", source }, post, !enabled(snapshot, "history")),
    );
  parent.append(actions);
  readStatus(parent, snapshot.catalog);
  const catalog = snapshot.catalog.value;
  const currentCatalog = snapshot.catalog.phase === "available";
  if (catalog !== null) {
    if (catalog.source === "archives") parent.append(element("p", "归档历史仅供只读查看。"));
    for (const entry of catalog.entries) {
      const card = element("article", null, "card");
      row(card, "会话", entry.id);
      row(card, "原文件字节", entry.size);
      row(card, "消息数", entry.messages < 0 ? "未提供" : entry.messages);
      row(card, "更新时间", new Date(entry.updatedAt * 1000).toLocaleString());
      if (entry.firstUserMessage !== undefined) card.append(element("p", entry.firstUserMessage));
      card.append(
        button(
          "读取完整历史",
          { command: "history.open", id: entry.id, source: catalog.source },
          post,
          !enabled(snapshot, "history") || !currentCatalog,
        ),
      );
      if (catalog.source === "sessions") {
        card.append(
          button(
            "恢复此会话",
            { command: "session.resume", id: entry.id, source: catalog.source },
            post,
            !enabled(snapshot, "sessionResume") || !currentCatalog,
          ),
        );
        card.append(
          button(
            "连接此会话",
            { command: "session.attach", id: entry.id },
            post,
            !enabled(snapshot, "sessionAttach") || !currentCatalog,
          ),
        );
      }
      parent.append(card);
    }
    if (catalog.previous)
      parent.append(
        button(
          "较新的会话",
          { command: "catalog.previous" },
          post,
          !enabled(snapshot, "history") || !currentCatalog,
        ),
      );
    if (snapshot.catalog.more)
      parent.append(
        button(
          "更早的会话",
          { command: "catalog.more" },
          post,
          !enabled(snapshot, "history") || !currentCatalog,
        ),
      );
  }
  readStatus(parent, snapshot.history);
  const history = snapshot.history.value;
  if (history === null) return;
  row(parent, "会话", history.id);
  row(parent, "来源", history.source);
  row(
    parent,
    "读取进度",
    history.progress.readBytes + " / " + history.progress.totalBytes + " 字节",
  );
  parent.append(
    element(
      "p",
      history.media === "saved-fields"
        ? "附件字段来自保存的引用、选择和采集记录。可用的历史原图需明确打开，原图预览不确认模型已收到图片。"
        : history.media === "pending"
          ? "正在确认历史附件读取能力。"
          : "旧服务仅提供正文，未提供附件字段；这不代表原始附件丢失。",
    ),
  );
  if (
    !history.readerClosed &&
    history.imagePreview?.phase !== "available" &&
    history.imagePreview
  ) {
    const status = element(
      "p",
      history.imagePreview.phase === "checking"
        ? "正在检查历史原图预览能力。"
        : history.imagePreview.phase === "unsupported"
          ? "当前服务未提供历史原图预览，已读取的附件字段保留。"
          : "未能确认历史原图预览能力，已读取的附件字段保留。可重新打开历史后重试。",
    );
    status.setAttribute("role", "status");
    parent.append(status);
  }
  const records = element("div", null, "history-records");
  const ends = new Map(),
    rawRecords = new Map();
  for (const fragment of history.fragments) {
    if (fragment.kind === "record") rawRecords.set(fragment.lineOffset, fragment.valid);
    else if (fragment.kind === "attachmentEnd")
      ends.set(`${fragment.lineOffset}/${fragment.group}/${fragment.index}`, fragment.valid);
  }
  const groups = {
    record: "记录关联",
    contentParts: "有序内容",
    images: "图片引用",
    files: "文件选择",
    facts: "附件采集事实",
  };
  const previewable = new Set(
    history.imagePreview?.images.map(({ lineOffset, partIndex }) => `${lineOffset}/${partIndex}`),
  );
  for (const fragment of history.fragments) {
    const card = element("article", null, "history-fragment");
    if (fragment.kind === "text") {
      const label =
        "原记录偏移 " +
        fragment.lineOffset +
        " · " +
        fragment.field +
        (fragment.toolIndex === undefined ? "" : " · 工具 " + fragment.toolIndex) +
        " · 文本偏移 " +
        fragment.textOffset;
      card.append(element("small", label), element("pre", fragment.text));
    } else if (fragment.kind === "attachment") {
      const end = ends.get(`${fragment.lineOffset}/${fragment.group}/${fragment.index}`);
      const record = rawRecords.get(fragment.lineOffset);
      const status =
        end === undefined || record === undefined
          ? "解析中"
          : !end || !record
            ? "元数据损坏"
            : "保存字段";
      card.append(
        element(
          "small",
          `${groups[fragment.group]} #${fragment.index + 1} · ${fragment.field} · ${status} · 原记录偏移 ${fragment.lineOffset} · 文本偏移 ${fragment.textOffset}`,
        ),
        element("pre", visible(fragment.text)),
      );
    } else if (fragment.kind === "attachmentEnd") {
      card.append(
        element(
          "small",
          `${groups[fragment.group]} #${fragment.index + 1} · ${fragment.valid ? "附件结构完整" : "附件元数据损坏"}${fragment.message ? `：${visible(fragment.message)}` : ""}`,
        ),
      );
      if (
        fragment.group === "contentParts" &&
        history.imagePreview?.phase === "available" &&
        previewable.has(`${fragment.lineOffset}/${fragment.index}`)
      )
        card.append(
          button(
            `查看原图（有序内容 #${fragment.index + 1}）`,
            {
              command: "history.image",
              readerId: history.imagePreview.readerId,
              lineOffset: fragment.lineOffset,
              partIndex: fragment.index,
            },
            post,
            history.readerClosed ||
              snapshot.history.phase !== "available" ||
              !enabled(snapshot, "history"),
          ),
        );
    } else if (fragment.kind === "notice") card.append(element("p", fragment.message, "notice"));
    else
      card.append(
        element(
          "small",
          "原记录偏移 " +
            fragment.lineOffset +
            " · " +
            identity(fragment.role) +
            (fragment.compacted ? " · 已压缩记录" : "") +
            (fragment.valid ? "" : " · 非完整记录"),
        ),
      );
    records.append(card);
  }
  parent.append(records);
  if (!history.done && snapshot.history.more)
    parent.append(
      button(
        "继续读取原分页",
        { command: "history.more" },
        post,
        !enabled(snapshot, "history") || snapshot.history.phase === "loading",
      ),
    );
  if (history.done) parent.append(element("p", "此捕获版本的历史分页已读完。"));
  if (history.readerClosed) {
    const status = element("p", "历史读取已关闭，已读内容保留。");
    status.setAttribute("role", "status");
    parent.append(status);
  }
  parent.append(
    button(
      "关闭历史读取",
      { command: "history.close" },
      post,
      history.readerClosed ||
        snapshot.connection.status !== "connected" ||
        snapshot.history.phase === "loading",
    ),
  );
}
export function renderPlan(snapshot, parent, post) {
  parent.replaceChildren();
  heading(parent, "当前会话计划");
  parent.append(
    button(
      "读取真实计划",
      { command: "plan.read" },
      post,
      !enabled(snapshot, "plan") || snapshot.plan.phase === "loading",
    ),
  );
  readStatus(parent, snapshot.plan);
  const value = snapshot.plan.value;
  if (value === null) return;
  if (value.status !== "found") {
    row(parent, "结果", value.status);
    if (value.reason) row(parent, "原因", value.reason);
    return;
  }
  row(parent, "计划状态", value.state);
  if (value.reason) row(parent, "原因", value.reason);
  if (value.confirmed !== undefined) {
    const current = value.confirmed;
    row(
      parent,
      "现场关系",
      { current: "宿主已确认当前现场", historical: "历史计划", unknown: "现场关系未知" }[
        current.relation
      ],
    );
    row(parent, "原身份", visible(json(current.identity)));
    table(
      parent,
      ["步骤", "状态"],
      current.data.map((step) => [step.step, step.status]),
    );
    details(parent, "计划说明", current.explanation.text, true);
    row(
      parent,
      "说明分页",
      current.explanation.endOffset + " / " + current.explanation.totalLength,
    );
    if (current.redacted) parent.append(element("p", "原数据已按宿主规则隐去敏感部分。"));
  }
  if (value.pending !== undefined)
    details(parent, "未确认的工具结果", visible(json(value.pending)));
  if (value.legacy !== undefined)
    details(parent, "历史工具文本（不视为当前已确认计划）", value.legacy.text, true);
  if (snapshot.plan.more)
    parent.append(
      button(
        "继续读取计划分页",
        { command: "plan.more" },
        post,
        !enabled(snapshot, "plan") || snapshot.plan.phase === "loading",
      ),
    );
}
export function renderContext(snapshot, parent, post) {
  parent.replaceChildren();
  heading(parent, "上下文占用");
  parent.append(
    button("读取占用", { command: "context.read" }, post, !enabled(snapshot, "context")),
  );
  readStatus(parent, snapshot.context);
  const value = snapshot.context.value;
  if (value === null) return;
  if (value.measurement === null) parent.append(element("p", "上下文测量未提供。"));
  else {
    const measurement = value.measurement;
    row(
      parent,
      "已用 / 窗口",
      measurement.usedTokens + " / " + identity(measurement.contextWindow),
    );
    row(parent, "来源", measurement.source);
    row(
      parent,
      "占用比例",
      measurement.ratio == null ? null : (measurement.ratio * 100).toFixed(1) + "%",
    );
    if (measurement.contextWindow > 0) {
      const progress = element("progress");
      progress.max = measurement.contextWindow;
      progress.value = measurement.usedTokens;
      progress.setAttribute("aria-label", "上下文占用");
      parent.append(progress);
    }
    details(parent, "原占用分类", visible(json(measurement)));
  }
  const running = value.compact.phase === "running";
  parent.append(
    button(
      "压缩当前上下文",
      { command: "context.compact" },
      post,
      !enabled(snapshot, "compact") || running,
    ),
    button(
      "刷新当前上下文",
      { command: "context.refresh" },
      post,
      !enabled(snapshot, "refresh") || running,
    ),
  );
  row(parent, "压缩状态", value.compact.phase);
  if (value.compact.error !== null) parent.append(element("p", value.compact.error, "error"));
  if (value.compact.result !== null)
    details(parent, "原压缩结果", visible(json(value.compact.result)), true);
}
export function renderUsage(snapshot, parent, post) {
  parent.replaceChildren();
  heading(parent, "原始用量与本地预算");
  parent.append(
    button(
      "读取用量",
      { command: "usage.read" },
      post,
      !enabled(snapshot, "usage") || snapshot.usage.phase === "loading",
    ),
  );
  readStatus(parent, snapshot.usage);
  const value = snapshot.usage.value;
  if (value === null) return;
  if (value.status !== "available") {
    row(parent, "原因", value.reason);
    return;
  }
  row(parent, "计量覆盖", value.coverage.status);
  row(parent, "原请求分页", value.endOffset + " / " + value.totalRequests);
  parent.append(element("p", "空值表示未测量；本地预算不是账户额度或计费。缓存按原模型语义显示。"));
  for (const [label, data] of [
    ["会话累计", value.session],
    ["观察区间", value.observed],
    ["本地根预算", value.budget],
    ["账户计费（宿主未提供）", value.account],
    ["压缩尝试", value.compaction],
    ["上下文来源", value.context],
    ["原始计量覆盖", value.coverage],
  ])
    details(parent, label, visible(json(data)), label === "会话累计");
  for (const ticket of value.data) details(parent, "原请求凭据", visible(json(ticket)));
  if (snapshot.usage.more)
    parent.append(
      button(
        "继续读取请求分页",
        { command: "usage.more" },
        post,
        !enabled(snapshot, "usage") || snapshot.usage.phase === "loading",
      ),
    );
}
