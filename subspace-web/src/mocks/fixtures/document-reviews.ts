import { mobilePlanId, projectDocuments } from "./documents.ts";
import { people } from "./people.ts";
import { projects } from "./projects.ts";

import type { ReviewDraft } from "@/integrations/documents/types.ts";

const mobile = projectDocuments.find(({ id }) => id === mobilePlanId);
const project = projects.find(({ key }) => key === "MOB");

if (!mobile || !project) throw new Error("Missing Mobile app sample data.");

export const mobileProjectId = project.id;

/** Rui proposes moving the field trial back a week. Ada can review it. */
export const mobileDraft: ReviewDraft = {
  title: mobile.title,
  content: mobile.content.replace("15 January", "22 January"),
  authorId: people.rui.id,
  requesterId: people.rui.id,
  reviewerId: null,
  baseVersion: mobile.version,
  baseRevisionNumber: mobile.revisionNumber,
  number: 1,
  status: "in-review",
  passage: null,
  feedback: null,
  publishedRevisionNumber: null,
};
