import { Effect, Schema } from "effect";
import { onBackend } from "./db/selected";
import { type Member } from "./identity";
import { Version } from "./initiative-contract";
import { IssueDetail } from "./issue-contract";
import { detailFrom } from "./issues";
import { planMoveWith } from "./stores/move-planning/policy";
import { movePlanningPostgres } from "./stores/move-planning/postgres";
import { previewMoveSqlite } from "./stores/move-planning/sqlite";
import { moveIssueWith } from "./stores/move-writes/policy";
import { moveWritesPostgres } from "./stores/move-writes/postgres";
import { moveIssueSqlite } from "./stores/move-writes/sqlite";
import { Name, Ref, Uuid } from "./validation";

const MoveToken = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u));
const MoveProject = Schema.Struct({ id: Uuid, key: Ref, name: Name });
const MoveItem = Schema.Struct({
  id: Uuid,
  version: Version,
  oldIdentifier: Ref,
  newIdentifier: Ref,
  stateId: Uuid,
  stateName: Name,
  cycleCleared: Schema.Boolean,
  milestoneCleared: Schema.Boolean,
  estimateCleared: Schema.Boolean,
  parentDetached: Schema.Boolean,
  archived: Schema.Boolean,
}).annotate({ identifier: "IssueMoveItem" });

export const MoveQuery = Schema.Struct({ destinationProjectId: Uuid, version: Version });
export const MoveRequest = Schema.Struct({ ...MoveQuery.fields, token: MoveToken });
export const MovePreview = Schema.Struct({
  token: MoveToken,
  source: MoveProject,
  destination: MoveProject,
  issues: Schema.Array(MoveItem),
});
export const MoveResult = Schema.Struct({ issue: IssueDetail, moved: Schema.Array(MoveItem) });

export const previewMove = (member: Member, reference: string, input: typeof MoveQuery.Type) =>
  onBackend({
    postgres: (db) =>
      db.transaction(
        (tx) => planMoveWith(movePlanningPostgres(tx), member, reference, input, false),
        {
          isolationLevel: "repeatable read",
          accessMode: "read only",
        },
      ),
    sqlite: (db) => previewMoveSqlite(db, member, reference, input),
  });

export const moveIssue = (member: Member, reference: string, input: typeof MoveRequest.Type) =>
  onBackend({
    postgres: (db) =>
      db.transaction((tx) =>
        Effect.gen(function* () {
          const moved = yield* moveIssueWith(
            moveWritesPostgres(tx, member),
            member,
            reference,
            input,
          );
          return { issue: yield* detailFrom(tx, member, moved.id), moved: moved.moved };
        }),
      ),
    sqlite: (db, publish) => moveIssueSqlite(db, publish, member, reference, input),
  });
