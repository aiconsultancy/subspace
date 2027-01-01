import { Effect } from "effect";
import { type Member } from "../../identity";
import { person } from "../../projects";
import { problem } from "../../problems";
import { dateTime, dateTimeOrNull } from "../../validation";
import { issueActivityInput } from "../issue-activity/activity";
import type { ScopedUser } from "../issue-scope/contract";
import { readableIssue, recordIssueActivity, writableIssue } from "../issue-scope/policy";
import type { TodoReadStore, TodoRow, TodoStore } from "./contract";

export const todoMaximum = 200;

export type TodoAdd = {
  readonly text?: string | undefined;
  readonly items?: readonly { readonly text: string }[] | undefined;
};

/** A todo edit, or a deletion, which only needs the version. */
export type TodoEdit = {
  readonly version: number;
  readonly text?: string | undefined;
  readonly done?: boolean | undefined;
};

export const todoPage = <T>(items: readonly T[]) => ({ items, nextCursor: null });

export function todoItemDtos(rows: readonly TodoRow[], profiles: readonly ScopedUser[]) {
  const byId = new Map(profiles.map((row) => [row.id, row]));
  return rows.map((row) => ({
    id: row.id,
    issueId: row.issueId,
    position: row.position,
    text: row.text,
    done: row.doneAt !== null,
    doneAt: dateTimeOrNull(row.doneAt),
    createdBy: person(byId.get(row.createdById))!,
    updatedBy: row.updatedById ? person(byId.get(row.updatedById)) : null,
    doneBy: row.doneById ? person(byId.get(row.doneById)) : null,
    relayedCrew: row.relayedCrew,
    updatedRelayedCrew: row.updatedRelayedCrew,
    version: row.version,
    createdAt: dateTime(row.createdAt),
    updatedAt: dateTime(row.updatedAt),
  }));
}

export function todoDtosWith(
  store: Pick<TodoReadStore, "profiles">,
  organisationId: string,
  rows: readonly TodoRow[],
) {
  return Effect.gen(function* () {
    if (!rows.length) return [];
    const ids = [
      ...new Set(
        rows
          .flatMap((row) => [row.createdById, row.updatedById, row.doneById])
          .filter((id): id is string => id != null),
      ),
    ];
    return todoItemDtos(rows, yield* store.profiles(organisationId, ids));
  });
}

/** The issue a todo change applies to, under the write lock. */
const todoIssue = (store: TodoStore, member: Member, reference: string) =>
  writableIssue(store, member, reference, "todos");

export function listTodos(store: TodoReadStore, member: Member, reference: string) {
  return Effect.gen(function* () {
    const { organisationId } = member;
    const { issue } = yield* readableIssue(store, member, reference);
    const rows = yield* store.rows(organisationId, issue.id);
    return todoPage(yield* todoDtosWith(store, organisationId, rows));
  });
}

export function addTodos(store: TodoStore, member: Member, reference: string, input: TodoAdd) {
  return Effect.gen(function* () {
    const { organisationId } = member;
    if ((input.text === undefined) === (input.items === undefined)) {
      return yield* Effect.fail(problem(400, "Supply a single text or an items list."));
    }
    const entries = input.items ?? [{ text: input.text! }];
    const issue = yield* todoIssue(store, member, reference);
    const rows = yield* store.rows(organisationId, issue.id);
    if (rows.length + entries.length > todoMaximum)
      return yield* Effect.fail(problem(409, "An issue can have at most 200 todos."));
    const position = (rows.at(-1)?.position ?? -1) + 1;
    const saved = (yield* store.insert(
      organisationId,
      issue.id,
      member.id,
      entries.map(({ text }, index) => ({
        text,
        position: position + index,
        relayedCrew: member.relayedCrew ?? null,
      })),
    )).toSorted((left, right) => left.position - right.position);
    if (saved.length) {
      yield* store.touchIssue(organisationId, issue.id);
      yield* store.recordActivities(
        saved.map((row) =>
          issueActivityInput(member, issue.id, "item.created", { todoId: row.id }),
        ),
      );
    }
    return todoPage(yield* todoDtosWith(store, organisationId, saved));
  });
}

export function editTodo(
  store: TodoStore,
  member: Member,
  reference: string,
  todoId: string,
  input: TodoEdit,
  remove = false,
) {
  return Effect.gen(function* () {
    const { organisationId } = member;
    const issue = yield* todoIssue(store, member, reference);
    const row = yield* store.row(organisationId, issue.id, todoId);
    if (!row) return yield* Effect.fail(problem(404, "Todo not found."));
    if (input.version !== row.version)
      return yield* Effect.fail(problem(409, "The todo version is stale.", row.version));
    if (remove) {
      yield* store.remove(organisationId, issue.id, row.id);
      yield* recordIssueActivity(store, member, issue.id, "item.removed", { todoId: row.id });
      return (yield* todoDtosWith(store, organisationId, [row]))[0]!;
    }
    const { text, done } = input;
    if (text === undefined && done === undefined)
      return yield* Effect.fail(problem(400, "Supply todo text or completion status."));
    const changedDone = done !== undefined && done !== (row.doneAt !== null);
    if ((text === undefined || text === row.text) && !changedDone)
      return (yield* todoDtosWith(store, organisationId, [row]))[0]!;
    const updated = yield* store.update(organisationId, issue.id, todoId, {
      version: row.version + 1,
      updatedById: member.id,
      updatedRelayedCrew: member.relayedCrew ?? null,
      text,
      completion: changedDone
        ? { doneAt: done ? new Date() : null, doneById: done ? member.id : null }
        : undefined,
    });
    if (!updated) return yield* Effect.fail(problem(404, "Todo not found."));
    yield* recordIssueActivity(
      store,
      member,
      issue.id,
      changedDone ? (done ? "item.completed" : "item.reopened") : "item.edited",
      { todoId: row.id },
    );
    return (yield* todoDtosWith(store, organisationId, [updated]))[0]!;
  });
}

export function reorderTodos(
  store: TodoStore,
  member: Member,
  reference: string,
  requested: readonly string[],
) {
  return Effect.gen(function* () {
    const { organisationId } = member;
    const issue = yield* todoIssue(store, member, reference);
    const rows = yield* store.rows(organisationId, issue.id);
    const old = new Map(rows.map((row) => [row.id, row.position]));
    if (
      requested.length !== rows.length ||
      new Set(requested).size !== rows.length ||
      requested.some((id) => !old.has(id))
    ) {
      return yield* Effect.fail(problem(400, "Supply every todo ID exactly once."));
    }
    if (requested.every((id, index) => rows[index]?.id === id))
      return todoPage(yield* todoDtosWith(store, organisationId, rows));
    // Move all occupied positions out of the way in this transaction, then
    // install the new order while retaining versions for unchanged positions.
    yield* store.shiftPositions(organisationId, issue.id);
    yield* store.place(
      organisationId,
      issue.id,
      requested.map((todoId, position) => ({
        todoId,
        position,
        moved: old.get(todoId) !== position,
      })),
      member,
    );
    yield* recordIssueActivity(store, member, issue.id, "item.moved", { todoIds: [...requested] });
    const ordered = yield* store.rows(organisationId, issue.id);
    return todoPage(yield* todoDtosWith(store, organisationId, ordered));
  });
}
