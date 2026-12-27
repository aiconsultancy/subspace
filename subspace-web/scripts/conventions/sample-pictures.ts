/**
 * Looks for the mock API's sample pictures in a build, for `check-dist.ts`.
 * A picture carries no marker, so the search is for its bytes: a file of its
 * own, or inlined in a script as base64.
 */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { projectRoot } from "./shared.ts";

import type { DistFile } from "./check-dist.ts";
import type { Finding } from "./shared.ts";

const pictureFile = /\.(?:png|webp)$/u;

export function readSamplePictures(): DistFile[] {
  const directory = join(projectRoot, "src/mocks/assets");

  return readdirSync(directory).flatMap((path) =>
    pictureFile.test(path)
      ? [{ path, content: readFileSync(join(directory, path)) }]
      : [],
  );
}

/** The files of a build that hold the picture. */
function holding(files: readonly DistFile[], picture: DistFile) {
  const inlined = picture.content.toString("base64");

  return files.filter(
    ({ content }) =>
      content.equals(picture.content) || content.includes(inlined),
  );
}

/** Sample pictures in a build that may hold none. */
export function strayPictures(
  files: readonly DistFile[],
  pictures: readonly DistFile[] = readSamplePictures(),
): Finding[] {
  return pictures.flatMap((picture) =>
    holding(files, picture).map((file) => ({
      file: file.path,
      message: `mock code in the production build: the picture "${picture.path}"`,
    })),
  );
}

/** Sample pictures that a mock build lacks, so that `strayPictures` proves something. */
export function lackingPictures(
  files: readonly DistFile[],
  pictures: readonly DistFile[] = readSamplePictures(),
): Finding[] {
  return pictures.flatMap((picture) =>
    holding(files, picture).length > 0
      ? []
      : [
          {
            file: "dist-mock",
            message: `the mock build lacks the picture "${picture.path}", so the production scan proves nothing`,
          },
        ],
  );
}
