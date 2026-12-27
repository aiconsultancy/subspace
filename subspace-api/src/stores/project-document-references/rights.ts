import { Effect } from "effect";
import { isAdministrator } from "../../identity";
import { isProblem, problem } from "../../problems";
import { requireDocumentHomeWrite } from "./access";
import type {
  DocumentHome,
  DocumentRow,
  ProjectDocumentEdits,
  ProjectDocumentReads,
  ProjectProblem,
  ProjectRow,
  Query,
} from "./contract";

type Defer = <A>(check: Query<A>) => Query<void>;
type Failure = Effect.Error<Query<unknown>>;

const refusedWith =
  (...statuses: readonly number[]) =>
  (error: Failure): error is ProjectProblem =>
    isProblem(error) && statuses.includes(error.status);

/** Holds back a deferred check's 409 for an archived home until every right has been checked. */
function archivedLast<A>(check: (defer: Defer) => Query<A>) {
  return Effect.gen(function* () {
    let archived: ProjectProblem | undefined;
    const result = yield* check((deferred) =>
      deferred.pipe(
        Effect.asVoid,
        Effect.catchIf(refusedWith(409), (refusal) =>
          Effect.sync(() => {
            archived ??= refusal;
          }),
        ),
      ),
    );
    if (archived) return yield* Effect.fail(archived);
    return result;
  });
}

const requireActiveProject = (project: ProjectRow) =>
  project.archivedAt
    ? Effect.fail(problem(409, "Unarchive the project before changing documents."))
    : Effect.void;

function projectManager(reads: ProjectDocumentReads, reference: string, defer: Defer) {
  return Effect.gen(function* () {
    const { project } = yield* reads.project(reference);
    yield* defer(reads.requireProjectWrite(project));
    if (!isAdministrator(reads.actor) && reads.actor.id !== project.leadId)
      return yield* Effect.fail(
        problem(403, "Project documents require the project lead or an organisation admin."),
      );
    yield* defer(requireActiveProject(project));
    return project;
  });
}

function homeManager(tx: ProjectDocumentEdits, home: DocumentHome | null, defer: Defer) {
  return Effect.gen(function* () {
    if (home?.kind === "project") {
      yield* projectManager(tx, home.id, defer);
      return;
    }
    if (home) yield* defer(tx.requireInitiativeWrite(home.id));
    if (isAdministrator(tx.actor) || (home && (yield* tx.ownsInitiative(home.id)))) return;
    return yield* Effect.fail(
      problem(
        403,
        home
          ? "Initiative documents require the initiative owner or an organisation admin."
          : "Documents without a home require an organisation admin.",
      ),
    );
  });
}

/** The project, when the caller may create documents in it and change its links. */
export const requireProjectManager = (reads: ProjectDocumentReads, reference: string) =>
  archivedLast((defer) => projectManager(reads, reference, defer));

/** Whether the caller may create documents in the project and change its links. */
export const managesProject = (reads: ProjectDocumentReads, project: ProjectRow) =>
  requireProjectManager(reads, project.id).pipe(
    Effect.as(true),
    Effect.catchIf(refusedWith(403, 404, 409), () => Effect.succeed(false)),
  );

/** Creating, archiving and moving documents. Null is the place of a document without a home. */
export const requireHomeManager = (
  tx: ProjectDocumentEdits,
  homes: readonly (DocumentHome | null)[],
) =>
  archivedLast((defer) =>
    Effect.forEach(homes, (home) => homeManager(tx, home, defer), { discard: true }),
  );

/** Changing a document's title, text or type, in its home or in every legacy source. */
export const requireDocumentEditor = (reads: ProjectDocumentReads, document: DocumentRow) =>
  archivedLast((defer) =>
    requireDocumentHomeWrite(document, {
      project: (id) =>
        Effect.gen(function* () {
          const { project } = yield* reads.project(id);
          yield* defer(reads.requireProjectWrite(project));
          yield* defer(requireActiveProject(project));
        }),
      initiative: (id) => defer(reads.requireInitiativeWrite(id)),
    }),
  );
