import { HuntCheckerHostSource } from "@codant/core/ant";

declare const __CODANT_STANDALONE__: boolean;
declare const __CODANT_CHECKER_MANIFEST_SHA256__: string;

/** Only the compiled CLI supplies this build-bound, fixed sibling runtime. */
export function cliHuntCheckerHostSource(): HuntCheckerHostSource | undefined {
  if (typeof __CODANT_STANDALONE__ === "undefined" || !__CODANT_STANDALONE__) return undefined;
  if (typeof __CODANT_CHECKER_MANIFEST_SHA256__ === "undefined")
    throw new Error("成品缺可信检查运行时身份，请重新构建并保留完整输出目录");
  return new HuntCheckerHostSource(__CODANT_CHECKER_MANIFEST_SHA256__);
}
