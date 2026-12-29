import { projectKeys } from "@/integrations/projects/keys.ts";

import {
  documentPlaceKey,
  documentPlaces,
  documentReads,
  projectDocumentKey,
} from "./read-keys.ts";

import type { DocumentHome, DraftTarget } from "./types.ts";

/**
 * Query keys for documents. Project documents sit under the project's key,
 * so a project refresh covers them; issue documents under the reference.
 */
export const documentKeys = {
  allReviews: [...documentReads, "shared-reviews"] as const,
  sharedReview: (id: string) => [...documentKeys.allReviews, id] as const,
  reviewAtHome: (id: string, home: DocumentHome | undefined) =>
    [...documentKeys.sharedReview(id), home?.kind, home?.id] as const,
  draft: (path: DraftTarget) => [...documentReads, "draft", path] as const,
  /** Every issue document's reads. */
  issueDocuments: documentReads,
  projectList: (projectKey: string) =>
    [...projectKeys.project(projectKey), "documents"] as const,
  catalogue: (projectKey: string) =>
    [...projectKeys.project(projectKey), "document-catalogue"] as const,
  /**
   * The pages directly below another: under the catalogue of the project
   * that it is read in, or with the page when it is read by its ID.
   */
  children: (parentId: string, projectKey: string | undefined) =>
    projectKey === undefined
      ? ([...documentKeys.place(parentId), "children"] as const)
      : ([
          ...documentKeys.catalogue(projectKey),
          "children",
          parentId,
        ] as const),
  projectDocument: projectDocumentKey,
  allSearches: [...documentReads, "search"] as const,
  /** The documents the person can read, by the text searched for. */
  search: (q: string) => [...documentKeys.allSearches, q] as const,
  comments: (documentId: string) =>
    [...documentReads, documentId, "comments"] as const,
  /** The person's favourites. Their changes have the same key. */
  favourites: [...documentReads, "favourites"] as const,
  allTemplates: [...documentReads, "templates"] as const,
  /** The templates that a project offers, or every one for null. */
  templates: (projectId: string | null) =>
    [...documentKeys.allTemplates, "list", projectId] as const,
  template: (id: string) => [...documentKeys.allTemplates, "text", id] as const,
  allUses: [...documentReads, "uses"] as const,
  uses: (documentId: string) => [...documentKeys.allUses, documentId] as const,
  document: (reference: string) =>
    ["document", reference.toUpperCase()] as const,
  allPlaces: documentPlaces,
  place: documentPlaceKey,
  latest: (reference: string) =>
    ["document", reference.toUpperCase(), "latest"] as const,
  revisions: (reference: string) =>
    ["document", reference.toUpperCase(), "revisions"] as const,
  revision: (reference: string, number: number) =>
    ["document", reference.toUpperCase(), "revision", number] as const,
  review: (reference: string, number: number) =>
    ["document", reference.toUpperCase(), "review", number] as const,
  approvalStatus: (reference: string, number: number | null) =>
    [...documentKeys.approvalEvidence(reference), "status", number] as const,
  approvalEvidence: (reference: string) =>
    ["document", reference.toUpperCase(), "approval-evidence"] as const,
};
