import { Effect } from "effect";
import { isAdministrator } from "../../identity";
import { isProblem, problem } from "../../problems";
import { isUuid } from "../../validation";
import type {
  DocumentHome,
  DocumentRow,
  ProjectDocumentEdits,
  ProjectDocumentReads,
  ProjectProblem,
  ProjectRow,
  Query,
} from "./contract";

type Failure = Effect.Error<Query<unknown>>;

const refusedWith =
  (...statuses: readonly number[]) =>
  (error: Failure): error is ProjectProblem =>
    isProblem(error) && statuses.includes(error.status);

/** Makes every check in order. An archived home (409) is refused only when no right is missing. */
const requireAll = (checks: readonly Query<unknown>[]): Query<void> =>
  Effect.gen(function* () {
    let archived: ProjectProblem | undefined;
    for (const check of checks)
      yield* Effect.catchIf(check, refusedWith(409), (refusal) =>
        Effect.sync(() => {
          archived ??= refusal;
        }),
      );
    if (archived) return yield* Effect.fail(archived);
  });

const requireActiveProject = (project: ProjectRow) =>
  project.archivedAt
    ? Effect.fail(problem(409, "Unarchive the project before changing documents."))
    : Effect.void;

const requireLead = (reads: ProjectDocumentReads, project: ProjectRow) =>
  isAdministrator(reads.actor) || reads.actor.id === project.leadId
    ? Effect.void
    : Effect.fail(
        problem(403, "Project documents require the project lead or an organisation admin."),
      );

const requireManager = (reads: ProjectDocumentReads, project: ProjectRow) =>
  requireAll([
    reads.requireProjectWrite(project),
    requireLead(reads, project),
    requireActiveProject(project),
  ]);

/** The project, when the caller may create documents in it and change its links. */
export const requireProjectManager = (reads: ProjectDocumentReads, reference: string) =>
  Effect.flatMap(reads.project(reference), ({ project }) =>
    Effect.as(requireManager(reads, project), project),
  );

/** Whether the caller may create documents in the project and change its links. */
export const managesProject = (reads: ProjectDocumentReads, project: ProjectRow) =>
  requireManager(reads, project).pipe(
    Effect.as(true),
    Effect.catchIf(refusedWith(403, 404, 409), () => Effect.succeed(false)),
  );

const requireOwner = (tx: ProjectDocumentEdits, initiativeId: string) =>
  Effect.gen(function* () {
    if (isAdministrator(tx.actor) || (yield* tx.ownsInitiative(initiativeId))) return;
    return yield* Effect.fail(
      problem(403, "Initiative documents require the initiative owner or an organisation admin."),
    );
  });

function managesHome(tx: ProjectDocumentEdits, home: DocumentHome | null): Query<unknown> {
  if (home?.kind === "project") return requireProjectManager(tx, home.id);
  if (home) return requireAll([tx.requireInitiativeWrite(home.id), requireOwner(tx, home.id)]);
  return isAdministrator(tx.actor)
    ? Effect.void
    : Effect.fail(problem(403, "Documents without a home require an organisation admin."));
}

/** Creating, archiving and moving documents. Null is the place of a document without a home. */
export const requireHomeManager = (
  tx: ProjectDocumentEdits,
  homes: readonly (DocumentHome | null)[],
) => requireAll(homes.map((home) => managesHome(tx, home)));

/** Changing a document's title, text or type, in its home or in every legacy source. */
export function requireDocumentEditor(
  reads: ProjectDocumentReads,
  { homeInitiativeId, homeProjectId, sourceProjectIds }: DocumentRow,
): Query<unknown> {
  if (homeInitiativeId) return reads.requireInitiativeWrite(homeInitiativeId);
  const projects = homeProjectId ? [homeProjectId] : sourceProjectIds;
  if (!projects.length || !projects.every(isUuid))
    return Effect.fail(
      problem(403, "An organisation admin must give this document a home before it can change."),
    );
  return requireAll(
    projects.map((id) =>
      Effect.flatMap(reads.project(id), ({ project }) =>
        requireAll([reads.requireProjectWrite(project), requireActiveProject(project)]),
      ),
    ),
  );
}
