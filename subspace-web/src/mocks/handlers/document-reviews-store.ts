import { HttpResponse } from "msw";

import {
  mobileDraft,
  mobileProjectId,
} from "@/mocks/fixtures/document-reviews.ts";
import { mobilePlanId } from "@/mocks/fixtures/documents.ts";
import { everyone } from "@/mocks/fixtures/people.ts";
import { problem } from "@/mocks/http.ts";
import {
  accessMode,
  canEditProject,
  canManageProject,
  initiativeAccess,
  readableProject,
  signedInPerson,
} from "@/mocks/scope.ts";
import { emitLive, onMockReset } from "@/mocks/state.ts";

import { readableSavedDocument } from "./documents-store.ts";

import type {
  ReviewDraft,
  ReviewPolicy,
  ReviewState,
} from "@/integrations/documents/types.ts";

export type Home = Record<"homeKind" | "homeId", string>;

export type Input = Record<string, unknown>;

const policies = new Map<string, Omit<ReviewPolicy, "canManage">>();

interface StoredDraft {
  readonly homeId: string;
  readonly kind: string;
  readonly draft: ReviewDraft;
}

const drafts = new Map<string, StoredDraft>();
export const numbers = new Map<string, number>();

function reset() {
  policies.clear();
  policies.set(mobileProjectId, {
    mode: "home-managers",
    version: 1,
    reviewerIds: [],
  });
  drafts.clear();
  drafts.set(mobilePlanId, {
    homeId: mobileProjectId,
    kind: "project",
    draft: mobileDraft,
  });
  numbers.clear();
  numbers.set(mobilePlanId, 1);
}

reset();

onMockReset(reset);

export const missing = () => problem(404, "Document review not found.");

export const invalid = () =>
  problem(400, "The request contains invalid fields.");

export const stale = (currentVersion: number) =>
  problem(
    409,
    "The document, review policy or draft changed. Reload the review.",
    { currentVersion },
  );

export function policyFor(
  homeKind: string,
  homeId: string,
): ReviewPolicy | undefined {
  const project = homeKind === "project" ? readableProject(homeId) : undefined;

  const initiative =
    homeKind === "initiative" ? initiativeAccess(homeId) : undefined;

  if (
    project
      ? project.archived || !canEditProject(project)
      : !initiative?.canEditWork
  )
    return;

  const canManage = project
    ? canManageProject(project)
    : signedInPerson().isAdmin || initiative?.role === "owner";

  return {
    ...(policies.get(homeId) ?? { mode: "off", version: 0, reviewerIds: [] }),
    canManage,
  };
}

export function eligibleReviewer(id: string, home: Home) {
  const person = everyone.find((item) => item.id === id);

  if (person?.kind !== "human") return false;

  const project =
    home.homeKind === "project" ? readableProject(home.homeId) : undefined;

  const role = person.roles[project?.initiativeId ?? home.homeId];

  return (
    person.isAdmin ||
    accessMode() === "organisation" ||
    role === "owner" ||
    role === "contributor" ||
    Boolean(project && person.contributingProjectKeys?.includes(project.key))
  );
}

export function savePolicy(home: Home, input: Input) {
  const { homeId, homeKind } = home;
  const policy = policyFor(homeKind, homeId);

  if (!policy) return missing();

  if (!policy.canManage)
    return problem(403, "Only home managers can set the review policy.");

  if (input["version"] !== policy.version) return stale(policy.version);
  const { mode, reviewerIds = [] } = input;

  if (
    (mode !== "off" && mode !== "home-managers" && mode !== "named") ||
    !Array.isArray(reviewerIds) ||
    !reviewerIds.every(
      (id): id is string =>
        typeof id === "string" && eligibleReviewer(id, home),
    ) ||
    reviewerIds.length > 100 ||
    new Set(reviewerIds).size !== reviewerIds.length ||
    (mode === "named") !== reviewerIds.length > 0
  )
    return invalid();

  policies.set(homeId, { mode, version: policy.version + 1, reviewerIds });

  for (const [id, stored] of drafts)
    if (stored.homeId === homeId && stored.kind === homeKind) drafts.delete(id);

  return HttpResponse.json(policyFor(homeKind, homeId));
}

export function stateFor(id: string) {
  const found = readableSavedDocument(id);

  if (!found) return;
  const { document, home } = found;
  const policy = policyFor(home.kind, home.id);

  if (!policy) return;
  const stored = drafts.get(id);

  const draft =
    stored?.kind === home.kind && stored.homeId === home.id
      ? stored.draft
      : null;

  const canEdit = policy.mode !== "off" && !document.archivedAt;
  const actor = signedInPerson().id;

  const canReview =
    canEdit &&
    draft?.status === "in-review" &&
    draft.authorId !== actor &&
    draft.requesterId !== actor &&
    draft.baseVersion === document.version &&
    (policy.mode === "named"
      ? policy.reviewerIds.includes(actor)
      : policy.canManage);

  return {
    document,
    state: { policy, draft, canEdit, canReview } satisfies ReviewState,
  };
}

export function needsReview(id: string) {
  return stateFor(id)?.state.canEdit === true;
}

export function saved(id: string, draft: ReviewDraft) {
  const found = readableSavedDocument(id);

  if (!found) return missing();
  drafts.set(id, { homeId: found.home.id, kind: found.home.kind, draft });
  numbers.set(id, draft.number);

  if (draft.status === "approved")
    emitLive({
      event: "documentChanged",
      data: {
        documentId: id,
        commentId: null,
        action: "revision.created",
        actorType: signedInPerson().kind,
      },
    });

  return HttpResponse.json(stateFor(id)?.state);
}
