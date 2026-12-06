/** Shared vanilla DOM helpers; text is never interpreted as markup. */
export function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined && text !== null) node.textContent = String(text);
  if (className) node.className = className;
  return node;
}
export function visible(value) {
  return String(value).replace(
    /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\ufeff]/gu,
    (char) => "\\u" + char.charCodeAt(0).toString(16).padStart(4, "0"),
  );
}
export function identity(value) {
  return value == null ? "未提供" : visible(value);
}
export function json(value) {
  return JSON.stringify(
    value,
    (_key, item) =>
      item instanceof Uint8Array ? { bytes: item.length, note: "原始字节单独显示" } : item,
    2,
  );
}
export function button(label, command, post, disabled = false) {
  const node = element("button", label);
  node.type = "button";
  node.dataset.focus = JSON.stringify(command);
  node.disabled = disabled;
  node.addEventListener("click", () => {
    if (!node.disabled) post(command);
  });
  return node;
}
export function heading(parent, label, level = "h2") {
  parent.append(element(level, label));
}
export function row(parent, label, value) {
  const line = element("div", null, "fact");
  line.append(element("strong", label + "："), element("span", identity(value)));
  parent.append(line);
}
export function details(parent, label, text, open = false) {
  const disclosure = element("details");
  disclosure.open = open;
  disclosure.append(element("summary", label), element("pre", text));
  parent.append(disclosure);
  return disclosure;
}
export function table(parent, headers, rows) {
  const wrapper = element("div", null, "table-scroll");
  const node = element("table");
  const head = element("thead"),
    headRow = element("tr");
  for (const name of headers) headRow.append(element("th", name));
  head.append(headRow);
  const body = element("tbody");
  for (const values of rows) {
    const line = element("tr");
    for (const value of values) line.append(element("td", identity(value)));
    body.append(line);
  }
  node.append(head, body);
  wrapper.append(node);
  parent.append(wrapper);
}
export function readStatus(parent, state) {
  const labels = {
    idle: "尚未查询",
    loading: "正在读取",
    available: "已读取",
    retained: "新读取失败，保留上次快照",
    error: "读取失败",
    unsupported: "当前宿主未提供此能力",
  };
  const label = element("p", labels[state.phase] || "状态未知", "read-status");
  label.setAttribute("role", state.phase === "error" ? "alert" : "status");
  parent.append(label);
  if (state.error !== null) parent.append(element("p", state.error, "error"));
}
export function enabled(snapshot, feature) {
  return snapshot.connection.status === "connected" && snapshot.features.includes(feature);
}
export function draftArgs(snapshot) {
  return { submissionId: snapshot.draft.submissionId, revision: snapshot.draft.revision };
}
