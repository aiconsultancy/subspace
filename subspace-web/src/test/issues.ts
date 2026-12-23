/** Queries and set-ups the issue pages' tests share. */
import { screen } from "@testing-library/react";

import { issueLabels } from "@/mocks/fixtures/issues.ts";
import {
  issueByKey,
  issueStore,
  keyOf,
} from "@/mocks/handlers/issues-store.ts";

/** How long a first page load may take when the whole suite runs at once. */
const firstLoadMs = 4000;

/** Waits for text that appears once the page's first data has loaded. */
export async function loaded(text: string) {
  return screen.findByText(text, {}, { timeout: firstLoadMs });
}

/** The keys of the issue rows on screen, in order. */
export function rowKeys() {
  return screen
    .getAllByRole("link")
    .flatMap(
      (link) =>
        /^\/issues\/(?<key>[A-Z]+-\d+)$/u.exec(link.getAttribute("href") ?? "")
          ?.groups?.["key"] ?? [],
    );
}

/** The groups' names, in order, without their counts. */
export function groupNames() {
  return screen
    .getAllByText((_content, element) => element?.tagName === "SUMMARY")
    .map((summary) => summary.textContent.replace(/\d+$/u, ""));
}

/** The page header's Edit button (comments have their own Edit buttons). */
export function headerEdit() {
  const [first] = screen.getAllByRole("button", { name: "Edit" });

  if (!first) throw new Error("No Edit button");

  return first;
}

/**
 * Relates `key` to every other issue in its project it is not linked to
 * yet, so its detail has more relations than its first page holds.
 */
export function relateToWholeProject(key: string) {
  const store = issueStore();
  const project = key.slice(0, key.indexOf("-") + 1);

  const linked = new Set(
    store.relations.flatMap((relation) => {
      if (relation.from === key) return [relation.to];

      return relation.to === key ? [relation.from] : [];
    }),
  );

  for (const issue of store.issues) {
    const other = keyOf(issue);

    if (other.startsWith(project) && other !== key && !linked.has(other))
      store.relations.push({ from: key, kind: "relatedTo", to: other });
  }
}

/** Puts the archived label on an issue in the mock's store, as if added before it was archived. */
export function addArchivedLabel(key: string) {
  const found = issueStore().issues.find((issue) => keyOf(issue) === key);

  if (!found) throw new Error(`No issue ${key}`);

  found.labelIds.push(issueLabels.legacy.id);
}

/** A mutable issue fixture for setting up changes on the server. */
export function storedIssue(key: string) {
  const issue = issueByKey(key);

  if (!issue) throw new Error(`No fixture ${key}`);

  return issue;
}
