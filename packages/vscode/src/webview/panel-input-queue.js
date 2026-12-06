import {
  element,
  button,
  heading,
  row,
  details,
  readStatus,
  enabled,
  visible,
} from "./panel-dom.js";

const modes = { queue: "依次执行", "interrupt-send": "打断后发送", steer: "指导当前任务" };
const states = {
  queued: "待执行",
  paused: "已暂停",
  waitingForStop: "等待原任务停止",
  dispatching: "派发中",
  accepted: "已受理",
  withdrawn: "已撤回（历史保留）",
  unknown: "未确认",
};
const phases = {
  sending: "操作发送中",
  recorded: "操作已记录",
  not_sent: "操作未确认入队",
  unknown: "操作结果未知",
};

function renderSavedQueue(snapshot, parent, post) {
  const read = snapshot.savedQueue;
  const page = read.value;
  const live =
    enabled(snapshot, "inputQueue") &&
    snapshot.inputQueue.phase === "available" &&
    read.phase !== "loading";
  const currentPage = live && read.phase === "available";
  heading(parent, "已保存输入 · 当前工作区 · 只读");
  const controls = element("div", null, "actions");
  controls.append(
    button("首页", { command: "queue.saved" }, post, !live),
    button("上一页", { command: "queue.savedPrevious" }, post, !currentPage || !page?.previous),
    button("下一页", { command: "queue.savedNext" }, post, !currentPage || !read.more),
    button("返回共享队列", { command: "queue.savedClose" }, post),
  );
  parent.append(controls);
  readStatus(parent, read);
  if (!page) return;
  if (!page.items.length)
    parent.append(
      element("p", read.more ? "本页无匹配，仍可查看下一页。" : "本页没有已保存输入。", "empty"),
    );
  for (const item of page.items) {
    const card = element("article", null, "card");
    card.append(element("p", visible(item.preview)));
    row(card, "原会话", item.sessionId);
    row(card, "输入 / 修订", item.inputId + " / " + item.revision);
    row(card, "投递", states[item.delivery]);
    row(card, "任务 / 物理状态", item.taskOutcome + " / " + item.physicalState);
    row(card, "采用", item.adoption);
    card.append(
      button(
        "查阅原文",
        { command: "queue.savedBody", inputId: item.inputId, revision: item.revision },
        post,
        !currentPage,
      ),
    );
    if (page.body?.inputId === item.inputId && page.body.revision === item.revision) {
      row(card, "原图片 / 文件引用", page.body.images + " / " + page.body.files.length);
      for (const path of page.body.files) card.append(element("p", visible(path)));
      card.append(element("pre", page.body.text.split(/\r?\n/u).map(visible).join("\n")));
    }
    parent.append(card);
  }
}

export function renderInputQueue(snapshot, parent, post) {
  parent.replaceChildren();
  if (snapshot.savedQueue !== undefined) {
    renderSavedQueue(snapshot, parent, post);
    return;
  }
  if (!snapshot.features.includes("inputQueue") && snapshot.inputQueue.phase === "idle") return;
  heading(parent, "共享输入队列");
  const live = enabled(snapshot, "inputQueue");
  const controls = element("div", null, "actions");
  controls.append(
    button("刷新 / 返回首项", { command: "queue.read" }, post, !live),
    button("下一页", { command: "queue.more" }, post, !live || !snapshot.inputQueue.more),
    button(
      "已保存输入",
      { command: "queue.saved" },
      post,
      !live || snapshot.inputQueue.phase !== "available",
    ),
  );
  parent.append(controls);
  readStatus(parent, snapshot.inputQueue);
  const page = snapshot.inputQueue.value;
  const moving = snapshot.queueMove;
  if (moving) {
    parent.append(
      element(
        "p",
        `移动源：${moving.inputId} / ${moving.revision}。${moving.queueVersion === page?.queueVersion ? "可翻页选择目标之前。" : "队列版本已变化，请重新标记。"}`,
      ),
    );
    parent.append(button("取消移动标记", { command: "queue.moveCancel" }, post));
  }
  if (page) {
    const activity = page.activity?.activity;
    row(parent, "当前任务", activity?.identity?.taskId ?? activity?.phase ?? "无活动任务");
    if (page.activity?.reason) parent.append(element("p", page.activity.reason));
    const pending = snapshot.queueActions.some((item) =>
      ["sending", "unknown"].includes(item.phase),
    );
    if (!page.items.length) parent.append(element("p", "当前队列没有输入。", "empty"));
    for (const [index, input] of page.items.entries()) {
      const card = element("article", null, "card");
      card.append(
        element("strong", `${modes[input.mode]} · ${states[input.delivery]}`),
        element("p", visible(input.preview)),
      );
      row(card, "输入 / 修订", `${input.inputId} / ${input.revision}`);
      row(card, "附件", `${input.imageCount} 张图片 · ${input.fileCount} 个文件引用`);
      if (input.mode === "steer")
        row(
          card,
          "指导采用",
          input.adoption === "adopted"
            ? "已纳入原任务上下文（原任务仍可运行）"
            : input.adoption === "unconsumed"
              ? "未采用，原稿可查看与复制"
              : input.adoption,
        );
      else row(card, "执行结果", input.taskOutcome);
      if (input.reason) card.append(element("p", input.reason));
      const selection = {
        inputId: input.inputId,
        revision: input.revision,
        queueVersion: page.queueVersion,
      };
      const actions = element("div", null, "actions");
      actions.append(button("完整原稿", { command: "queue.detail", ...selection }, post, !live));
      const mutable =
        !pending &&
        live &&
        ["queued", "paused", "waitingForStop"].includes(input.delivery) &&
        input.adoption !== "unconsumed";
      for (const [label, edit] of [
        ["复制为新消息", false],
        ["编辑原稿", true],
      ]) {
        actions.append(
          button(
            label,
            {
              command: "queue.compose",
              inputId: input.inputId,
              inputRevision: input.revision,
              queueVersion: page.queueVersion,
              submissionId: snapshot.draft.submissionId,
              revision: snapshot.draft.revision,
              edit,
            },
            post,
            !live || (edit && !mutable) || snapshot.draft.editing !== undefined,
          ),
        );
      }
      const manage = (label, action, disabled, beforeInputId = null) =>
        button(
          label,
          { command: "queue.manage", ...selection, action, beforeInputId },
          post,
          disabled,
        );
      actions.append(
        manage(
          input.delivery === "paused" ? "继续" : "暂停",
          input.delivery === "paused" ? "resume" : "pause",
          !mutable,
        ),
      );
      actions.append(manage("撤回", "withdraw", !mutable));
      if (input.mode === "interrupt-send")
        actions.append(manage("改为普通排队", "requeue", !mutable));
      actions.append(
        manage(
          "向上移",
          "move",
          !mutable || input.mode !== "queue" || index === 0,
          page.items[index - 1]?.inputId ?? null,
        ),
      );
      actions.append(manage("移至队尾", "move", !mutable || input.mode !== "queue"));
      if (input.mode === "queue") {
        actions.append(
          button("标记移动源", { command: "queue.moveMark", ...selection }, post, !mutable),
        );
        if (moving)
          actions.append(
            button(
              "移到此项之前",
              { command: "queue.moveBefore", ...selection },
              post,
              !mutable ||
                moving.inputId === input.inputId ||
                moving.queueVersion !== page.queueVersion,
            ),
          );
      }
      card.append(actions);
      parent.append(card);
    }
  }
  for (const action of snapshot.queueActions) {
    const status = element("div", null, "card");
    status.append(element("p", `${action.inputId} · ${phases[action.phase]}`));
    if (action.error) status.append(element("p", action.error, "error"));
    if (action.phase === "unknown")
      status.append(
        button(
          "查询原操作",
          { command: "queue.status", operationId: action.operationId },
          post,
          !live,
        ),
      );
    parent.append(status);
  }
  const selected = snapshot.queueDetail;
  if (selected.phase !== "idle") {
    const card = element("article", null, "card");
    heading(card, "完整原稿", "h3");
    card.append(button("关闭原稿", { command: "queue.detailClose" }, post));
    readStatus(card, selected);
    if (selected.value) {
      const { input, body } = selected.value;
      row(card, "原执行意图", body.operation?.kind ?? body.intent ?? "message");
      row(card, "原权限上限", input.permissionCeiling);
      row(card, "原修订", `${input.inputId} / ${input.revision}`);
      details(card, "全文", visible(body.text), true);
      for (const [index, image] of (body.images ?? []).entries()) {
        const preview = element("img");
        preview.src = `data:${image.mime};base64,${image.dataB64}`;
        preview.alt = `原稿图片 ${index + 1}`;
        card.append(preview);
      }
      for (const file of body.files ?? []) row(card, "文件引用", file.path);
    }
    parent.append(card);
  }
}
