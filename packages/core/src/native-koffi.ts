/** Resolve the shipped FFI package without searching a project or global installation. */
import { createRequire } from "node:module";
import type * as KoffiModule from "koffi";

declare const __CODANT_STANDALONE__: boolean;

export function loadKoffi(): typeof KoffiModule {
  const bundled = typeof __CODANT_STANDALONE__ !== "undefined" && __CODANT_STANDALONE__ === true;
  if (bundled) {
    // Koffi's original JS loader resolves its matching @koromix package alongside it.
    // Both are explicit release sidecars, never an optional machine-wide dependency.
    return createRequire(process.execPath)(
      "./native/node_modules/koffi/index.cjs",
    ) as typeof KoffiModule;
  }
  return createRequire(import.meta.url)("koffi") as typeof KoffiModule;
}
