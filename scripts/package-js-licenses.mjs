/** Collect original license files from the installed CLI production dependency graph. */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, readdir, realpath, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { readPackagingFile } from "./package-native-dependencies.mjs";

const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const inside = (root, path) => {
  const part = relative(root, path);
  return part === "" || (part !== ".." && !part.startsWith(".." + sep) && !isAbsolute(part));
};
const licenseName =
  /^(?:(?:licen[cs]e|copying|notice|copyright)|third[-_]?party[-_]?(?:notice(?:text)?|licen[cs]e))(?:[._-][a-z0-9._-]+)?$/iu;

async function readPackageSource(directory, name) {
  const path = join(directory, name);
  const resolved = await realpath(path);
  if (!inside(directory, resolved)) throw new Error("Package source resolves outside its package");
  const bytes = await readPackagingFile(path, 1024 * 1024);
  if ((await realpath(path)) !== resolved) throw new Error("Package source changed while reading");
  return bytes;
}
// Fixed upstream texts supplement missing package or embedded-code materials.
const upstreamReferences = new Map([
  [
    "yoga-layout@3.2.1",
    {
      file: "yoga-layout-3.2.1.txt",
      sha256: "52412d7bc7ce4157ea628bbaacb8829e0a9cb3c58f57f99176126bc8cf2bfc85",
      source: "https://github.com/react/yoga/blob/042f5013152eb81c1552dec945b88f7b95ca350f/LICENSE",
    },
  ],
  [
    "keyv@4.5.4",
    {
      file: "keyv-4.5.4.txt",
      sha256: "1f7dca26d2d328c3dbb9b6fe3b15ec3cda08ffe2288e47b73d617454b256f959",
      source:
        "https://github.com/jaredwray/keyv/blob/e4d608eccdfc094b80f6e9545c5307ee0810af72/LICENSE",
    },
  ],
  [
    "natural-compare@1.4.0",
    {
      file: "natural-compare-1.4.0.txt",
      sha256: "353fe762ba595bf1ffe786acf0f5984bb164205901d74f258af195fc8228c67d",
      source:
        "https://github.com/lauriro/lauriro.github.io/blob/1be8fd650c7a68435cd07aad4e8597c5caf7055b/mit-license.txt",
      label: "Author's linked MIT text; the package README supplies its copyright notice",
    },
  ],
  [
    "@humanfs/types@0.15.0",
    {
      file: "humanfs-types-0.15.0.txt",
      sha256: "c71d239df91726fc519c6eb72d318ec65820627232b2f796219e87dcf35d0ab4",
      source:
        "https://github.com/humanwhocodes/humanfs/blob/85069f193cbacc371c3beb649ce746f8c5a493be/packages/core/LICENSE",
      label:
        "Apache-2.0 declared by @humanfs/types@0.15.0; text from a sibling package at the same source revision",
      supplement: true,
    },
  ],
]);
const llvmLibcxxReferences = [
  {
    file: "llvm-libcxx-20120402.txt",
    sha256: "9297a42b68c913a66b60c47e5075a67e4b0eda506ea3101e66f4a5f5b03352da",
    source:
      "https://github.com/llvm/llvm-project/blob/e386b7b360d6508f974db64d43d13129e36e2b22/libcxx/LICENSE.TXT",
    label:
      "LLVM libc++ license in effect when the code entered escodegen; exact upstream version is unconfirmed",
    supplement: true,
  },
  {
    file: "llvm-libcxx-2012-credits.txt",
    sha256: "4410b30ea76cb77c762b0c902f64591bbcd671daa1312c08e492acdfd6bc1be6",
    source:
      "https://github.com/llvm/llvm-project/blob/99f15d6eb77f1719cd38d2199b5b6a3b24f649d0/libcxx/CREDITS.TXT",
    label: "LLVM libc++ contributors listed when the code entered escodegen",
    supplement: true,
  },
];
const esqueryReferences = [
  ...llvmLibcxxReferences,
  {
    file: "babel-helpers-7.28.4.txt",
    sha256: "4be9d87b56a306293223b490c0d0b245e9e94f39884147bf051a6c7b825aeb30",
    source: "https://registry.npmjs.org/@babel/helpers/-/helpers-7.28.4.tgz",
    label: "Embedded Babel helpers (7.28.4 reference, exact generator version unconfirmed)",
    supplement: true,
  },
  {
    file: "pegjs-0.10.0.txt",
    sha256: "e56890ff38a31e1adc0617f57c23056289dd27a9ff6263eaf6137dacd1253d9d",
    source: "https://github.com/pegjs/pegjs/blob/671166bbe82150042b71d5756405c0ee067df961/LICENSE",
    label: "Embedded PEG.js 0.10.0 parser template",
    supplement: true,
  },
  {
    file: "rollup-plugin-commonjs-11.1.0.txt",
    sha256: "7b8136f76c483d03597500bfa991aae9be68d4629e1121cbf9b93aa727efe305",
    source: "https://registry.npmjs.org/@rollup/plugin-commonjs/-/plugin-commonjs-11.1.0.tgz",
    label: "Embedded Rollup CommonJS helpers (11.1.0 reference, exact plugin version unconfirmed)",
    supplement: true,
  },
];

const estraverseSourceSha256 = "818578222a4686be24197cac7e9ea00a6b32a0312c86a2bb946ec4b7faeee93c";
const embeddedLicensePackages = ["estraverse", "esquery"];
const estraverseFiles = {
  "package.json": "133a5be160a0123ad20ab8f2bdaa9da2fd94ebf3403996bf4cb69606e6a84a65",
  "LICENSE.BSD": "0e74697a68cebdcd61502c30fe80ab7f9e341d995dcd452023654d57133534b1",
  "estraverse.js": estraverseSourceSha256,
};
// The full builds inline estraverse. Pin the executable JavaScript as well as its source maps.
const esqueryDist = {
  "esquery.esm.js": "010440fcf01440cf79491558566da89bb9fbdc225d877ce7b1289c5f230f71ef",
  "esquery.esm.min.js": "6a586c4b53ccf8c593a305b7bebd9c7c197275546f2ffa05fdc44e16ecaa3424",
  "esquery.esm.min.js.map": "d9d1225655801ffae3f7843464e0a37309aa33a2db713a9fa959eefd056a1766",
  "esquery.js": "cab760a32c4a2560f839d82ac1833483a34ec70e996156c56e484c92a0c65636",
  "esquery.lite.js": "5523c06aa02139bff3be84699dc0b00c93308804a4f400c9b0887d42e56de324",
  "esquery.lite.min.js": "07c9d3994faa452cbd3aef83cacb5f6aa64bb8c869b8f944d00f5a1cc2925d06",
  "esquery.lite.min.js.map": "41579ba7b3cbeaef18ba86d5613bcafd06e02df10ae6a3d0e1a49b21c0173020",
  "esquery.min.js": "a878d2bd2377c0c6bdea21d645b9ae8baeaa0d7caa904e376dc610defdaf9b80",
  "esquery.min.js.map": "8342c4a18cb85f1dc6d3860e456dee1b7d263c1c4d81bd22a3473a282418228a",
};
const esqueryFiles = {
  "package.json": "e69c382432559247e50fd8886b0476d4066fd90a47d80e6e722db4d164dcf61c",
  "license.txt": "ac68116ae73740de4190892f334992e449a124600924ec761e64319d3aac9e6e",
  "parser.js": "04c484180f6c46468a6b92ee2ed629f6d71206fb8ff9e706fd63d9b091b5d429",
  ...Object.fromEntries(
    Object.entries(esqueryDist).map(([name, digest]) => [`dist/${name}`, digest]),
  ),
};

function collectSourceAttribution(files, source, bytes, includeLlvm = false) {
  const original = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  const sourceSha256 = hash(bytes);
  const header = original.match(/^\s*\/\*[\s\S]*?\*\//u)?.[0];
  if (!header || !/copyright/iu.test(header) || !/redistribution/iu.test(header))
    throw new Error("Expected copyright header is missing: " + source);
  files.push({
    name: `${source} license header (source SHA-256 ${sourceSha256})`,
    sha256: hash(Buffer.from(header)),
    text: header,
  });
  if (includeLlvm) {
    const origin = original.match(
      /^[ \t]*\/\/ based on LLVM libc\+\+ upper_bound \/ lower_bound\r?\n[ \t]*\/\/ MIT License[^\r\n]*/mu,
    )?.[0];
    if (!origin) throw new Error("Expected estraverse LLVM origin note is missing: " + source);
    files.push({
      name: `${source} LLVM origin note (source SHA-256 ${sourceSha256})`,
      sha256: hash(Buffer.from(origin)),
      text: origin,
    });
  }
}

function productionDependencyTrees(report) {
  const dependencyKinds = ["dependencies", "optionalDependencies"];
  let visits = 0;
  const tree = (entry) => {
    if (++visits > 100_000) throw new Error("JavaScript dependency graph is too large");
    return [
      entry.from ?? entry.name,
      entry.version,
      ...dependencyKinds.map((kind) =>
        Object.entries(entry[kind] ?? {})
          .sort(([left], [right]) => left.localeCompare(right, "en"))
          .map(([alias, dependency]) => [alias, tree(dependency)]),
      ),
    ];
  };
  if (!Array.isArray(report)) throw new Error("CLI production dependency graph is incomplete");
  const workspaces = new Map(report.map((entry) => [entry.name, JSON.stringify(tree(entry))]));
  if (
    workspaces.size !== report.length ||
    !["codant", "@codant/api", "@codant/core"].every((name) => workspaces.has(name))
  )
    throw new Error("CLI production dependency graph is incomplete");
  return workspaces;
}

/** Called after checker staging has verified the pinned pnpm executable and lockfile. */
export async function stageJavascriptLicenses(root, output, node, pnpm) {
  const dependenciesRoot = await realpath(join(root, "node_modules"));
  if (!inside(root, dependenciesRoot))
    throw new Error("Dependencies resolve outside the repository");
  const workspaceRoots = await Promise.all(
    ["cli", "api", "core"].map((name) => realpath(join(root, "packages", name))),
  );
  const dependencyRoots = [dependenciesRoot];
  for (const workspace of workspaceRoots) {
    try {
      const path = await realpath(join(workspace, "node_modules"));
      if (!inside(root, path))
        throw new Error("Workspace dependencies resolve outside the repository");
      dependencyRoots.push(path);
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
  }
  const lockPath = join(root, "pnpm-lock.yaml");
  const lockDigest = hash(await readPackagingFile(lockPath, 16 * 1024 * 1024));
  const temp = join(output, "checker-build-tmp");
  const env = Object.fromEntries(
    Object.entries({ ...process.env, TEMP: temp, TMP: temp, TMPDIR: temp }).filter(
      ([name]) =>
        !["NODE_OPTIONS", "NODE_PATH", "BUN_OPTIONS", "BUN_BE_BUN"].includes(name.toUpperCase()),
    ),
  );
  const listProductionDependencies = (...options) =>
    JSON.parse(
      execFileSync(
        node,
        [
          pnpm,
          "--filter",
          "codant...",
          "list",
          "--prod",
          "--depth",
          "Infinity",
          "--json",
          ...options,
        ],
        {
          cwd: root,
          env,
          encoding: "utf8",
          maxBuffer: 32 * 1024 * 1024,
          timeout: 60_000,
          windowsHide: true,
        },
      ),
    );
  const report = listProductionDependencies();
  const installed = productionDependencyTrees(report);
  const locked = productionDependencyTrees(listProductionDependencies("--lockfile-only"));
  if (hash(await readPackagingFile(lockPath, 16 * 1024 * 1024)) !== lockDigest)
    throw new Error("Lockfile changed while collecting JavaScript licenses");
  for (const name of new Set([...installed.keys(), ...locked.keys()])) {
    if (installed.get(name) !== locked.get(name))
      throw new Error(
        `Installed production dependencies for ${name} differ from pnpm-lock.yaml. ` +
          "Use a build tree installed with pnpm --frozen-lockfile.",
      );
  }

  const pending = [];
  const enqueue = (dependencies) => {
    if (dependencies && typeof dependencies === "object")
      for (const entry of Object.values(dependencies)) pending.push(entry);
  };
  for (const entry of report) {
    enqueue(entry.dependencies);
    enqueue(entry.optionalDependencies);
  }
  const seen = new Set();
  const unavailable = new Set();
  const packages = [];
  let visits = 0;
  while (pending.length) {
    if (++visits > 100_000) throw new Error("JavaScript dependency graph is too large");
    const entry = pending.pop();
    if (!entry || typeof entry !== "object" || typeof entry.path !== "string")
      throw new Error("JavaScript dependency graph contains an unresolved package");
    // pnpm may repeat a package with different expanded children at another graph position.
    enqueue(entry.dependencies);
    enqueue(entry.optionalDependencies);
    let directory;
    try {
      directory = await realpath(entry.path);
    } catch (error) {
      if (error?.code !== "ENOENT" || !isAbsolute(entry.path) || !inside(root, entry.path))
        throw error;
      // pnpm lists packages for other platforms even when their files were not installed.
      unavailable.add(`${entry.from ?? "unknown"}@${entry.version ?? "unknown"}`);
      continue;
    }
    if (seen.has(directory)) continue;
    seen.add(directory);
    // Workspace packages are project code, not third-party licenses.
    if (workspaceRoots.includes(directory)) continue;
    if (!dependencyRoots.some((path) => inside(path, directory)))
      throw new Error("Dependency resolves outside the repository");
    const metadataBytes = await readPackagingFile(join(directory, "package.json"), 1024 * 1024);
    const metadata = JSON.parse(metadataBytes.toString("utf8"));
    if (
      typeof metadata.name !== "string" ||
      typeof metadata.version !== "string" ||
      metadata.version !== entry.version
    )
      throw new Error("Installed dependency does not match the selected version");
    if (
      metadata.name !== entry.from &&
      (embeddedLicensePackages.includes(entry.from) ||
        embeddedLicensePackages.includes(metadata.name))
    )
      throw new Error("Installed dependency does not match the selected package: " + entry.from);
    const packageId = `${metadata.name}@${metadata.version}`;
    const isEstraverse = packageId === "estraverse@5.3.0";
    const isEsquery = packageId === "esquery@1.7.0";
    const pins = isEstraverse ? estraverseFiles : isEsquery ? esqueryFiles : undefined;
    const reviewedBytes = new Map();
    if (isEsquery) {
      const dist = join(directory, "dist");
      if ((await realpath(dist)) !== dist)
        throw new Error("esquery dist must be a direct directory");
      const names = await readdir(dist);
      if (
        names.length !== Object.keys(esqueryDist).length ||
        names.some((name) => !Object.hasOwn(esqueryDist, name))
      )
        throw new Error("esquery dist differs from the reviewed package inventory");
    }
    if (pins) {
      for (const [name, digest] of Object.entries(pins)) {
        const bytes =
          name === "package.json" ? metadataBytes : await readPackageSource(directory, name);
        if (hash(bytes) !== digest)
          throw new Error(
            `Pinned license source differs from the reviewed package: ${packageId}/${name}`,
          );
        reviewedBytes.set(name, bytes);
      }
    }
    const files = [];
    for (const name of (await readdir(directory)).filter((name) => licenseName.test(name)).sort()) {
      const path = join(directory, name);
      const info = await lstat(path);
      if (!info.isFile() || info.isSymbolicLink())
        throw new Error("License entry is not a direct file");
      const bytes = reviewedBytes.get(name) ?? (await readPackagingFile(path, 1024 * 1024));
      files.push({
        name,
        sha256: hash(bytes),
        text: new TextDecoder("utf-8", { fatal: true }).decode(bytes),
      });
    }
    if (
      pins &&
      !files.some((entry) => entry.name === (isEstraverse ? "LICENSE.BSD" : "license.txt"))
    )
      throw new Error("Expected reviewed package license is missing: " + packageId);

    const references = isEsquery
      ? esqueryReferences
      : isEstraverse
        ? llvmLibcxxReferences
        : [upstreamReferences.get(packageId)];
    for (const reference of references) {
      if (!reference || (files.length > 0 && !reference.supplement)) continue;
      const referenceDirectory = await realpath(join(root, "third-party-licenses", "javascript"));
      if (!inside(root, referenceDirectory))
        throw new Error("License references resolve outside the repository");
      const bytes = await readPackagingFile(join(referenceDirectory, reference.file), 1024 * 1024);
      if (hash(bytes) !== reference.sha256)
        throw new Error("Upstream license reference changed: " + packageId);
      files.push({
        name: `${reference.label ?? "Upstream LICENSE"}: ${reference.source}`,
        sha256: reference.sha256,
        text: new TextDecoder("utf-8", { fatal: true }).decode(bytes),
      });
    }
    if (packageId === "imurmurhash@0.1.4" && files.length === 0) {
      const bytes = await readPackagingFile(join(directory, "README.md"), 1024 * 1024);
      const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      if (!/copyright/iu.test(text) || !/permission is hereby granted/iu.test(text))
        throw new Error("Expected package license is missing from imurmurhash README");
      files.push({ name: "README.md (contains license)", sha256: hash(bytes), text });
    }
    if (packageId === "natural-compare@1.4.0") {
      const bytes = await readPackagingFile(join(directory, "README.md"), 1024 * 1024);
      const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      if (!/copyright.*2012-2015.*lauri/iu.test(text))
        throw new Error("Expected natural-compare copyright is missing from its README");
      files.push({ name: "README.md (package copyright notice)", sha256: hash(bytes), text });
    }
    if (packageId === "@humanfs/types@0.15.0") {
      const bytes = await readPackageSource(directory, "src/hfs-types.ts");
      const metadataBytes = await readPackageSource(directory, "package.json");
      if (
        metadata.license !== "Apache-2.0" ||
        hash(metadataBytes) !==
          "1b849aa49814883fc0e70ca461c9faccb675ed1c801e784f1858e75e3b36eec5" ||
        hash(bytes) !== "a3befb11eea960f9285e5122e7df6c428c7b5bf0f0e73713bbbe085c17c2916e"
      )
        throw new Error("Pinned humanfs metadata or source differs from the reviewed package");
      const original = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      const text = original.match(/^\s*\/\*[\s\S]*?\*\//u)?.[0];
      if (!text || !/@author\s+Nicholas C\. Zakas/iu.test(text))
        throw new Error("Expected humanfs author attribution is missing from source");
      files.push({
        name: `hfs-types.ts author attribution (source SHA-256 ${hash(bytes)})`,
        sha256: hash(Buffer.from(text)),
        text,
      });
    }
    if (packageId === "esrecurse@4.3.0" && files.length === 0) {
      const bytes = await readPackagingFile(join(directory, "esrecurse.js"), 1024 * 1024);
      const original = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      const text = original.match(/^\s*\/\*[\s\S]*?\*\//u)?.[0];
      if (!text || !/copyright/iu.test(text) || !/redistribution/iu.test(text))
        throw new Error("Expected package license is missing from esrecurse source");
      files.push({
        name: `esrecurse.js license header (source SHA-256 ${hash(bytes)})`,
        sha256: hash(Buffer.from(text)),
        text,
      });
    }
    if (packageId === "stackback@0.0.2" && files.length === 0) {
      const bytes = await readPackagingFile(join(directory, "formatstack.js"), 1024 * 1024);
      const original = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      const text = original.match(/^(?:\/\/[^\r\n]*(?:\r?\n|$))+/u)?.[0];
      if (!text || !/copyright.*v8/iu.test(text) || !/redistribution/iu.test(text))
        throw new Error("Expected stackback V8 attribution is missing from source");
      files.push({
        name: `formatstack.js V8 license (source SHA-256 ${hash(bytes)})`,
        sha256: hash(Buffer.from(text)),
        text,
      });
    }
    if (packageId === "esutils@2.0.3") {
      for (const source of ["lib/ast.js", "lib/code.js", "lib/keyword.js", "lib/utils.js"]) {
        collectSourceAttribution(files, source, await readPackageSource(directory, source));
      }
    }
    if (isEstraverse)
      collectSourceAttribution(files, "estraverse.js", reviewedBytes.get("estraverse.js"), true);
    if (isEsquery) {
      const sourceMap = JSON.parse(reviewedBytes.get("dist/esquery.min.js.map").toString("utf8"));
      const index = sourceMap.sources.indexOf("../node_modules/estraverse/estraverse.js");
      const source = sourceMap.sourcesContent[index];
      if (typeof source !== "string" || hash(Buffer.from(source)) !== estraverseSourceSha256)
        throw new Error("Embedded estraverse differs from the reviewed source: " + packageId);
      collectSourceAttribution(files, "Embedded estraverse@5.3.0", Buffer.from(source), true);
    }
    const needsLicenseReview =
      packageId === "stackback@0.0.2" || (!pins && embeddedLicensePackages.includes(metadata.name));
    packages.push({
      name: metadata.name,
      version: metadata.version,
      license: metadata.license ?? "unknown",
      optionalDependencies: metadata.optionalDependencies ?? {},
      needsLicenseReview,
      files,
    });
  }
  for (const entry of packages) {
    if (entry.files.length) continue;
    const parentName =
      entry.name.startsWith("@koromix/koffi-") && entry.version === "3.3.1"
        ? "koffi"
        : entry.name.startsWith("@rolldown/binding-") && entry.version === "1.2.9"
          ? "rolldown"
          : undefined;
    const parent = packages.find(
      (item) =>
        entry.license === "MIT" &&
        item.license === "MIT" &&
        item.name === parentName &&
        item.version === entry.version &&
        item.optionalDependencies[entry.name] === entry.version,
    );
    if (parent) {
      for (const file of parent.files) {
        entry.files.push({ ...file, name: `${file.name} (from ${parent.name}@${parent.version})` });
      }
    }
  }
  packages.sort((a, b) => `${a.name}@${a.version}`.localeCompare(`${b.name}@${b.version}`, "en"));
  const missing = packages.filter((entry) => entry.files.length === 0 || entry.needsLicenseReview);
  const lines = [
    "Codant JavaScript production dependency license materials",
    "This is a conservative installed dependency graph, not a complete release license audit.",
    "Bun, its embedded libraries, native helpers and source/relink requirements need separate review.",
    `pnpm-lock.yaml SHA-256: ${lockDigest}`,
    `Packages: ${packages.length}; packages with missing materials or unresolved review: ${missing.length}`,
    `Listed packages not installed on this build host: ${[...unavailable].sort().join(", ") || "none"}`,
    "",
  ];
  for (const entry of packages) {
    lines.push(
      `===== ${entry.name}@${entry.version} | declared: ${JSON.stringify(entry.license)} =====`,
    );
    if (!entry.files.length)
      lines.push("No license/notice material collected; review the original package sources.");
    if (entry.needsLicenseReview)
      lines.push("Some package or embedded-code license material still needs review.");
    for (const file of entry.files)
      lines.push(`----- ${file.name} | SHA-256 ${file.sha256} -----`, file.text);
    lines.push("");
  }
  await writeFile(join(output, "THIRD_PARTY_JS_NOTICES.txt"), lines.join("\n"), {
    flag: "wx",
    mode: 0o600,
  });
  return {
    packages: packages.length,
    missing: missing.map(({ name, version }) => `${name}@${version}`),
    notInstalled: [...unavailable].sort(),
  };
}
