/** Queries and set-ups the issue pages' tests share. */
import { screen } from "@testing-library/react";
import { http, HttpResponse } from "msw";

import { issueLabels } from "@/mocks/fixtures/issues.ts";
import {
  issueByKey,
  issueStore,
  keyOf,
} from "@/mocks/handlers/issues-store.ts";
import { respond } from "@/mocks/respond.ts";

import { server } from "./msw-server.ts";

interface LostAnswer {
  /** Waits for this before it saves. */
  readonly hold?: Promise<void>;
  /** Somebody else gives the issue this title right after the save. */
  readonly renamedTo?: string;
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

/** Holds edits of the issue until `release`, and returns what they sent. */
export function holdEdits(key = "PLAT-31") {
  const { promise, resolve } = Promise.withResolvers<void>();
  const writes: unknown[] = [];

  server.use(
    http.patch(`*/api/v1/issues/${key}`, async ({ request }) => {
      writes.push(await request.clone().json());
      await promise;
    }),
  );

  return { writes, release: resolve };
}

/**
 * Saves the first such write, but answers that the saved issue could not be
 * read back. Returns the bodies of all of them, so a second send shows.
 */
export function loseAnswer(
  method: "post" | "patch",
  savedIssue: string,
  currentVersion: number,
  { hold, renamedTo }: LostAnswer = {},
) {
  const writes: unknown[] = [];
  const path = method === "post" ? "issues" : `issues/${savedIssue}`;

  server.use(
    http[method](`*/api/v1/${path}`, async ({ request }) => {
      writes.push(await request.clone().json());

      if (writes.length > 1) return undefined;

      await hold;
      const saved = await respond(request, { readOnly: false });

      if (!saved.ok) return saved;

      const issue = issueByKey(savedIssue);

      if (issue && renamedTo !== undefined) {
        issue.title = renamedTo;
        issue.version += 1;
      }

      return HttpResponse.json(
        {
          type: "urn:subspace:problem:saved-not-read",
          status: 500,
          detail: `${savedIssue} was saved, but it could not be read back. Open it instead of sending this again.`,
          savedIssue,
          currentVersion,
        },
        { status: 500 },
      );
    }),
  );

  return writes;
}

/** Holds the reads of an issue until `release`; `started` settles at the first one. */
export function holdReads(key: string) {
  const { promise: started, resolve: start } = Promise.withResolvers<void>();
  const { promise: held, resolve: release } = Promise.withResolvers<void>();
  server.use(
    http.get(`*/issues/${key}`, async () => {
      start();
      await held;
    }),
  );

  return { started, release };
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
