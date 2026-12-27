import { projectKeys } from "@/integrations/projects/keys.ts";

import {
  documentPlaceKey,
  documentReads,
  projectDocumentKey,
} from "./read-keys.ts";

import type { DraftTarget } from "./types.ts";

/**
 * Query keys for documents. Project documents sit under the project's key,
 * so a project refresh covers them; issue documents under the reference.
 */
export const documentKeys = {
  draft: (path: DraftTarget) => [...documentReads, "draft", path] as const,
  /** Every issue document's reads. */
  issueDocuments: documentReads,
  projectList: (projectKey: string) =>
    [...projectKeys.project(projectKey), "documents"] as const,
  catalogue: (projectKey: string) =>
    [...projectKeys.project(projectKey), "document-catalogue"] as const,
  /** The pages directly below another, under the catalogue so that they refresh together. */
  children: (projectKey: string, parentId: string) =>
    [...documentKeys.catalogue(projectKey), "children", parentId] as const,
  /** Every page of the project's tree, for a choice that depends on all of it. */
  tree: (projectKey: string) =>
    [...documentKeys.catalogue(projectKey), "tree"] as const,
  projectDocument: projectDocumentKey,
  allSearches: [...documentReads, "search"] as const,
  /** The documents the person can read, by the text searched for. */
  search: (q: string) => [...documentKeys.allSearches, q] as const,
  allUses: [...documentReads, "uses"] as const,
  uses: (documentId: string) => [...documentKeys.allUses, documentId] as const,
  document: (reference: string) =>
    ["document", reference.toUpperCase()] as const,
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
