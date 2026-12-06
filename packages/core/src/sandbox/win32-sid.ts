/**
 * 确定性 capability SID 派生（DDD16 T4）：deepseek-harness
 * sandbox-windows-acl/workspace-sid.ts 同构复刻。
 * sha256(路径) 前 8 字节 → 两个 30-bit 子授权 → S-1-4-x-y。
 * 确定性 = 同 workspace 跨会话/重启/调用同 SID，workspace 根 ACE
 * 每机每 workspace 只物化一次（精确 ACE 跳过让后续供给 O(1)）。
 * temp 身份从随机私有路径派生，重启后刻意失效。
 * 入参必须是规范路径（调用方 realpathSync.native 后再传入）：
 * 规范化收敛大小写/别名拼写，同一目录的两种拼写派生同一 SID。
 */
import { createHash } from "node:crypto";

/** workspace 写身份 SID：S-1-4-x-y。 */
export function workspaceWriteSid(workspaceRoot: string): string {
  const digest = createHash("sha256").update(workspaceRoot, "utf8").digest();
  const first = (digest.readUInt32LE(0) % (2 ** 30 - 1)) + 1;
  const second = (digest.readUInt32LE(4) % (2 ** 30 - 1)) + 1;
  return `S-1-4-${first}-${second}`;
}

/**
 * 一个私有 temp 目录的写 SID。随机目录路径就是 capability 身份；
 * 固定的第三子授权把结果与一切双子授权 workspace SID 做域分离。
 */
export function tempWriteSid(tempDir: string): string {
  const digest = createHash("sha256").update("temp\0", "utf8").update(tempDir, "utf8").digest();
  const first = (digest.readUInt32LE(0) % (2 ** 30 - 1)) + 1;
  const second = (digest.readUInt32LE(4) % (2 ** 30 - 1)) + 1;
  return `S-1-4-${first}-${second}-1`;
}
