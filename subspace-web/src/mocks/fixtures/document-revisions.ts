import { people, personOf } from "./people.ts";

import type { ProjectDocument } from "@/integrations/documents/types.ts";

/** What each save of a project document keeps. */
export type SavedRevision = Pick<
  ProjectDocument,
  "title" | "content" | "revisionNumber" | "lastSavedAt" | "lastSavedBy"
>;

/** The architecture document's revisions before its latest, newest first. */
export const architectureHistory: readonly SavedRevision[] = [
  {
    revisionNumber: 2,
    lastSavedAt: "2026-11-26T14:00:00Z",
    lastSavedBy: personOf(people.rui),
    title: "Platform API architecture draft",
    content:
      "# Session storage\n\nThe session store will use the shared database. The design for billing exports is still open.",
  },
  {
    revisionNumber: 1,
    lastSavedAt: "2026-11-20T09:00:00Z",
    lastSavedBy: null,
    title: "Platform API notes",
    content: "The Platform API currently keeps its sessions in memory.",
  },
];
