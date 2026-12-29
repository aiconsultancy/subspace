import { PROJECT_KEY_PATTERN } from "./project-key.ts";
import { compileRefPattern, findRefs } from "./ref-pattern.ts";

/**
 * The record whose key is the whole text, in any project and any case. A key
 * with a revision, and a pull request, is not one.
 */
export function wholeRef(text: string) {
  const key = text.trim().toUpperCase();
  const projectKey = key.split("-")[key.startsWith("D-") ? 2 : 0] ?? "";

  if (!PROJECT_KEY_PATTERN.test(projectKey)) return;

  const [ref] = findRefs(key, compileRefPattern([projectKey]));

  return ref?.key === key && ref.kind !== "pullRequest" ? ref : undefined;
}
