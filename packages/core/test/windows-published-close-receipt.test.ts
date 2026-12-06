import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, parse, relative, resolve, sep } from "node:path";

import { expect, it, vi } from "vitest";

import { atomicWrite, FilePublicationFailure } from "../src/ant/edit-tools.js";
import type * as WindowsPublication from "../src/ant/windows-exclusive-publication.js";

const original = vi.hoisted(() => ({
  closeFailure: new Error("fixture original close unconfirmed"),
  confirmClose: vi.fn(async () => {}),
}));

// Only the native close outcome is substituted; real publication has a separate live test.
vi.mock("../src/ant/windows-exclusive-publication.js", async (importOriginal) => {
  const actual = await importOriginal<typeof WindowsPublication>();
  return {
    ...actual,
    createWindowsExclusivePublication: (stagingPath: string) => ({
      publish: async () => {
        throw new actual.WindowsExclusivePublicationFailure(
          original.closeFailure,
          stagingPath,
          "unconfirmed",
          "published",
          original.confirmClose,
        );
      },
    }),
  };
});

function fixture(): string {
  const base = realpathSync(resolve(process.env.CODANT_ACCEPTANCE_FIXTURE ?? tmpdir()));
  if (process.platform === "win32" && parse(base).root.toLowerCase() !== "d:\\")
    throw new Error("Publication fixtures must be placed on D: on this Windows host");
  const root = realpathSync(mkdtempSync(join(base, "codant-native-receipt-")));
  const part = relative(base, root);
  if (part === "" || part === ".." || part.startsWith(`..${sep}`) || isAbsolute(part))
    throw new Error("Fixture escaped its dedicated base");
  return root;
}

it.each([false, true])(
  "records a published change once even if native close is unconfirmed (observer throws: %s)",
  async (observerThrows) => {
    const root = fixture();
    const target = join(root, "new.txt");
    const observation = new Error("fixture observation failed");
    const confirm = vi.fn(async () => {
      if (observerThrows) throw observation;
    });
    const error: unknown = await atomicWrite(
      target,
      "fixture\n",
      join(root, "backup"),
      undefined,
      null,
      false,
      undefined,
      false,
      {
        prepare: async () => ({ confirm }),
      },
      target,
    ).then(
      () => undefined,
      (failure: unknown) => failure,
    );
    expect(error).toBeInstanceOf(FilePublicationFailure);
    if (!(error instanceof FilePublicationFailure)) throw new Error("Missing original receipt");
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(error.publication).toBe("published");
    expect(error.confirmClose).toBe(original.confirmClose);
    expect(error.hardLinkPublished).toBe(false);
    if (observerThrows) {
      expect(error.cause).toBeInstanceOf(AggregateError);
      const aggregate = error.cause as AggregateError;
      expect(aggregate.errors).toEqual([original.closeFailure, observation]);
      expect(aggregate.cause).toBe(observation);
    } else {
      expect(error.cause).toBe(original.closeFailure);
    }
  },
);

// No native mutation, external process, model, or cleanup is performed by these cases.
