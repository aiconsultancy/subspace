/** Help for the tests of the documents linked to issues, and of a document's details. */
import { screen, within } from "@testing-library/react";

import { architectureId } from "@/mocks/fixtures/documents.ts";
import { webDocumentIds } from "@/mocks/fixtures/web/ids.ts";

import { call, send } from "./mock-requests.ts";

export { checklistId, openDetails } from "./document-by-id.ts";

/** The Customer portal brief: used in two projects and five issues. */
export const briefPath = `/projects/WEB/documents/${webDocumentIds.brief}`;

/** Queries within the panel that has this heading. */
export async function panelNamed(name: RegExp | string) {
  const heading = await screen.findByRole("heading", { name });
  const panel = heading.closest("section");

  if (panel === null) throw new Error("The heading is not in a panel.");

  return within(panel);
}

/** The titles in an issue's Documents section, in order. */
export async function linkedTitles() {
  const list = await screen.findByRole("list", { name: "Linked documents" });

  return within(list)
    .getAllByRole("link")
    .map((link) => link.textContent);
}

/** Links a document as someone else would: an open page has not heard of it. */
export async function linkElsewhere(issue: string, documentId: string) {
  const path = `/document-references/issue/${issue}`;
  const { body } = await call<{ version: number }>(path);

  await send("POST", `${path}/add`, {
    version: body.version,
    documentIds: [documentId],
  });
}

/** Publishes revision 4 of the architecture document, as someone else would. */
export async function publishElsewhere(title: string) {
  const path = `/projects/PLAT/document-drafts/project/${architectureId}`;

  const { body } = await call<{ draft: { token: string } }>(path, {
    method: "PUT",
    body: { title, content: "Rewritten.", baseRevision: 3 },
  });

  await send("POST", `${path}/publish`, { token: body.draft.token });
}
