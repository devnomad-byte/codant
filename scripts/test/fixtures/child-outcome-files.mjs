import assert from "node:assert/strict";
import { constants } from "node:fs";
import { posix as path } from "node:path";

// Fixed RAM storage port for the actual S2c1 Artifact/Snapshot/history consumers.
// It issues files and first-close facts, never an execution root or a checker result.
export function createChildOutcomeFiles(state, own, outside) {
  const files = state.files,
    directories = state.directories,
    directoryFacts = new Map(),
    handles = state.handles,
    optionalFailures = new Set();
  const canonical = (input) => {
    assert.equal(typeof input, "string");
    assert.equal(path.resolve(input), input);
    if (input !== "/" && input !== "/owned" && !input.startsWith("/owned/")) return outside();
    return input;
  };
  const missing = (name, syscall = "lstat") => {
    const error = Object.assign(new Error("Finite RAM path absent"), {
      code: "ENOENT",
      errno: -2,
      path: name,
      syscall,
    });
    // Optional absence follows the actual history append/segment and Artifact directory consumers.
    // No descendant is eligible merely because it sits below the owned data root.
    const uuid = "00000000-0000-4000-8000-[0-9a-f]{12}";
    const session = "chat-[a-z0-9]+-" + uuid;
    const segment = "(?:index|[0-9]{10}-[0-9]{4}-[0-9]{2}-[0-9]{2})";
    const history = "/owned/data/sessions";
    const probing = syscall === "lstat" || syscall === "realpath";
    const historyDirectory =
      probing &&
      new RegExp(
        "^" +
          history +
          "(?:/\\.writes(?:/" +
          session +
          ")?|/\\.segments(?:/" +
          session +
          "(?:/\\.writes(?:/" +
          segment +
          ")?)?)?)?$",
      ).test(name);
    const rawHistory =
      (syscall === "lstat" || syscall === "open") &&
      new RegExp(
        "^" + history + "/(?:" + session + "|\\.segments/" + session + "/" + segment + ")\\.jsonl$",
      ).test(name);
    const batchMarker =
      syscall === "lstat" &&
      new RegExp(
        "^" +
          history +
          "/(?:\\.writes/" +
          session +
          "|\\.segments/" +
          session +
          "/\\.writes/" +
          segment +
          ")/" +
          uuid +
          "\\.(?:json|done)$",
      ).test(name);
    const issued = [...name.matchAll(/00000000-0000-4000-8000-([0-9a-f]{12})/gu)].every((match) => {
      const serial = parseInt(match[1], 16);
      return serial > 0 && serial <= state.uuids;
    });
    const fixedProbe =
      (syscall === "lstat" || syscall === "realpath") && name === "/owned/checker/git";
    const projectConfig = syscall === "readFile" && name === "/owned/workspace/codant.toml";
    const artifactRoot = syscall === "lstat" && name === "/owned/data/artifacts";
    if (
      fixedProbe ||
      projectConfig ||
      artifactRoot ||
      (issued && (historyDirectory || rawHistory || batchMarker))
    )
      optionalFailures.add(error);
    return error;
  };
  const duplicate = (name) =>
    Object.assign(new Error("Finite RAM path exists"), {
      code: "EEXIST",
      path: name,
    });
  const touch = (cell) => {
    cell.mtimeNs = cell.ctimeNs = ++state.clock;
  };
  const cell = (name, syscall) => {
    if (["/usr/bin/git", "/bin/git", "/usr/local/bin/git"].includes(name))
      throw missing(name, syscall);
    canonical(name);
    const result = files.get(name) ?? directoryFacts.get(name);
    if (result === undefined) throw missing(name, syscall);
    return result;
  };
  const info = (value, bigint = false) => {
    const numeric = (n) => (bigint ? n : Number(n));
    return {
      dev: numeric(value.dev),
      ino: numeric(value.ino),
      uid: numeric(7000n),
      gid: numeric(7000n),
      mode: numeric(value.mode),
      nlink: numeric(1n),
      size: numeric(BigInt(value.bytes.length)),
      mtimeNs: value.mtimeNs,
      ctimeNs: value.ctimeNs,
      mtimeMs: Number(value.mtimeNs) / 1e6,
      ctimeMs: Number(value.ctimeNs) / 1e6,
      isFile: () => value.kind === "file",
      isDirectory: () => value.kind === "directory",
      isSymbolicLink: () => false,
    };
  };
  const create = (name, kind, mode) => {
    canonical(name);
    if (files.has(name) || directoryFacts.has(name)) throw duplicate(name);
    if (name !== "/") assert.equal(cell(path.dirname(name)).kind, "directory");
    assert.ok(files.size + directoryFacts.size < 4096);
    const value = {
      kind,
      bytes: Buffer.alloc(0),
      dev: 18_014_398_509_481_985n,
      ino: ++state.inode,
      mode: BigInt((kind === "directory" ? 0o40000 : 0o100000) | mode),
      mtimeNs: ++state.clock,
      ctimeNs: state.clock,
    };
    (kind === "file" ? files : directoryFacts).set(name, value);
    if (kind === "directory") directories.add(name);
    if (name !== "/") touch(cell(path.dirname(name)));
    return value;
  };
  const mkdir = (name, options = {}) => {
    canonical(name);
    if (options.recursive) {
      const absent = [];
      for (let current = name; !directoryFacts.has(current); current = path.dirname(current))
        absent.unshift(current);
      for (const current of absent) create(current, "directory", options.mode ?? 0o700);
      return absent[0];
    }
    create(name, "directory", options.mode ?? 0o700);
    return undefined;
  };
  const put = (name, bytes) => {
    canonical(name);
    assert.ok(Buffer.byteLength(bytes) <= 2 * 1024 * 1024);
    const value = files.get(name) ?? create(name, "file", 0o600);
    value.bytes = Buffer.from(bytes);
    touch(value);
    return value;
  };
  const operation = (label, run) => own(Promise.resolve().then(run), "RAM " + label);
  const stat = (name, options) => info(cell(name, "lstat"), options?.bigint);
  const realpath = (name) => {
    cell(name, "realpath");
    return name;
  };
  const realpathSync = Object.assign(realpath, { native: realpath });
  const open = (name, flags, mode) =>
    operation("open " + name, () => {
      canonical(name);
      const numeric = typeof flags === "number";
      if (numeric)
        assert.equal(
          flags &
            ~(
              constants.O_RDWR |
              constants.O_WRONLY |
              constants.O_CREAT |
              constants.O_EXCL |
              constants.O_NOFOLLOW |
              constants.O_NONBLOCK |
              constants.O_APPEND
            ),
          0,
        );
      else assert.ok(["r", "wx", "wx+", "ax+", "a", "a+"].includes(flags));
      const writable = numeric
        ? Boolean(flags & (constants.O_RDWR | constants.O_WRONLY))
        : flags !== "r";
      const exclusive = numeric ? Boolean(flags & constants.O_EXCL) : flags.includes("x");
      const append = numeric ? Boolean(flags & constants.O_APPEND) : flags.startsWith("a");
      const mayCreate = numeric ? Boolean(flags & constants.O_CREAT) : flags.startsWith("a");
      const value = exclusive
        ? create(name, "file", mode ?? 0o600)
        : mayCreate && !files.has(name)
          ? create(name, "file", mode ?? 0o600)
          : cell(name, "open");
      let closed = false,
        position = append ? value.bytes.length : 0,
        closing;
      const live = () => {
        assert.equal(closed, false);
        assert.equal(cell(name), value);
      };
      const fd = {
        path: name,
        get closed() {
          return closed;
        },
        stat: (options) =>
          operation("fd.stat", () => {
            live();
            return info(value, options?.bigint);
          }),
        read: (buffer, offset, length, at) =>
          operation("fd.read", () => {
            live();
            assert.equal(value.kind, "file");
            const start = at ?? position,
              bytesRead = Math.max(0, Math.min(length, value.bytes.length - start));
            value.bytes.copy(buffer, offset, start, start + bytesRead);
            if (at === null || at === undefined) position += bytesRead;
            return { bytesRead, buffer };
          }),
        write: (buffer, offset, length, at) =>
          operation("fd.write", () => {
            live();
            assert.ok(writable);
            assert.equal(value.kind, "file");
            const bytes = typeof buffer === "string" ? Buffer.from(buffer) : Buffer.from(buffer);
            offset ??= 0;
            length ??= bytes.length - offset;
            const start = at ?? position;
            assert.ok(start >= 0 && start + length <= 2 * 1024 * 1024);
            const output = Buffer.alloc(Math.max(value.bytes.length, start + length));
            value.bytes.copy(output);
            bytes.copy(output, start, offset, offset + length);
            value.bytes = output;
            touch(value);
            if (at === null || at === undefined) position += length;
            return { bytesWritten: length, buffer };
          }),
        appendFile: (bytes) =>
          operation("fd.appendFile", () => {
            live();
            assert.ok(writable);
            assert.ok(Buffer.isBuffer(bytes) || typeof bytes === "string");
            const chunk = Buffer.from(bytes);
            assert.ok(value.bytes.length + chunk.length <= 2 * 1024 * 1024);
            value.bytes = Buffer.concat([value.bytes, chunk]);
            touch(value);
          }),
        writeFile: (bytes) =>
          operation("fd.writeFile", () => {
            live();
            assert.ok(writable);
            assert.ok(Buffer.byteLength(bytes) <= 2 * 1024 * 1024);
            value.bytes = Buffer.from(bytes);
            touch(value);
          }),
        chmod: (mode) =>
          operation("fd.chmod", () => {
            live();
            value.mode = (value.mode & ~0o7777n) | BigInt(mode);
            touch(value);
          }),
        sync: () => operation("fd.sync", live),
        close: () => {
          if (closing !== undefined) return closing;
          closing = operation("fd.first-close", () => {
            live();
            closed = true;
            handles.delete(fd);
            state.events.push({ op: "close", name, handle: fd });
          });
          return closing;
        },
      };
      handles.add(fd);
      state.events.push({ op: "open", name, flags, handle: fd });
      return fd;
    });
  const opendir = (name, options) =>
    operation("opendir", () => {
      assert.equal(cell(name).kind, "directory");
      const names = [...new Set([...files.keys(), ...directoryFacts.keys()])]
        .filter((entry) => entry !== name && path.dirname(entry) === name)
        .sort();
      let index = 0,
        closed = false,
        closing;
      const read = () =>
        operation("dir.read", () => {
          assert.equal(closed, false);
          if (index === names.length) return null;
          const entry = names[index++],
            facts = cell(entry);
          return {
            name:
              options?.encoding === "buffer"
                ? Buffer.from(path.basename(entry))
                : path.basename(entry),
            isFile: () => facts.kind === "file",
            isDirectory: () => facts.kind === "directory",
            isSymbolicLink: () => false,
          };
        });
      const dir = {
        path: name,
        read,
        get closed() {
          return closed;
        },
        close: () => {
          if (closing !== undefined) return closing;
          closing = operation("dir.first-close", () => {
            assert.equal(closed, false);
            closed = true;
            handles.delete(dir);
          });
          return closing;
        },
        async *[Symbol.asyncIterator]() {
          try {
            for (;;) {
              const entry = await read();
              if (entry === null) return;
              yield entry;
            }
          } finally {
            await dir.close(); // Native Dir iteration owns its original close on EOF/return.
          }
        },
      };
      handles.add(dir);
      return dir;
    });
  create("/", "directory", 0o700);
  for (const root of [
    "/owned",
    "/owned/data",
    "/owned/workspace",
    "/owned/user",
    "/owned/runtime",
    "/owned/checker",
  ])
    mkdir(root, { recursive: true, mode: 0o700 });
  const seed = (name, bytes, mode = 0o600) => {
    mkdir(path.dirname(name), { recursive: true, mode: 0o700 });
    const value = put(name, bytes);
    value.mode = 0o100000n | BigInt(mode);
  };
  const callbackRealpath = (name, options, callback) => {
    const done = typeof options === "function" ? options : callback;
    assert.equal(typeof done, "function");
    const original = operation("callback.realpath", () => realpath(name));
    own(
      original.then(
        (value) => done(null, value),
        (cause) => done(cause),
      ),
      "callback.realpath observer",
    );
  };
  callbackRealpath.native = callbackRealpath;
  const sync = {
    constants,
    existsSync: (name) => {
      canonical(name);
      return files.has(name) || directories.has(name);
    },
    lstatSync: stat,
    statSync: stat,
    realpathSync,
    accessSync: (name) => {
      cell(name, "access");
    },
    readFileSync: (name) => Buffer.from(cell(name).bytes),
    readlinkSync: outside,
    mkdirSync: outside,
    openSync: outside,
    readSync: outside,
    fstatSync: outside,
    closeSync: outside,
    realpath: callbackRealpath,
  };
  const memoryFS = {
    open,
    opendir,
    mkdir: (name, options) => operation("mkdir", () => mkdir(name, options)),
    lstat: (name, options) => operation("lstat " + name, () => stat(name, options)),
    stat: (name, options) => operation("stat " + name, () => stat(name, options)),
    realpath: (name) => operation("realpath", () => realpath(name)),
    readFile: (name, encoding) =>
      operation("readFile", () => {
        const bytes = cell(name, "readFile").bytes;
        return encoding === "utf8" ? bytes.toString("utf8") : Buffer.from(bytes);
      }),
    readdir: (name, options) =>
      operation("readdir", () => {
        assert.equal(cell(name).kind, "directory");
        return [...new Set([...files.keys(), ...directoryFacts.keys()])]
          .filter((entry) => entry !== name && path.dirname(entry) === name)
          .map((entry) => {
            const value = cell(entry),
              label = path.basename(entry);
            return options?.withFileTypes
              ? {
                  name: label,
                  isFile: () => value.kind === "file",
                  isDirectory: () => value.kind === "directory",
                  isSymbolicLink: () => false,
                }
              : label;
          });
      }),
    copyFile: (from, to, flag) =>
      operation("copyFile", () => {
        assert.equal(flag, constants.COPYFILE_EXCL);
        if (files.has(to)) throw duplicate(to);
        put(to, cell(from).bytes);
      }),
    access: (name) =>
      operation("access", () => {
        cell(name);
      }),
    readlink: outside,
    symlink: outside,
    link: outside,
    mkdtemp: outside,
    writeFile: outside,
    appendFile: outside,
    rename: outside,
    unlink: outside,
    rm: outside,
    rmdir: outside,
    truncate: outside,
  };
  seed("/owned/runtime/node", "RAM node identity; never executed", 0o755);
  seed("/owned/checker/fixture", "RAM fixed command; never executed", 0o755);
  seed("/owned/workspace/fixture.txt", "Finite source; no tool execution.");
  for (const name of [
    "hunt-check-bootstrap.js",
    "hunt-check-typescript.js",
    "hunt-check-eslint.js",
    "hunt-check-vitest.js",
    "hunt-check-artifact.js",
    "hunt-check-dependency-hook.js",
    "hunt-check-vitest-setup.js",
    "hunt-check-adapter-files.js",
  ])
    seed("/owned/runtime/ant/" + name, "// Fixed RAM adapter identity; never executed\n");
  seed("/owned/runtime/platform.js", "// Fixed RAM platform identity; never executed\n");
  return { memoryFS, sync, put, info, missing, optionalFailures, seed };
}
