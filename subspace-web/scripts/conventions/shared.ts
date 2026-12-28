import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, matchesGlob } from "node:path";
import { fileURLToPath } from "node:url";

/** The project root, whatever the working directory. */
export const projectRoot = fileURLToPath(new URL("../..", import.meta.url));

/** A broken convention, with the line it is on when there is one. */
export interface Finding {
  readonly file: string;
  readonly line?: number;
  readonly message: string;
}

/**
 * The project's files (tracked and new, not ignored), relative paths. A push from a linked
 * worktree runs its hooks with `GIT_DIR`, which makes Git take this folder for the top of the
 * repository.
 */
export function projectFiles() {
  return execFileSync(
    "git",
    ["ls-files", "--cached", "--others", "--exclude-standard", "-z", "."],
    {
      cwd: projectRoot,
      encoding: "utf8",
      env: { ...process.env, GIT_DIR: undefined },
    },
  )
    .split("\0")
    .filter((path) => path !== "");
}

export function filesMatching(
  paths: readonly string[],
  include: readonly string[],
  exclude: readonly string[] = [],
) {
  return paths.filter(
    (path) =>
      include.some((pattern) => matchesGlob(path, pattern)) &&
      !exclude.some((pattern) => matchesGlob(path, pattern)),
  );
}

export function readProjectFile(path: string) {
  return readFileSync(join(projectRoot, path), "utf8");
}

/** The 1-based line of a character offset. */
export function lineAt(text: string, offset: number) {
  let line = 1;

  for (let index = 0; index < offset && index < text.length; index++)
    if (text[index] === "\n") line++;

  return line;
}

export function formatFindings(findings: readonly Finding[]) {
  return findings
    .map(
      ({ file, line, message }) =>
        `${file}${line === undefined ? "" : `:${line}`}: ${message}`,
    )
    .join("\n");
}
