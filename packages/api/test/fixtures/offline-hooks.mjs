import { registerHooks } from "node:module";

const daemonUrl = new URL("../../dist/daemon.js", import.meta.url).href;
const guardUrl = new URL("./offline-daemon.mjs", import.meta.url).href;

// Guard the exported constructor before any default runtime can touch user data.
registerHooks({
  resolve(specifier, context, nextResolve) {
    const result = nextResolve(specifier, context);
    return result.url === daemonUrl ? { ...result, url: guardUrl } : result;
  },
});
