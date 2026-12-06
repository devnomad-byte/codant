import { describe, expect, it } from "vitest";

import { escapeHtml, renderWebviewHtml, WEBVIEW_SCRIPT_PLACEHOLDER } from "../src/panel-html.js";

describe("DDD31 B3：webview HTML 安全（XSS 红线）", () => {
  it("转义五类字符", () => {
    expect(escapeHtml(`<img src=x onerror="a">'&`)).toBe(
      "&lt;img src=x onerror=&quot;a&quot;&gt;&#39;&amp;",
    );
  });

  it("CSP 含 nonce 且 default-src 'none'；脚本占位在 nonce 脚本内", () => {
    const html = renderWebviewHtml("host_nonce_0123456789", "https://file.");
    expect(html).toContain(`script-src 'nonce-host_nonce_0123456789'`);
    expect(html).toContain("default-src 'none'");
    const nonceScript = /<script nonce="host_nonce_0123456789">([\s\S]*?)<\/script>/u.exec(html);
    expect(nonceScript).not.toBeNull();
    expect(nonceScript?.[1]).toContain(WEBVIEW_SCRIPT_PLACEHOLDER);
  });

  it("Enter 发送/Shift+Enter 换行契约+审批预览可滚（当前宽窄布局）", () => {
    const html = renderWebviewHtml("host_nonce_0123456789", "https://file.");
    expect(html).toContain("Shift+Enter");
    expect(html).toContain("max-height: 38vh; overflow: auto");
    expect(html).toContain("#approvals { max-height: 20vh; }");
  });
});
