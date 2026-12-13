import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { expect } from "vitest";

import { issueKeys } from "@/integrations/issues/keys.ts";
import { projectEvidenceGeneration } from "@/integrations/project-evidence/keys.ts";
import { issueEvidenceEntry } from "@/mocks/fixtures/issues-evidence.ts";
import { server } from "./msw-server.ts";
import { renderApp } from "./render.tsx";

import type { IssueEvidence } from "@/integrations/issues/types.ts";

export const key = "PLAT-31";
export const listRoute = `*/api/v1/issues/${issueEvidenceEntry.issueId}/evidence`;
export const entryRoute = `${listRoute}/${issueEvidenceEntry.id}`;
export const queryKey = issueKeys.issueEvidence(issueEvidenceEntry.issueId);
const [seededImage, seededNeighbour] = issueEvidenceEntry.media;

if (seededImage === undefined || seededNeighbour === undefined)
  throw new Error("Missing screenshot fixture.");

export const image = seededImage;
export const neighbour = seededNeighbour;
export const imageName = image.fileName;
export const imageRemoval = `${entryRoute}/images/${image.id}/remove`;

export const withoutImage = {
  ...issueEvidenceEntry,
  media: issueEvidenceEntry.media.slice(1),
  mediaRevision: issueEvidenceEntry.mediaRevision + 1,
};

export function evidenceList(...items: IssueEvidence[]) {
  return HttpResponse.json({ items, nextCursor: null });
}

/** Starts counting a project's Evidence page invalidations from zero, and reads the count. */
export function watchProjectEvidence(
  { queryClient }: Awaited<ReturnType<typeof renderApp>>["services"],
  project: string,
) {
  const { queryKey } = projectEvidenceGeneration(project);

  queryClient.setQueryData(queryKey, 0);

  return () => queryClient.getQueryData(queryKey);
}

export function screenshot(name: string) {
  return new File(["sample"], name, { type: "image/png" });
}

export async function openIssue() {
  const { services } = await renderApp(`/issues/${key}`);

  const article = await screen.findByRole(
    "article",
    {
      name: issueEvidenceEntry.title,
    },
    { timeout: 10_000 },
  );

  return {
    user: userEvent.setup(),
    article,
    queryClient: services.queryClient,
  };
}

export async function openEdit({
  article,
  user,
}: Awaited<ReturnType<typeof openIssue>>) {
  await user.click(within(article).getByRole("button", { name: "Edit" }));

  return within(article).getByRole("form", { name: "Edit evidence" });
}

export async function remove(
  { article, user }: Awaited<ReturnType<typeof openIssue>>,
  kind: "entry" | "screenshot",
) {
  const label = kind === "entry" ? "Remove evidence" : "Remove screenshot";

  await user.click(
    within(article).getByRole("button", {
      name: kind === "entry" ? "Remove" : `Remove ${imageName}`,
    }),
  );
  await user.click(
    within(screen.getByRole("alertdialog", { name: `${label}?` })).getByRole(
      "button",
      { name: label },
    ),
  );
}

export type OpenIssue = Awaited<ReturnType<typeof openIssue>>;

export async function editNote(issue: OpenIssue) {
  const form = within(await openEdit(issue));

  await issue.user.type(
    form.getByRole("textbox", { name: "Notes" }),
    "My draft.",
  );
  await issue.user.click(form.getByRole("button", { name: "Save" }));
}

export function failListReads() {
  server.use(
    http.get(listRoute, () => new HttpResponse(null, { status: 503 })),
  );
}

export async function expectFailedRefresh() {
  await expect(
    screen.findByText(/the latest could not be read/u, {}, { timeout: 4000 }),
  ).resolves.toBeVisible();
}
