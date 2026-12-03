import { Effect, Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "effect/http-api";
import { onBackend } from "./db/selected";
import { CurrentMember, type Member } from "./identity";
import { Version } from "./initiative-contract";
import { BearerAuth, handleDb, ValidationErrors, versionedApi } from "./middleware";
import { endpointErrors } from "./problems";
import { postgresTodoStore } from "./stores/todos/postgres";
import { addTodos, editTodo, listTodos, reorderTodos, todoMaximum } from "./stores/todos/policy";
import {
  addTodosSqlite,
  editTodoSqlite,
  listTodosSqlite,
  reorderTodosSqlite,
} from "./stores/todos/sqlite";
import { Todo } from "./todo-model";
import { Line, pageOf, Ref, Uuid } from "./validation";

const Text = Schema.Trim.pipe(Schema.decodeTo(Line(500)));
export const Add = Schema.Struct({
  text: Schema.optional(Text),
  items: Schema.optional(
    Schema.Array(Schema.Struct({ text: Text })).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(50),
    ),
  ),
});
export const Edit = Schema.Struct({
  version: Version,
  text: Schema.optional(Text),
  done: Schema.optional(Schema.Boolean),
});
const Delete = Schema.Struct({ version: Version });
export const Reorder = Schema.Struct({
  todoIds: Schema.Array(Uuid).check(Schema.isMaxLength(todoMaximum)),
});

export const list = (member: Member, reference: string) =>
  onBackend({
    postgres: (db) => listTodos(postgresTodoStore(db), member, reference),
    sqlite: (db) => listTodosSqlite(db, member, reference),
  });

export const add = (member: Member, reference: string, input: typeof Add.Type) =>
  onBackend({
    postgres: (db) =>
      db.transaction((tx) => addTodos(postgresTodoStore(tx), member, reference, input)),
    sqlite: (db, publish) => addTodosSqlite(db, publish, member, reference, input),
  });

export function edit(
  member: Member,
  reference: string,
  id: string,
  input: typeof Edit.Type | typeof Delete.Type,
  remove = false,
) {
  return onBackend({
    postgres: (db) =>
      db.transaction((tx) => editTodo(postgresTodoStore(tx), member, reference, id, input, remove)),
    sqlite: (db, publish) => editTodoSqlite(db, publish, member, reference, id, input, remove),
  });
}

export const reorder = (member: Member, reference: string, requested: readonly string[]) =>
  onBackend({
    postgres: (db) =>
      db.transaction((tx) => reorderTodos(postgresTodoStore(tx), member, reference, requested)),
    sqlite: (db, publish) => reorderTodosSqlite(db, publish, member, reference, requested),
  });

const params = { reference: Ref };
const todoParams = { ...params, todoId: Uuid };

export const todoGroup = HttpApiGroup.make("todos")
  .add(
    HttpApiEndpoint.get("listTodos", "/issues/:reference/todos", {
      params,
      success: pageOf(Todo),
      error: endpointErrors,
    }),
    HttpApiEndpoint.post("addTodos", "/issues/:reference/todos", {
      params,
      payload: Add,
      success: pageOf(Todo).pipe(HttpApiSchema.status(201)),
      error: endpointErrors,
    }),
    HttpApiEndpoint.patch("editTodo", "/issues/:reference/todos/:todoId", {
      params: todoParams,
      payload: Edit,
      success: Todo,
      error: endpointErrors,
    }),
    HttpApiEndpoint.post("deleteTodo", "/issues/:reference/todos/:todoId/delete", {
      params: todoParams,
      payload: Delete,
      success: Todo,
      error: endpointErrors,
    }),
    HttpApiEndpoint.put("orderTodos", "/issues/:reference/todos/order", {
      params,
      payload: Reorder,
      success: pageOf(Todo),
      error: endpointErrors,
    }),
  )
  .prefix(versionedApi)
  .middleware(BearerAuth)
  .middleware(ValidationErrors);

export const todoHandlers = (
  handlers: import("effect/http-api/HttpApiBuilder").Handlers.FromGroup<typeof todoGroup>,
) =>
  handlers
    .handle("listTodos", ({ params }) =>
      handleDb(Effect.flatMap(CurrentMember, (member) => list(member, params.reference))),
    )
    .handle("addTodos", ({ params, payload }) =>
      handleDb(Effect.flatMap(CurrentMember, (member) => add(member, params.reference, payload))),
    )
    .handle("editTodo", ({ params, payload }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          edit(member, params.reference, params.todoId, payload),
        ),
      ),
    )
    .handle("deleteTodo", ({ params, payload }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          edit(member, params.reference, params.todoId, payload, true),
        ),
      ),
    )
    .handle("orderTodos", ({ params, payload }) =>
      handleDb(
        Effect.flatMap(CurrentMember, (member) =>
          reorder(member, params.reference, payload.todoIds),
        ),
      ),
    );
