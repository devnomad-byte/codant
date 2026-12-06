/** Exclusive output owner; existing files are never replaced and failed output is retained. */
import { createHash } from "node:crypto";
import { lstat, mkdir, open, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { assertDeliveryPath } from "./delivery-vsix.mjs";

export class DeliveryOutputError extends Error {
  constructor(message, cause, outputOwner) {
    super(message, { cause });
    this.name = "DeliveryOutputError";
    this.outputOwner = outputOwner;
  }
}
const directoryIdentity = (stat) => ({ dev: stat.dev, ino: stat.ino });
/** All captured files and optional VSIX are validated before the first mkdir. */
export async function writeNewDelivery(output, files) {
  if (typeof output !== "string" || !isAbsolute(output) || files.length > 512 || !files.length)
    throw new Error("Specify a new absolute --output directory and bounded delivery contents");
  const resolved = resolve(output),
    leaf = basename(resolved),
    requestedParent = dirname(resolved);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/u.test(leaf) || leaf === "." || leaf === "..")
    throw new Error("Output directory must have a bounded ordinary final component");
  const names = new Set();
  let totalBytes = 0;
  for (const file of files) {
    assertDeliveryPath(file.path);
    if (!Buffer.isBuffer(file.bytes) || names.has(file.path.toLowerCase()))
      throw new Error("Delivery outputs must be unique captured buffers");
    if (
      typeof file.sha256 !== "string" ||
      !/^[a-f0-9]{64}$/u.test(file.sha256) ||
      createHash("sha256").update(file.bytes).digest("hex") !== file.sha256
    )
      throw new Error("Captured delivery bytes do not match their declared digest");
    names.add(file.path.toLowerCase());
    totalBytes += file.bytes.length;
    if (totalBytes > 128 * 1024 * 1024)
      throw new Error("Complete output exceeds fixed byte budget");
  }
  const parentStat = await lstat(requestedParent, { bigint: true });
  if (!parentStat.isDirectory() || parentStat.isSymbolicLink())
    throw new Error("Output parent must be an existing ordinary directory");
  const parent = await realpath(requestedParent);
  if (parent !== requestedParent) throw new Error("Output parent aliases are not accepted");
  const root = join(parent, leaf);
  const owner = { path: root, phase: "not_created", createdFiles: [], current: null };
  const directories = new Map([[parent, directoryIdentity(parentStat)]]);
  const checkDirectory = async (path) => {
    const captured = directories.get(path),
      actual = await lstat(path, { bigint: true });
    if (
      !captured ||
      !actual.isDirectory() ||
      actual.isSymbolicLink() ||
      actual.dev !== captured.dev ||
      actual.ino !== captured.ino ||
      (await realpath(path)) !== path
    )
      throw new Error("Original delivery directory changed; no further writes accepted");
  };
  try {
    await checkDirectory(parent);
    await mkdir(root, { mode: 0o700 });
    owner.phase = "writing";
    directories.set(root, directoryIdentity(await lstat(root, { bigint: true })));
    for (const input of files) {
      let current = root;
      const components = input.path.split("/");
      for (const component of components.slice(0, -1)) {
        await checkDirectory(current);
        const next = join(current, component);
        if (!directories.has(next)) {
          await mkdir(next, { mode: 0o700 });
          directories.set(next, directoryIdentity(await lstat(next, { bigint: true })));
        }
        await checkDirectory(next);
        current = next;
      }
      await checkDirectory(current);
      const path = join(current, components.at(-1));
      const file = await open(path, "wx", 0o600);
      owner.current = { path, file, firstClose: null };
      let failure;
      try {
        await file.writeFile(input.bytes);
      } catch (error) {
        failure = error;
      }
      const firstClose = file.close();
      owner.current.firstClose = firstClose;
      try {
        await firstClose;
      } catch (cause) {
        owner.phase = "close_unknown";
        throw new Error("Original output close is unknown", {
          cause: failure ? new AggregateError([failure, cause], "Write and close failed") : cause,
        });
      }
      owner.current = null;
      if (failure) throw failure;
      await checkDirectory(current);
      owner.createdFiles.push({
        path: input.path,
        bytes: input.bytes.length,
        sha256: input.sha256,
      });
    }
    owner.phase = "complete";
    return { output: root, files: owner.createdFiles, totalBytes };
  } catch (cause) {
    if (owner.phase !== "close_unknown") owner.phase = "failed";
    throw new DeliveryOutputError(
      "Delivery stopped; original output retained without cleanup",
      cause,
      owner,
    );
  }
}
