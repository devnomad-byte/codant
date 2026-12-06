// S4 finite text resource extension; all nodes remain in the reviewed S3 Map ports.
import assert from "node:assert/strict";
import * as path from "node:path";
import {
  finiteSkillFiles,
  workspaceRoot,
  dataRoot,
  worktreeRoot,
  projectRoot,
  userRoot,
} from "./skills-runtime-fs.mjs";
export { workspaceRoot, dataRoot, worktreeRoot, projectRoot, userRoot };
export function finiteLoadingFiles(deny, errorOf) {
  const base = finiteSkillFiles(deny, errorOf),
    links = new Map();
  let inode = 1000n;
  const resource = (root, relative, text) => {
    assert.ok([projectRoot, userRoot].some((area) => root.startsWith(area + path.sep)));
    assert.ok(
      typeof relative === "string" && !relative.includes("..") && !path.isAbsolute(relative),
    );
    const target = path.resolve(root, relative),
      bytes = Buffer.isBuffer(text) ? Buffer.from(text) : Buffer.from(text);
    assert.ok(
      target.startsWith(root + path.sep) && bytes.length <= 256 * 1024 && base.files.size < 32,
    );
    const pieces = path.relative(root, path.dirname(target)).split(path.sep).filter(Boolean);
    let parent = root;
    for (const piece of pieces) {
      parent = path.join(parent, piece);
      base.directory(parent);
    }
    const prior = base.files.get(target);
    base.files.set(target, { kind: "file", ino: inode++, time: (prior?.time ?? 1n) + 1n, bytes });
    return target;
  };
  const resolveLink = (target) => {
    target = path.resolve(String(target));
    for (let step = 0; step < 16; step++) {
      const match = [...links].find(
        ([from]) => target === from || target.startsWith(from + path.sep),
      );
      if (!match) return target;
      target = match[1] + target.slice(match[0].length);
    }
    throw errorOf("ELOOP");
  };
  const fs = {
    ...base.fs,
    realpath: (target) => base.fs.realpath(resolveLink(target)),
    stat: (target, options) => base.fs.stat(resolveLink(target), options),
    async lstat(target, options) {
      const key = path.resolve(String(target));
      if (!links.has(key)) return base.fs.lstat(key, options);
      return {
        dev: 1n,
        ino: 9999n,
        size: 0n,
        mtimeNs: 1n,
        ctimeNs: 1n,
        isFile: () => false,
        isDirectory: () => false,
        isSymbolicLink: () => true,
      };
    },
  };
  return {
    ...base,
    fs,
    resource,
    link(from, to) {
      assert.ok(
        links.size < 16 && [projectRoot, userRoot].some((root) => from.startsWith(root + path.sep)),
      );
      assert.ok([projectRoot, userRoot, dataRoot].some((root) => to.startsWith(root + path.sep)));
      links.set(path.resolve(from), path.resolve(to));
    },
  };
}
