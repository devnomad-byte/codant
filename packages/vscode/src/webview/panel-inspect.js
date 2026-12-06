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
} from "./panel-dom.js";

function originalBytes(bytes, encoding) {
  if (bytes === undefined) return "原输出尚未提供";
  if (encoding === "utf8") {
    try {
      return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
        .decode(bytes)
        .replace(
          /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\ufeff]/gu,
          (char) => "\\u" + char.charCodeAt(0).toString(16).padStart(4, "0"),
        );
    } catch {
      return "原声明为 UTF-8 的输出不可显示；未作替换解码。";
    }
  }
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 8192)
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  return "原始二进制输出（base64）：\n" + btoa(binary);
}
/** @param {import('../panel-types.js').PanelSnapshot} snapshot */
export function renderDiff(snapshot, parent, post) {
  const oldPath = parent.querySelector("input")?.value;
  parent.replaceChildren();
  heading(parent, "原始字节差异");
  const label = element("label", "限定原工作区路径（留空读取工作区）");
  const input = element("input");
  input.type = "text";
  input.value = oldPath || "";
  input.dataset.focus = "diff-path";
  input.placeholder = "例如 src/main.ts";
  label.append(input);
  parent.append(label);
  parent.append(
    button(
      "捕获差异",
      { command: "diff.open", path: null },
      (command) => post({ ...command, path: input.value === "" ? null : input.value }),
      !enabled(snapshot, "diff") || snapshot.diff.phase === "loading",
    ),
  );
  readStatus(parent, snapshot.diff);
  const value = snapshot.diff.value;
  if (value === null) return;
  row(parent, "版本", value.version);
  row(parent, "捕获时间", value.capturedAt);
  if (value.scope !== null) row(parent, "原范围", visible(json(value.scope)));
  parent.append(
    element("p", "这是原始字节比较。相等不表示 Git 转换后的逻辑干净；外部过滤器不会执行。"),
  );
  details(parent, "完整原始汇总与来源", visible(json(value.summary)), true);
  if (value.hints !== null) {
    heading(parent, "转换声明来源（未比较）", "h3");
    row(parent, "来源完整", value.hints.complete);
    for (const source of value.hints.sources)
      details(parent, identity(source.origin), visible(json(source)));
    for (const unresolved of value.hints.unresolved)
      parent.append(element("p", unresolved, "notice"));
  }
  for (const record of value.records) {
    const metadata = record.metadata;
    const card = element("article", null, "card diff-record");
    heading(card, visible(metadata.path) + " · " + metadata.view + " · " + metadata.status, "h3");
    row(card, "原索引阶段", metadata.stage);
    row(card, "捕获完整", metadata.complete);
    if (metadata.reason !== undefined) row(card, "未完成原因", metadata.reason);
    details(card, "原始两侧、标志、模式与来源", visible(json(metadata)));
    if (metadata.comparison !== undefined) {
      details(
        card,
        "完整原 patch",
        originalBytes(record.patch, metadata.comparison.patch.encoding),
        true,
      );
      details(
        card,
        "完整原 stderr",
        originalBytes(record.stderr, metadata.comparison.stderr.encoding),
      );
    } else card.append(element("p", "此记录没有原比较输出；不推定不存在差异。"));
    card.append(
      button(
        "在编辑器中打开原文件",
        { command: "diff.openFile", record: record.record },
        post,
        !enabled(snapshot, "diff"),
      ),
    );
    parent.append(card);
  }
  if (snapshot.diff.more)
    parent.append(
      button(
        "继续读取同版本差异",
        { command: "diff.more" },
        post,
        !enabled(snapshot, "diff") || snapshot.diff.phase === "loading",
      ),
    );
  parent.append(
    button(
      "刷新捕获",
      { command: "diff.refresh" },
      post,
      !enabled(snapshot, "diff") || snapshot.diff.phase === "loading",
    ),
    button(
      "关闭原查询",
      { command: "diff.close" },
      post,
      !enabled(snapshot, "diff") || snapshot.diff.phase === "loading",
    ),
  );
  if (!value.finished) parent.append(element("p", "分页尚未读完；当前显示不是全部记录。"));
}
export function renderSwarm(snapshot, parent, post) {
  const owner = snapshot.viewId + ":" + snapshot.sceneRevision + ":" + snapshot.sessionId;
  const same = parent.dataset.owner === owner;
  const localTarget = same ? parent.querySelector("select")?.value : undefined;
  const localText = same ? parent.querySelector("textarea")?.value : undefined;
  parent.dataset.owner = owner;
  parent.replaceChildren();
  heading(parent, "真实蚁群与任务");
  parent.append(button("刷新蚁群", { command: "swarm.read" }, post, !enabled(snapshot, "swarm")));
  readStatus(parent, snapshot.swarm);
  const value = snapshot.swarm.value;
  if (value === null) return;
  row(parent, "原快照序列", value.seq);
  table(
    parent,
    ["蚁", "蚁种", "状态", "深度", "动作"],
    value.ants.map((ant) => [ant.id, ant.caste, ant.status, ant.depth, ant.detail]),
  );
  for (const ant of value.ants) details(parent, "蚁来源 " + identity(ant.id), visible(json(ant)));
  heading(parent, "原任务与租约", "h3");
  for (const task of value.tasks) {
    const card = element("article", null, "card");
    row(card, "任务", task.id);
    row(card, "标题", task.title);
    row(card, "状态", task.status);
    row(card, "认领者", task.claimedBy);
    if (task.lease === null) row(card, "原匹配租约", null);
    else details(card, "原匹配租约", visible(json(task.lease)));
    parent.append(card);
  }
  heading(parent, "五类信息素的原有效浓度", "h3");
  for (const type of ["alarm", "intent", "doubt", "trail", "success"]) {
    const data = value.pheromones.filter((item) => item.type === type);
    heading(parent, type, "h4");
    if (!data.length) parent.append(element("p", "原快照无此类型数据；不补零或推测浓度。"));
    else
      table(
        parent,
        ["任务", "有效浓度", "原条数"],
        data.map((item) => [item.taskId, item.effective, item.count]),
      );
  }
  const target = element("select");
  target.setAttribute("aria-label", "收件蚁");
  target.dataset.focus = "swarm-target";
  for (const ant of value.ants) {
    const option = element("option", identity(ant.id));
    option.value = ant.id;
    target.append(option);
  }
  const originalTarget = localTarget ?? value.message.antId;
  if (value.ants.some((ant) => ant.id === originalTarget)) target.value = originalTarget;
  const text = element("textarea");
  text.setAttribute("aria-label", "给该蚁的消息");
  text.dataset.focus = "swarm-text";
  text.value = localText ?? value.message.text;
  const sending = value.message.phase === "sending";
  target.disabled = sending;
  text.disabled = sending;
  parent.append(
    target,
    text,
    button(
      "明确发送给此蚁",
      { command: "swarm.message", antId: "", text: "" },
      () => post({ command: "swarm.message", antId: target.value, text: text.value }),
      !enabled(snapshot, "swarm") || sending || value.ants.length === 0,
    ),
  );
  row(
    parent,
    "消息状态",
    value.message.phase === "accepted" ? "已受理（未声称已执行完成）" : value.message.phase,
  );
  if (value.message.error !== null) parent.append(element("p", value.message.error, "error"));
}
