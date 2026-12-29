import { Effect, Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup, type HttpApiBuilder } from "effect/http-api";
import { onBackend } from "./db/selected";
import { sqliteReadSnapshot } from "./db/sqlite";
import { CurrentMember, type Member } from "./identity";
import { Version } from "./initiative-contract";
import { BearerAuth, handleDb, ValidationErrors, versionedApi } from "./middleware";
import { lockInitiativeWrites } from "./organisation-lock";
import { endpointErrors } from "./problems";
import type { DraftAction, DraftTarget } from "./stores/document-drafts/contract";
import { runDraftAction } from "./stores/document-drafts/policy";
import { draftQueries } from "./stores/document-drafts/queries";
import { postgresInitiativeAuthorisation } from "./stores/initiative-access/postgres";
import { sqliteInitiativeAuthorisation } from "./stores/initiative-access/sqlite";
import { documentWritesPostgres } from "./stores/issue-document-writes/postgres";
import { documentWritesSqlite } from "./stores/issue-document-writes/sqlite";
import { projectDocumentEditsPostgres } from "./stores/documents/postgres";
import { projectDocumentEditsSqlite } from "./stores/documents/sqlite";
import { DocumentContent, Line, Ref, Uuid } from "./validation";

const body = { baseRevision: Version, title: Line(200), content: DocumentContent };
const Draft = Schema.Struct({ ...body, token: Uuid });
const Save = Schema.Struct({
  ...body,
  title: Schema.Trim.pipe(Schema.decodeTo(body.title)),
  token: Schema.optionalKey(Uuid),
});
const Finish = Schema.Struct({ token: Uuid });
const Publish = Schema.Struct({ ...Finish.fields, documentVersion: Schema.optionalKey(Version) });
const State = Schema.Struct({ latestRevision: Version, draft: Schema.NullOr(Draft) });

export function documentDraft(member: Member, target: DraftTarget, action: DraftAction) {
  const readOnly = action.kind === "read";
  return onBackend({
    postgres: (db) =>
      db.transaction(
        (tx) =>
          Effect.gen(function* () {
            // Keep permissions and archive state valid through commit, including private saves.
            // This also serialises competing first saves before a draft row exists.
            if (!readOnly) yield* lockInitiativeWrites(tx, member.organisationId);
            const actor = yield* postgresInitiativeAuthorisation(tx).currentActor(member);
            return yield* runDraftAction(
              {
                drafts: draftQueries(
                  (statement) => tx.execute(statement, "objects"),
                  actor,
                  target.documentId,
                ),
                issues: documentWritesPostgres(tx, actor),
                projects: yield* projectDocumentEditsPostgres(tx, actor),
              },
              actor,
              target,
              action,
            );
          }),
        readOnly ? { isolationLevel: "repeatable read", accessMode: "read only" } : undefined,
      ),
    sqlite: (activity) => {
      const transaction = activity.withIssueActivity((tx, append) =>
        Effect.gen(function* () {
          const actor = yield* sqliteInitiativeAuthorisation(tx).currentActor(member);
          return yield* runDraftAction(
            {
              drafts: draftQueries((statement) => tx.all(statement), actor, target.documentId),
              issues: documentWritesSqlite(tx, actor, append, activity.publishAfterCommit),
              projects: yield* projectDocumentEditsSqlite(
                tx,
                actor,
                append,
                activity.publishAfterCommit,
              ),
            },
            actor,
            target,
            action,
          );
        }),
      );
      return readOnly ? sqliteReadSnapshot(transaction) : transaction;
    },
  });
}

const base = "/projects/:project/document-drafts/:kind/:documentId";
const endpoint = {
  params: { project: Ref, kind: Schema.Literals(["issue", "project"]), documentId: Uuid },
  success: State,
  error: endpointErrors,
};
export const documentDraftGroup = HttpApiGroup.make("documentDrafts")
  .add(
    HttpApiEndpoint.get("readDraft", base, endpoint),
    HttpApiEndpoint.put("saveDraft", base, { ...endpoint, payload: Save }),
    HttpApiEndpoint.post("publishDraft", `${base}/publish`, { ...endpoint, payload: Publish }),
    HttpApiEndpoint.post("discardDraft", `${base}/discard`, { ...endpoint, payload: Finish }),
  )
  .prefix(versionedApi)
  .middleware(BearerAuth)
  .middleware(ValidationErrors);

const run = (target: DraftTarget, action: DraftAction) =>
  handleDb(Effect.flatMap(CurrentMember, (member) => documentDraft(member, target, action)));
export const documentDraftHandlers = (
  handles: HttpApiBuilder.Handlers.FromGroup<typeof documentDraftGroup>,
) =>
  handles
    .handle("readDraft", ({ params }) => run(params, { kind: "read" }))
    .handle("saveDraft", ({ params, payload }) => run(params, { kind: "save", input: payload }))
    .handle("publishDraft", ({ params, payload }) => run(params, { kind: "publish", ...payload }))
    .handle("discardDraft", ({ params, payload }) =>
      run(params, { kind: "discard", token: payload.token }),
    );
