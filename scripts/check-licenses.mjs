import { execFileSync } from "node:child_process";

const pnpm = process.env.npm_execpath;
if (!pnpm) throw new Error("Run this check with pnpm licenses:check");
const report = JSON.parse(
  execFileSync(process.execPath, [pnpm, "licenses", "list", "--json"], {
    encoding: "utf8",
    maxBuffer: 8 * 1024 * 1024,
    timeout: 60_000,
    windowsHide: true,
  }),
);
const allowed = new Set([
  "MIT",
  "Apache-2.0",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "ISC",
  "0BSD",
  "CC0-1.0",
  "BlueOak-1.0.0",
  "MPL-2.0",
  "Python-2.0",
  "(MIT OR CC0-1.0)",
]);
const unknown = Object.keys(report).filter((license) => !allowed.has(license));
if (unknown.length) throw new Error(`Dependency licenses require review: ${unknown.join(", ")}`);
const counts = Object.fromEntries(
  Object.entries(report).map(([license, packages]) => [license, packages.length]),
);
process.stdout.write(
  JSON.stringify({ packages: Object.values(report).flat().length, licenses: counts }, null, 2) +
    "\n",
);
