import type { z } from "zod";
import {
  desktopTargetsParamsSchema,
  desktopTargetsResponseSchema,
  desktopGrantParamsSchema,
  desktopAccessStatusSchema,
  desktopStatusParamsSchema,
  desktopStatusResponseSchema,
  desktopRevokeParamsSchema,
} from "./desktop-protocol.js";

export interface DesktopConnection {
  call(method: string, params: Record<string, unknown>): Promise<unknown>;
  isCurrent(): boolean;
  supported(): boolean;
}
/** CLI/UI/SDK share the same strict consumer and original-connection late-result check. */
export function createDesktopClient(connection: DesktopConnection) {
  async function call<T>(
    method: string,
    params: Record<string, unknown>,
    parse: (value: unknown) => T,
  ): Promise<T> {
    if (!connection.isCurrent()) throw new Error("原宿主访问连接已变化。");
    if (!connection.supported()) throw new Error("当前 daemon 不支持宿主访问；请升级并重新连接。");
    const value = await connection.call(method, params);
    if (!connection.isCurrent()) throw new Error("原宿主连接已变化，迟到授权未采用。");
    return parse(value);
  }
  return {
    targets: async (params: z.input<typeof desktopTargetsParamsSchema>) =>
      call(
        "desktop/targets",
        desktopTargetsParamsSchema.parse(params),
        desktopTargetsResponseSchema.parse,
      ),
    grant: async (params: z.input<typeof desktopGrantParamsSchema>) =>
      call(
        "desktop/grant",
        desktopGrantParamsSchema.parse(params),
        desktopAccessStatusSchema.parse,
      ),
    status: async (params: z.input<typeof desktopStatusParamsSchema>) =>
      call(
        "desktop/status",
        desktopStatusParamsSchema.parse(params),
        desktopStatusResponseSchema.parse,
      ),
    revoke: async (params: z.input<typeof desktopRevokeParamsSchema>) =>
      call(
        "desktop/revoke",
        desktopRevokeParamsSchema.parse(params),
        desktopStatusResponseSchema.parse,
      ),
  };
}
export type DesktopClient = ReturnType<typeof createDesktopClient>;
