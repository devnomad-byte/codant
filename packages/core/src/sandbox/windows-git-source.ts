/** Reviewed complete native/guest/license inventory, including actual shared Rust modules.
 * Digest: SHA-256(JSON.stringify(sorted [source-layout path, raw-file SHA-256] pairs)).
 */
export const WINDOWS_GIT_SOURCE_SHA256: string =
  "0ff86dfb1e2cd3becced075be2c98b7e533e429e6165191f99523f248c5ea1ec";
export const WINDOWS_GIT_WASM_SHA256 =
  "71f1fb28af21ec24e046d7833244d2fd9d67a876dc96d7fc6b132f6bca9d5439";
export const WINDOWS_GIT_WASM_BYTES = 3716273;
export const WINDOWS_GIT_ARCHIVES = Object.freeze([
  Object.freeze([
    "git-2.55.0.tar.xz",
    "457fdb04dc8728e007d4688695e6912e6f680727920f2a40bf11eacc17505357",
  ] as const),
  Object.freeze([
    "zlib-1.3.2.tar.gz",
    "bb329a0a2cd0274d05519d61c667c062e06990d72e125ee2dfa8de64f0119d16",
  ] as const),
  Object.freeze([
    "libiconv-1.19.tar.gz",
    "88dd96a8c0464eca144fc791ae60cd31cd8ee78321e67397e25fc095c4a19aa6",
  ] as const),
]);

export function requireWindowsGitSourcePin(): string {
  if (!/^[a-f0-9]{64}$/.test(WINDOWS_GIT_SOURCE_SHA256))
    throw new Error("Windows Git helper 来源尚未冻结；当前不可用，不能回退宿主 Git");
  return WINDOWS_GIT_SOURCE_SHA256;
}
