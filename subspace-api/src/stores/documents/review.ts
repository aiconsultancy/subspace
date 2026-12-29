import { Effect } from "effect";
import type {
  DecideReview,
  RequestReview,
  ReviewPolicy,
  ReviewState,
  SaveReviewDraft,
  SetReviewPolicy,
} from "../../core-documents/review";
import type { Member } from "../../identity";
import { isProblem, problem } from "../../problems";
import { unixLines } from "../../validation";
import { documentHome } from "./access";
import { publishStoredDocument, requireVersion } from "./changes";
import type {
  DocumentHome,
  DocumentRow,
  ProjectDocumentEdits,
  ProjectDocumentStore,
  ProjectProblem,
  Query,
} from "./contract";
import { currentRevision, requireDocument } from "./documents";
import { locatePassage } from "./review-passage";
import { requireDocumentEditor, requireHomeManager } from "./rights";
import { requireRevision } from "./summaries";

export { reviewRequired } from "./review-queries";

type Tx = ProjectDocumentEdits;
type Policy = typeof ReviewPolicy.Type;
type State = typeof ReviewState.Type;
const maxVersion = 2147483647;
const stale = () =>
  problem(409, "The document, review policy or draft changed. Reload the review.");
const missing = () => problem(404, "Document review not found.");
const normalise = ({ kind, id }: DocumentHome) => ({ kind, id: id.toLowerCase() });

const denied = (error: Effect.Error<Query<unknown>>): error is ProjectProblem =>
  isProblem(error) && [403, 404, 409].includes(error.status);

function policyFor(tx: Tx, home: DocumentHome): Query<Policy> {
  return Effect.gen(function* () {
    const canManage =
      !tx.actor.agentRank &&
      (yield* requireHomeManager(tx, [home]).pipe(
        Effect.as(true),
        Effect.catchIf(denied, () => Effect.succeed(false)),
      ));
    return { ...(yield* tx.reviewPolicy(home)), canManage };
  });
}

export function reviewPolicyWith(
  store: ProjectDocumentStore,
  member: Member,
  target: DocumentHome,
) {
  const home = normalise(target);
  return store.transaction(member, (tx) =>
    Effect.gen(function* () {
      const check =
        home.kind === "project"
          ? Effect.flatMap(tx.project(home.id), ({ project }) => tx.requireProjectWrite(project))
          : tx.requireInitiativeWrite(home.id);
      yield* check.pipe(Effect.catchIf(denied, () => Effect.fail(missing())));
      return yield* policyFor(tx, home);
    }),
  );
}

export function setReviewPolicyWith(
  store: ProjectDocumentStore,
  member: Member,
  target: DocumentHome,
  input: typeof SetReviewPolicy.Type,
) {
  const home = normalise(target);
  return store.transaction(member, (tx) =>
    Effect.gen(function* () {
      yield* requireHomeManager(tx, [home]);
      if (tx.actor.agentRank)
        return yield* Effect.fail(problem(403, "Only a person can manage document reviews."));
      const current = yield* tx.reviewPolicy(home);
      if (current.version !== input.version || current.version === maxVersion)
        return yield* Effect.fail(stale());
      const reviewerIds = (input.reviewerIds ?? []).map((id) => id.toLowerCase());
      if (input.mode === "named") {
        const people = yield* tx.people(reviewerIds);
        const project = home.kind === "project" ? (yield* tx.project(home.id)).project : undefined;
        if (
          !reviewerIds.length ||
          people.length !== reviewerIds.length ||
          people.some((person) => !person.active || person.agentRank) ||
          !(yield* tx.eligibleReviewers(people, home, project))
        )
          return yield* Effect.fail(
            problem(400, "Choose distinct people who can edit documents in this home."),
          );
      } else if (reviewerIds.length) {
        return yield* Effect.fail(problem(400, "Only a named review policy accepts reviewers."));
      }
      if (
        current.mode === input.mode &&
        current.reviewerIds.length === reviewerIds.length &&
        reviewerIds.every((id) => current.reviewerIds.includes(id))
      )
        return { ...current, canManage: true };
      const policy = { version: current.version + 1, mode: input.mode, reviewerIds };
      yield* tx.setReviewPolicy(home, policy);
      return { ...policy, canManage: true };
    }),
  );
}

/** The document, its current home and its newest draft are read together under the write lock. */
function context(tx: Tx, document: DocumentRow) {
  return Effect.gen(function* () {
    yield* requireDocumentEditor(tx, document).pipe(
      Effect.catchIf(denied, () => Effect.fail(missing())),
    );
    const home = documentHome(document);
    if (!home) return yield* Effect.fail(missing());
    const policy = yield* policyFor(tx, home);
    const latest = yield* tx.latestReviewDraft(document.id);
    // Never carry unpublished content to a new home or a different review audience.
    const snapshot =
      latest?.draft &&
      latest.homeKind === home.kind &&
      latest.homeId === home.id &&
      latest.policyVersion === policy.version
        ? latest
        : undefined;
    const draft = snapshot?.draft ?? null;
    const canEdit = policy.mode !== "off" && !document.archivedAt;
    const canReview =
      canEdit &&
      !tx.actor.agentRank &&
      draft?.status === "in-review" &&
      draft.baseVersion === document.version &&
      draft.authorId !== tx.actor.id &&
      draft.requesterId !== tx.actor.id &&
      (policy.mode === "named" ? policy.reviewerIds.includes(tx.actor.id) : policy.canManage);
    const state: State = { policy, draft, canEdit, canReview };
    return { home, document, snapshot, state, lastNumber: latest?.number ?? 0 };
  });
}

function readReview(tx: Tx, id: string) {
  return Effect.flatMap(requireDocument(tx, id), ({ document }) => context(tx, document));
}

const stateFor = (tx: Tx, id: string) => Effect.map(readReview(tx, id), ({ state }) => state);

export const reviewStateWith = (store: ProjectDocumentStore, member: Member, id: string) =>
  store.transaction(member, (tx) => stateFor(tx, id));

type Context = Effect.Success<ReturnType<typeof context>>;
type Text = { title: string; content: string; restoredFromNumber?: number };

function append(tx: Tx, { document, home, state, lastNumber }: Context, text: Text) {
  return Effect.gen(function* () {
    if (!state.canEdit || lastNumber === maxVersion) return yield* Effect.fail(stale());
    const current = yield* currentRevision(tx, document);
    if (current.title === text.title && unixLines(current.content) === unixLines(text.content))
      return yield* Effect.fail(problem(400, "This is already the published text."));
    yield* tx.insertReviewDraft(document, home, state.policy.version, lastNumber + 1, text);
    yield* tx.follow(document.id);
    return lastNumber + 1;
  });
}

/** Receipts survive a policy change or a replacement draft. Only report an
 * actionable request in the same home against the current published version. */
export function pendingImport(tx: Tx, document: DocumentRow, number: number) {
  return Effect.map(context(tx, document), ({ state: { draft } }) =>
    draft?.number === number &&
    draft.baseVersion === document.version &&
    (draft.status === "draft" || draft.status === "in-review")
      ? number
      : null,
  );
}

/** An import has no last-seen draft number. Never overwrite another editor's work or an open request. */
export function queueImportedDraft(tx: Tx, document: DocumentRow, text: Text): Query<number> {
  return Effect.gen(function* () {
    const review = yield* context(tx, document);
    const { draft, canEdit } = review.state;
    if (!canEdit) return yield* Effect.fail(stale());
    if (draft && draft.status !== "approved") {
      if (
        draft.status !== "changes-requested" &&
        draft.baseVersion === document.version &&
        draft.title === text.title &&
        draft.content === text.content
      )
        return draft.number;
      if (draft.authorId !== tx.actor.id || draft.status === "in-review")
        return yield* Effect.fail(
          problem(409, "Resolve the current document draft before importing."),
        );
    }
    return yield* append(tx, review, text);
  });
}

export function saveReviewDraftWith(
  store: ProjectDocumentStore,
  member: Member,
  id: string,
  input: typeof SaveReviewDraft.Type,
) {
  return store.transaction(member, (tx) =>
    Effect.gen(function* () {
      const review = yield* readReview(tx, id);
      const { document, state } = review;
      yield* requireVersion(document, input.version);
      if ((state.draft?.number ?? 0) !== input.draftNumber) return yield* Effect.fail(stale());
      if (input.restoreFromRevisionId !== undefined) {
        const { number, title, content } = yield* requireRevision(
          tx.revision(document.id, { id: input.restoreFromRevisionId.toLowerCase() }),
        );
        yield* append(tx, review, { title, content, restoredFromNumber: number });
      } else {
        yield* append(tx, review, { title: input.title, content: input.content });
      }
      return yield* stateFor(tx, id);
    }),
  );
}

function currentDraft(tx: Tx, id: string, number: number, status: "draft" | "in-review") {
  return Effect.gen(function* () {
    const { document, state, snapshot } = yield* readReview(tx, id);
    const draft = snapshot?.draft;
    if (
      !state.canEdit ||
      !draft ||
      draft.number !== number ||
      draft.status !== status ||
      draft.baseVersion !== document.version ||
      draft.baseRevisionNumber !== document.revisionNumber
    )
      return yield* Effect.fail(stale());
    return {
      document,
      draft,
      canReview: state.canReview,
      restoredFromNumber: snapshot.restoredFromNumber,
    };
  });
}

export function requestReviewWith(
  store: ProjectDocumentStore,
  member: Member,
  id: string,
  input: typeof RequestReview.Type,
) {
  return store.transaction(member, (tx) =>
    Effect.gen(function* () {
      const { document, draft } = yield* currentDraft(tx, id, input.draftNumber, "draft");
      yield* tx.submitReview(document.id, draft.number);
      return yield* stateFor(tx, id);
    }),
  );
}

export function decideReviewWith(
  store: ProjectDocumentStore,
  member: Member,
  id: string,
  input: typeof DecideReview.Type,
) {
  return store.transaction(member, (tx) =>
    Effect.gen(function* () {
      const { document, draft, canReview, restoredFromNumber } = yield* currentDraft(
        tx,
        id,
        input.draftNumber,
        "in-review",
      );
      if (!canReview)
        return yield* Effect.fail(
          problem(403, "This draft requires a different authorised reviewer."),
        );
      const approved = input.decision === "approve";
      const feedback = input.feedback?.trim() || null;
      if (!approved && !feedback)
        return yield* Effect.fail(problem(400, "Describe the changes you are requesting."));
      const passage = input.passage ? yield* locatePassage(draft.content, input.passage) : null;
      if (approved) {
        yield* publishStoredDocument(tx, document, {
          text: {
            title: draft.title,
            content: draft.content,
            authorId: draft.authorId,
            restoredFromNumber: restoredFromNumber ?? undefined,
          },
        });
      }
      yield* tx.recordReview(document.id, draft.number, {
        feedback,
        passage,
        publishedRevisionNumber: approved ? document.revisionNumber + 1 : null,
      });
      return yield* stateFor(tx, id);
    }),
  );
}
