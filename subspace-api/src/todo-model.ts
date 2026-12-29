import { Schema } from "effect";
import { RelayedCrew } from "./crew";
import { type Database } from "./db";
import { type Member } from "./identity";
import { Version } from "./initiative-contract";
import { Person } from "./projects";
import { postgresTodoStore } from "./stores/todos/postgres";
import { type TodoRow } from "./stores/todos/contract";
import { todoDtosWith } from "./stores/todos/policy";
import { Line, Timestamp, Uuid } from "./validation";

export const TodoText = Line(2000);

export const Todo = Schema.Struct({
  id: Uuid,
  issueId: Uuid,
  position: Schema.Int,
  text: TodoText,
  done: Schema.Boolean,
  doneAt: Schema.NullOr(Timestamp),
  createdBy: Person,
  updatedBy: Schema.NullOr(Person),
  doneBy: Schema.NullOr(Person),
  relayedCrew: Schema.NullOr(RelayedCrew),
  updatedRelayedCrew: Schema.NullOr(RelayedCrew),
  version: Version,
  createdAt: Timestamp,
  updatedAt: Timestamp,
}).annotate({ identifier: "IssueTodo" });

export const todoRows = (db: (typeof Database)["Service"], member: Member, issueId: string) =>
  postgresTodoStore(db).rows(member.organisationId, issueId);

export function todoDtos(
  db: (typeof Database)["Service"],
  member: Member,
  rows: readonly TodoRow[],
) {
  return todoDtosWith(postgresTodoStore(db), member.organisationId, rows);
}
