"""Stage verified upstream sources and the reviewed port into a new directory.

No download, compiler, guest, test suite, install or cleanup is run. On failure,
retain the partially staged directory for inspection; never overwrite a target.
"""

import argparse
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import subprocess
import tarfile


def digest(path: Path) -> str:
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def check_digest(path: Path, expected: str) -> None:
    if digest(path) != expected:
        raise ValueError(f"Source checksum mismatch: {path}")


def extract(archive_path: Path, output: Path, root: str) -> None:
    with tarfile.open(archive_path) as archive:
        entries = []
        seen = set()
        for member in archive.getmembers():
            parts = PurePosixPath(member.name).parts
            if (
                not parts
                or parts[0] != root
                or ".." in parts
                or "\\" in member.name
                or ":" in member.name
                or not (member.isdir() or member.isfile())
                or any(part.endswith((".", " ")) for part in parts)
            ):
                raise ValueError(f"Unsafe source archive member: {member.name}")
            key = member.name.rstrip("/").casefold()
            if key in seen:
                raise ValueError(f"Duplicate source archive member: {member.name}")
            seen.add(key)
            entries.append((member, parts))
        for member, parts in entries:
            target = output.joinpath(*parts)
            if not target.resolve().is_relative_to(output):
                raise ValueError(f"Archive target escaped staging root: {target}")
            if member.isdir():
                target.mkdir(parents=True, exist_ok=True)
                continue
            target.parent.mkdir(parents=True, exist_ok=True)
            source = archive.extractfile(member)
            if source is None:
                raise ValueError(f"Missing regular archive data: {member.name}")
            with source, target.open("xb") as dest:
                while chunk := source.read(1024 * 1024):
                    dest.write(chunk)


def copy_new(source: Path, target: Path) -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    with source.open("rb") as src, target.open("xb") as dest:
        while chunk := src.read(1024 * 1024):
            dest.write(chunk)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--archives", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--git", type=Path, required=True)
    args = parser.parse_args()
    bundle = Path(__file__).resolve().parent
    manifest = json.loads((bundle / "sources.json").read_text(encoding="utf-8"))
    patches = json.loads((bundle / "patches.json").read_text(encoding="utf-8"))
    archives = args.archives.resolve(strict=True)
    git = args.git.resolve(strict=True)
    output = args.output.resolve()
    for source in manifest["sources"]:
        check_digest(archives / source["archive"], source["sha256"])
    output.mkdir(parents=True, exist_ok=False)
    for source in manifest["sources"]:
        extract(archives / source["archive"], output, source["name"])
    git_root = output / "git-2.55.0"
    for change in patches["files"]:
        relative = PurePosixPath(change["path"])
        target = git_root.joinpath(*relative.parts)
        if relative.is_absolute() or not target.resolve().is_relative_to(git_root):
            raise ValueError("Patch target escaped Git source root")
        if change["beforeSha256"] is None:
            check_digest(bundle / relative, change["afterSha256"])
            copy_new(bundle / relative, target)
        else:
            check_digest(target, change["beforeSha256"])
    environment = {key: value for key, value in os.environ.items()
                   if not key.upper().startswith("GIT_")}
    environment.update({"GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": os.devnull})
    # Existing Git applies source text; never launch a shell or generated code.
    subprocess.run(
        [str(git), "-c", "core.autocrlf=false", "apply", "--no-index",
         "--whitespace=nowarn", "--",
         str(bundle / "git-2.55.0.patch")],
        cwd=git_root, env=environment, check=True,
    )
    for change in patches["files"]:
        check_digest(git_root / change["path"], change["afterSha256"])
    for source in sorted((bundle / "source-patches").rglob("*")):
        if source.is_file():
            copy_new(source, output / source.relative_to(bundle))
    print(json.dumps({"staged": str(output), "compiled": False, "executed": False}))


if __name__ == "__main__":
    main()
