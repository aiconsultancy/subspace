/**
 * Paths that differ only in letter case. They clash on the case-insensitive
 * file systems of macOS and Windows, where one silently replaces the other.
 */
import type { Finding } from "./shared.ts";

export function findCaseClashes(paths: readonly string[]): Finding[] {
  const seen = new Map<string, string>();
  const findings: Finding[] = [];
  const prefixes = new Set<string>();

  for (const path of paths) {
    const parts = path.split("/");

    for (let index = 1; index <= parts.length; index++)
      prefixes.add(parts.slice(0, index).join("/"));
  }

  for (const path of [...prefixes].toSorted()) {
    const key = path.toLowerCase();
    const other = seen.get(key);

    if (other === undefined) seen.set(key, path);
    else
      findings.push({
        file: path,
        message: `differs from ${other} only in letter case`,
      });
  }

  return findings;
}
