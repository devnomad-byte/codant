/** Actual Codant Webview shell: same original pure HTML API and bundled-script insertion point. */
export function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function renderWebviewHtml(
  nonce: string,
  cspSource: string,
  scriptUri?: string,
  viewId = "",
): string {
  if (!/^[A-Za-z0-9_-]{16,128}$/u.test(nonce))
    throw new Error("Invalid host-issued Webview script nonce");
  const source = escapeHtml(cspSource);
  const scriptNonce = escapeHtml(nonce);
  // Only the host may supply its exact extension artifact URI; the page never chooses this source.
  const script =
    scriptUri === undefined
      ? `<script nonce="${scriptNonce}">${WEBVIEW_SCRIPT_PLACEHOLDER}</script>`
      : `<script nonce="${scriptNonce}" src="${escapeHtml(scriptUri)}"></script>`;
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src ${source} 'unsafe-inline'; script-src 'nonce-${scriptNonce}'; font-src ${source};">
<title>Codant 码蚁</title>
<style>
  * { box-sizing: border-box; }
  [hidden] { display: none !important; }
  body { margin: 0; height: 100vh; height: 100dvh; overflow: hidden; display: flex; flex-direction: column;
    font: var(--vscode-font-size, 13px)/1.5 var(--vscode-font-family, sans-serif);
    color: var(--vscode-foreground); background: var(--vscode-editor-background); }
  h1, h2, h3, p { margin: 0 0 8px; } h1 { font-size: 16px; } h2 { font-size: 14px; } h3 { font-size: 13px; }
  #top { flex: 0 0 auto; padding: 10px 12px 8px; border-bottom: 1px solid var(--vscode-panel-border); }
  #top .connection { display: flex; gap: 8px; align-items: center; justify-content: space-between; flex-wrap: wrap; }
  #workspace, #session { overflow-wrap: anywhere; font-size: 12px; color: var(--vscode-descriptionForeground); }
  #status { font-weight: 600; } #notice { margin: 6px 0 0; white-space: pre-wrap; overflow-wrap: anywhere; }
  .actions, #session-actions { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; margin: 8px 0 0; }
  button, input, select, textarea { font: inherit; color: var(--vscode-input-foreground); }
  button { border: 1px solid var(--vscode-button-border, transparent); border-radius: 3px; padding: 5px 9px;
    background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); cursor: pointer; }
  button:hover:not(:disabled) { background: var(--vscode-button-secondaryHoverBackground); }
  button.primary { background: var(--vscode-button-background); color: var(--vscode-button-foreground); }
  button.primary:hover:not(:disabled) { background: var(--vscode-button-hoverBackground); }
  button:disabled { opacity: .55; cursor: default; }
  :focus-visible { outline: 2px solid var(--vscode-focusBorder, currentColor); outline-offset: 2px; }
  input, select, textarea { background: var(--vscode-input-background); border: 1px solid var(--vscode-input-border, transparent);
    border-radius: 3px; padding: 6px; min-width: 0; } label { font-size: 12px; }
  #tabs { display: flex; flex: 0 0 auto; gap: 3px; padding: 6px 10px; overflow-x: auto; border-bottom: 1px solid var(--vscode-panel-border); }
  #tabs button { flex: 0 0 auto; background: transparent; color: var(--vscode-foreground); border-bottom: 2px solid transparent; }
  #tabs button[aria-selected="true"] { border-bottom-color: var(--vscode-focusBorder); font-weight: 600; }
  #approvals { flex: 0 0 auto; max-height: 38vh; overflow: auto; padding: 10px 12px;
    border-bottom: 1px solid var(--vscode-inputValidation-warningBorder, var(--vscode-panel-border)); }
  #panes { flex: 1 1 auto; min-height: 0; overflow: auto; }
  .tabpanel { padding: 12px; min-height: 100%; }
  #section-chat { display: flex; flex-direction: column; height: 100%; }
  #messages { flex: 1 1 auto; min-height: 64px; overflow: auto; }
  #submissions { flex: 0 0 auto; max-height: 30vh; overflow: auto; padding-top: 8px; }
  #input-queue { flex: 1 1 auto; min-height: 100px; max-height: 38vh; overflow: auto; }
  #input-queue:empty { display: none; }
  #input-queue img { max-width: 100%; max-height: 240px; object-fit: contain; }
  #history-image img { display: block; max-width: 100%; max-height: 55vh; object-fit: contain; }
  .message, .card { padding: 9px 10px; margin: 0 0 10px; border: 1px solid var(--vscode-panel-border); border-radius: 4px; }
  .message[data-role="user"] { border-left: 3px solid var(--vscode-charts-blue); }
  .message header, .card strong { font-weight: 600; } .message small, small { color: var(--vscode-descriptionForeground); }
  pre { white-space: pre-wrap; overflow-wrap: anywhere; word-break: break-word; margin: 6px 0;
    font-family: var(--vscode-editor-font-family, monospace); font-size: var(--vscode-editor-font-size, 12px); }
  details { margin: 8px 0; } summary { cursor: pointer; overflow-wrap: anywhere; }
  details pre { padding: 8px; background: var(--vscode-textCodeBlock-background); }
  .fact { overflow-wrap: anywhere; margin: 4px 0; } .fact strong { display: inline; }
  .error, #local-error { color: var(--vscode-errorForeground); white-space: pre-wrap; overflow-wrap: anywhere; }
  .read-status, .empty { color: var(--vscode-descriptionForeground); }
  .table-scroll { overflow-x: auto; margin: 8px 0; } table { border-collapse: collapse; width: 100%; font-size: 12px; }
  th, td { text-align: left; vertical-align: top; padding: 6px; border-bottom: 1px solid var(--vscode-panel-border); overflow-wrap: anywhere; }
  th { font-weight: 600; } progress { width: 100%; accent-color: var(--vscode-focusBorder); }
  #composer { flex: 0 0 auto; padding: 8px 12px 10px; border-top: 1px solid var(--vscode-panel-border); }
  #attachments { max-height: 18vh; overflow: auto; } .attachment { display: flex; gap: 6px; align-items: center; margin-bottom: 6px; }
  .attachment span { min-width: 0; overflow-wrap: anywhere; flex: 1; } .attachment img { width: 48px; height: 48px; object-fit: contain; }
  #paste-parked-preview { width: 64px; height: 64px; object-fit: contain; }
  .local-draft-preview { max-width: 100%; max-height: 240px; object-fit: contain; }
  #suggestions { max-height: 24vh; overflow: auto; padding: 8px; margin: 0 0 8px; background: var(--vscode-textCodeBlock-background); }
  #suggestions > button { margin: 3px; max-width: 100%; overflow-wrap: anywhere; text-align: left; }
  #input { display: block; width: 100%; min-height: 64px; max-height: 28vh; resize: vertical; }
  #file-controls { display: flex; align-items: center; gap: 6px; margin-top: 6px; } #file-query { flex: 1; }
  #local-error:empty, #notice:empty { display: none; } #local-error { margin: 6px 0; }
  @media (max-width: 420px) { #top, .tabpanel, #composer { padding-left: 8px; padding-right: 8px; }
    #approvals { max-height: 20vh; }
    .actions button { flex-grow: 1; } #file-controls { flex-wrap: wrap; } #file-query { min-width: 50%; }
    .attachment { align-items: flex-start; } }
  @media (prefers-reduced-motion: reduce) { * { scroll-behavior: auto; } }
  .vscode-high-contrast .card, .vscode-high-contrast .message, .vscode-high-contrast button,
  .vscode-high-contrast-light .card, .vscode-high-contrast-light .message, .vscode-high-contrast-light button {
    border-color: var(--vscode-contrastBorder, currentColor); }
</style>
</head>
<body data-view-id="${escapeHtml(viewId)}">
<header id="top">
  <div class="connection"><h1>Codant 码蚁</h1><span id="status" role="status">等待宿主连接状态</span></div>
  <div id="workspace">当前工作区尚未提供</div><div id="session">当前会话尚未提供</div>
  <p id="notice" role="status"></p>
  <div id="session-actions">
    <button id="select-bridge" type="button">选择桥记录</button><button id="connect-bridge" type="button">连接 / 重连</button>
    <button id="new-session" type="button" disabled>新会话</button>
    <label for="mode">当前会话模式</label><select id="mode" disabled>
      <option value="">尚未提供</option><option value="plan">plan</option><option value="confirm">confirm</option>
      <option value="auto">auto</option><option value="full">full</option>
    </select>
  </div>
</header>
<nav id="tabs" role="tablist" aria-label="Codant 功能">
  <button type="button" id="tab-chat" role="tab" aria-selected="true" aria-controls="section-chat">对话</button>
  <button type="button" id="tab-history" role="tab" aria-selected="false" aria-controls="section-history" tabindex="-1">历史</button>
  <button type="button" id="tab-plan" role="tab" aria-selected="false" aria-controls="section-plan" tabindex="-1">计划</button>
  <button type="button" id="tab-context" role="tab" aria-selected="false" aria-controls="section-context" tabindex="-1">上下文</button>
  <button type="button" id="tab-usage" role="tab" aria-selected="false" aria-controls="section-usage" tabindex="-1">用量</button>
  <button type="button" id="tab-diff" role="tab" aria-selected="false" aria-controls="section-diff" tabindex="-1">差异</button>
  <button type="button" id="tab-swarm" role="tab" aria-selected="false" aria-controls="section-swarm" tabindex="-1">蚁群</button>
</nav>
<section id="approvals" aria-label="原审批队列" hidden></section>
<main id="panes">
  <section id="section-chat" class="tabpanel" role="tabpanel" aria-labelledby="tab-chat" tabindex="0">
    <div id="messages" role="log" aria-label="当前会话消息" aria-live="polite" aria-relevant="additions"></div><div id="submissions"></div><section id="input-queue" aria-label="共享输入队列"></section>
  </section>
  <section id="section-history" class="tabpanel" role="tabpanel" aria-labelledby="tab-history" tabindex="0" hidden><div id="history-image" class="card" role="region" aria-label="历史原图预览" tabindex="-1" hidden></div><div id="history"></div></section>
  <section id="section-plan" class="tabpanel" role="tabpanel" aria-labelledby="tab-plan" tabindex="0" hidden><div id="plan"></div></section>
  <section id="section-context" class="tabpanel" role="tabpanel" aria-labelledby="tab-context" tabindex="0" hidden><div id="context"></div></section>
  <section id="section-usage" class="tabpanel" role="tabpanel" aria-labelledby="tab-usage" tabindex="0" hidden><div id="usage"></div></section>
  <section id="section-diff" class="tabpanel" role="tabpanel" aria-labelledby="tab-diff" tabindex="0" hidden><div id="diff"></div></section>
  <section id="section-swarm" class="tabpanel" role="tabpanel" aria-labelledby="tab-swarm" tabindex="0" hidden><div id="swarm"></div></section>
</main>
<section id="composer" aria-label="原始输入稿">
  <div id="attachments" aria-label="按原顺序发送的附件"></div><div id="suggestions" aria-label="工作区文件建议" hidden></div>
  <label for="input">消息 / 初始化补充说明</label>
  <textarea id="input" placeholder="Enter 发送 · Shift+Enter 换行；输入法确认不会发送" spellcheck="false" disabled></textarea>
  <p id="local-error" role="alert"></p>
  <div id="paste-resolution" class="actions" hidden><span>图片添加结果未确认。可先暂存原图并检查上方附件；暂存只在当前页面内，页面重载或回收可能丢失。</span><button type="button" id="paste-stop-waiting">暂存图片并继续</button></div>
  <div id="paste-parked" class="actions" hidden><img id="paste-parked-preview" alt="暂存图片预览"><span id="paste-parked-label" role="status"></span><button type="button" id="paste-restore">核对后重新添加</button><button type="button" id="paste-discard">丢弃这张暂存副本</button><button type="button" id="paste-preview-retry" hidden>重试预览</button><button type="button" id="paste-discard-unpreviewed" hidden>丢弃无法预览的副本</button></div>
  <div id="queue-edit-controls" class="actions" hidden><span id="queue-edit-label" role="status"></span><button type="button" id="queue-edit-refresh">更新队列版本</button><button type="button" id="queue-edit-status">查询原保存操作</button><button type="button" id="queue-edit-release">核对原上传与结果</button><button type="button" id="queue-edit-cancel">取消编辑，保留为新消息</button></div>
  <div class="actions">
    <button id="send" type="button" class="primary" disabled>发送</button><button id="send-steer" type="button" disabled hidden>指导当前任务</button><button id="send-interrupt" type="button" disabled hidden>打断后发送</button><button id="init" type="button" disabled>初始化工作区</button>
    <button id="choose-image" type="button" disabled>添加图片</button><button id="choose-file" type="button" disabled>选择文件</button>
  </div>
  <p id="send-target" role="status" hidden></p>
  <div id="file-controls"><label for="file-query">文件建议</label><input id="file-query" type="text" placeholder="工作区相对路径">
    <button id="find-file" type="button" disabled>查找附件</button></div>
</section>
${script}
</body>
</html>`;
}

/** Original host replaces only this fixed marker with its accepted browser bundle. */
export const WEBVIEW_SCRIPT_PLACEHOLDER = "/*__WEBVIEW_SCRIPT__*/";
