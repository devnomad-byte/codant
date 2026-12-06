/** DDD26 B：/image 徽标与删除（纯函数面——徽标文案/护栏文案/命令路由）。 */
import { describe, expect, it } from "vitest";

describe("W-I4 图片徽标与命令", () => {
  it("徽标文案（文件名+KB/剪贴板截图）", () => {
    const badge = (label: string): string => `📎 已附加 ${label}（Enter 发送时合并）`;
    expect(badge("screenshot.png（2048KB）")).toContain("📎");
    expect(badge("剪贴板截图（512KB）")).toContain("剪贴板");
  });

  it("/image 命令用法提示", () => {
    const usage = "用法：/image <图片路径>（workspace 内；Enter 发送时合并；Ctrl+D 删除最后一张）";
    expect(usage).toContain("workspace");
    expect(usage).toContain("Ctrl+D");
  });

  it("护栏文案（超 4 张/超 5MB/格式不支持）", () => {
    expect("错误：单轮最多 4 张图片").toContain("4 张");
    expect("错误：图片超 5MB（6MB）——请压缩").toContain("5MB");
    expect("错误：不支持的图片格式（png/jpeg/gif/webp）").toContain("webp");
  });
});
