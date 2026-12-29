/** Discussion on the sample documents, oldest first in each thread. */
import { launchPrinciplesId } from "./documents.ts";
import { people } from "./people.ts";
import { webDocumentIds } from "./web/ids.ts";

import type { NewPassage } from "@/integrations/documents/comments.ts";
import type { PersonKey } from "./issues.ts";

export interface DocumentCommentSeed {
  readonly id: string;
  readonly documentId: string;
  readonly author: PersonKey;
  readonly at: string;
  readonly body: string;
  /** The root that it replies to. */
  readonly parent?: string;
  /** What it is about; without one, the whole document. */
  readonly passage?: NewPassage;
  readonly editedAt?: string;
  readonly deletedAt?: string;
  readonly resolved?: { readonly by: PersonKey; readonly at: string };
}

export function documentCommentId(n: number) {
  return `00000000-0000-4000-8000-0000000093${String(n).padStart(2, "0")}`;
}

const { brief, billing } = webDocumentIds;

export const documentCommentSeeds: readonly DocumentCommentSeed[] = [
  {
    id: documentCommentId(1),
    documentId: brief,
    author: "ada",
    at: "2026-10-20T13:05:00Z",
    body: "Can we measure this? A harder question takes longer, so the number of messages alone would look worse.",
    passage: {
      revisionNumber: 1,
      quote: "support has time for harder questions",
    },
  },
  {
    id: documentCommentId(2),
    documentId: brief,
    author: "perseus",
    at: "2026-11-19T10:12:00Z",
    body: "On the same day as billing?",
    passage: {
      revisionNumber: 2,
      quote: "WEB-17 opens the portal to everyone",
    },
    resolved: { by: "joe", at: "2026-11-20T09:00:00Z" },
  },
  {
    id: documentCommentId(3),
    documentId: brief,
    parent: documentCommentId(2),
    author: "joe",
    at: "2026-11-20T08:58:00Z",
    body: "No. Billing opens first, under WEB-1.",
  },
  {
    id: documentCommentId(4),
    documentId: brief,
    author: "rui",
    at: "2026-12-01T16:30:00Z",
    body: `I send this page to everyone who joins the project. Thank you, @[Joe Santos](member:${people.joe.id}).`,
  },
  {
    id: documentCommentId(5),
    documentId: brief,
    author: "rui",
    at: "2026-12-02T09:20:00Z",
    body: "Which of these can we answer **today**, before the portal is open?",
    passage: {
      revisionNumber: 2,
      quote: "most of those ask for something that we already know",
    },
  },
  {
    id: documentCommentId(6),
    documentId: brief,
    parent: documentCommentId(5),
    author: "joe",
    at: "2026-12-02T09:41:00Z",
    editedAt: "2026-12-02T09:43:00Z",
    body: "Invoices and receipts. The guide for support says how.",
  },
  {
    id: documentCommentId(7),
    documentId: brief,
    author: "lynx",
    at: "2026-12-02T14:05:00Z",
    body: "Some teams share this between two people. Is it still one role?",
    passage: {
      revisionNumber: 2,
      quote: "**The person who runs the team.**",
    },
  },
  {
    id: documentCommentId(8),
    documentId: brief,
    author: "jane",
    at: "2026-12-03T10:15:00Z",
    body: "That is a third of what we have today. Is it a goal or a hope?",
    passage: { revisionNumber: 2, quote: "under 8" },
  },
  {
    id: documentCommentId(9),
    documentId: brief,
    parent: documentCommentId(8),
    author: "joe",
    at: "2026-12-03T10:40:00Z",
    body: "A goal. We look at it again in January.",
  },
  {
    id: documentCommentId(10),
    documentId: billing,
    author: "lynx",
    at: "2026-11-12T11:00:00Z",
    deletedAt: "2026-11-12T11:20:00Z",
    body: "",
  },
  {
    id: documentCommentId(11),
    documentId: billing,
    parent: documentCommentId(10),
    author: "ada",
    at: "2026-11-12T11:15:00Z",
    body: "The drawing leaves the card company out on purpose. We never talk to it.",
  },
  {
    id: documentCommentId(12),
    documentId: launchPrinciplesId,
    author: "rui",
    at: "2026-12-01T10:10:00Z",
    body: "Is a message in the product enough, or do we write to them?",
    passage: {
      revisionNumber: 1,
      quote: "We tell integrators about a change before we make it.",
    },
  },
];
