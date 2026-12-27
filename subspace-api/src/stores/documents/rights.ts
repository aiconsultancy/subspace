import { requireIssueActive, requireIssueVersion } from "../issue-edits/versioned";
import { Effect } from "effect";
import { isAdministrator } from "../../identity";
import { isProblem, problem } from "../../problems";
import { documentHome } from "./access";
import { isUuid } from "../../validation";
import type {
  DocumentHome,
  DocumentRow,
  ProjectDocumentEdits,
  ProjectDocumentReads,
  ProjectProblem,
  ProjectRow,
  ReferenceHost,
  ReferenceKind,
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

export function referenceHost(
  reads: ProjectDocumentReads,
  kind: ReferenceKind,
  reference: string,
): Query<ReferenceHost> {
  switch (kind) {
    case "project":
      return Effect.map(reads.project(reference), ({ project }) => ({ kind, row: project }));
    case "issue":
      return Effect.map(reads.issue(reference), ({ issue, project }) => ({
        kind,
        row: issue,
        project,
      }));
  }
}

export function requireReferenceWrite(reads: ProjectDocumentReads, host: ReferenceHost) {
  switch (host.kind) {
    case "project":
      return requireManager(reads, host.row);
    case "issue":
      return Effect.andThen(
        reads.requireProjectWrite(host.project),
        requireIssueActive(host.row, host.project),
      );
  }
}

export const canChangeReferences = (reads: ProjectDocumentReads, host: ReferenceHost) =>
  requireReferenceWrite(reads, host).pipe(
    Effect.as(true),
    Effect.catchIf(refusedWith(403, 404, 409), () => Effect.succeed(false)),
  );

export const managesProject = (reads: ProjectDocumentReads, project: ProjectRow) =>
  canChangeReferences(reads, { kind: "project", row: project });

export const requireProjectVersion = (project: ProjectRow, version: number) =>
  project.version === version
    ? Effect.void
    : Effect.fail(problem(409, "The project version is stale.", project.version));

export function requireHostVersion(host: ReferenceHost, version: number) {
  switch (host.kind) {
    case "project":
      return requireProjectVersion(host.row, version);
    case "issue":
      return requireIssueVersion(host.row, version);
  }
}

const requireOwner = (tx: ProjectDocumentEdits, initiativeId: string) =>
  Effect.gen(function* () {
    if (isAdministrator(tx.actor) || (yield* tx.ownsInitiative(initiativeId))) return;
    return yield* Effect.fail(
      problem(403, "Initiative documents require the initiative owner or an organisation admin."),
    );
  });

function managesHome(tx: ProjectDocumentEdits, home: DocumentHome | null): Query<unknown> {
  switch (home?.kind) {
    case "project":
      return requireProjectManager(tx, home.id);
    case "initiative":
      return requireAll([tx.requireInitiativeWrite(home.id), requireOwner(tx, home.id)]);
    case undefined:
      return isAdministrator(tx.actor)
        ? Effect.void
        : Effect.fail(problem(403, "Documents without a home require an organisation admin."));
  }
}

/** Creating with a context needs permission in both places. */
export function requireCreationRights(
  tx: ProjectDocumentEdits,
  home: DocumentHome,
  host?: ReferenceHost,
) {
  return requireAll([managesHome(tx, home), ...(host ? [requireReferenceWrite(tx, host)] : [])]);
}

/** Creating, archiving and moving documents. Null is the place of a document without a home. */
export const requireHomeManager = (
  tx: ProjectDocumentEdits,
  homes: readonly (DocumentHome | null)[],
) => requireAll(homes.map((home) => managesHome(tx, home)));

/** Changing a document's title, text or type, in its home or in every legacy source. */
export function requireDocumentEditor(
  reads: ProjectDocumentReads,
  document: DocumentRow,
): Query<unknown> {
  const home = documentHome(document);
  const editProject = (id: string) =>
    Effect.flatMap(reads.project(id), ({ project }) =>
      requireAll([reads.requireProjectWrite(project), requireActiveProject(project)]),
    );
  switch (home?.kind) {
    case "initiative":
      return reads.requireInitiativeWrite(home.id);
    case "project":
      return editProject(home.id);
    case undefined: {
      const projects = document.sourceProjectIds;
      if (!projects.length || !projects.every(isUuid))
        return Effect.fail(
          problem(
            403,
            "An organisation admin must give this document a home before it can change.",
          ),
        );
      return requireAll(projects.map(editProject));
    }
  }
}
