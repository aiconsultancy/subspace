import { people } from "./people.ts";

/** Published project revision fixture metadata, newest first. */
export const architectureHistory = [
  { number: 3, createdAt: "2026-11-30T12:00:00Z", authorUserId: people.ada.id },
  {
    number: 2,
    createdAt: "2026-11-26T14:00:00Z",
    authorUserId: people.rui.id,
    title: "Platform API architecture draft",
    content:
      "# Session storage\n\nThe session store will use the shared database. The design for billing exports is still open.",
  },
  {
    number: 1,
    createdAt: "2026-11-20T09:00:00Z",
    authorUserId: null,
    title: "Platform API notes",
    content: "The Platform API currently keeps its sessions in memory.",
  },
] as const;
