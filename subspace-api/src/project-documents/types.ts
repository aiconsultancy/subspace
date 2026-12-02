import { and, eq, ne, sql } from "drizzle-orm";
import { Effect, Schema } from "effect";
import { Database } from "../db";
import {
  requireScopedAdmin,
  scopedInitiativePolicy,
  waitingForInitiative,
} from "../initiative-policy";
import type { Member } from "../identity";
import { Version } from "../initiative-contract";
import { byKey, page } from "../paging";
import { problem } from "../problems";
import { organisations, projectDocumentTypes as types } from "../schema";
import { Line, PageQuery, pageOf, Uuid } from "../validation";

export const TypeSummary = Schema.Struct({
  id: Uuid,
  name: Line(120),
  isActive: Schema.Boolean,
});
export const TypeRow = Schema.Struct({ ...TypeSummary.fields, version: Version });
export const TypeQuery = Schema.Struct({
  ...PageQuery,
  includeRetired: Schema.optional(Schema.Boolean),
});
export const TypeList = Schema.Struct({
  ...pageOf(TypeRow).fields,
  canManage: Schema.Boolean,
});
const TypeName = Schema.Trim.pipe(Schema.decodeTo(Line(120)));
export const NewType = Schema.Struct({ name: TypeName });
export const EditType = Schema.Struct({
  version: Version,
  name: Schema.optionalKey(TypeName),
  isActive: Schema.optionalKey(Schema.Boolean),
});

function canManage(member: Member) {
  return member.role === "admin" && !member.agentRank;
}

export function listTypes(member: Member, query: typeof TypeQuery.Type) {
  return Effect.gen(function* () {
    const db = yield* Database;
    if ((yield* scopedInitiativePolicy(db, member))?.waiting)
      return yield* Effect.fail(waitingForInitiative());
    const rows = yield* db
      .select()
      .from(types)
      .where(
        and(
          eq(types.organisationId, member.organisationId),
          query.includeRetired ? undefined : eq(types.isActive, true),
        ),
      );
    const key = (row: typeof types.$inferSelect) => `${row.name.toLowerCase()}:${row.id}`;
    const list = yield* page(
      rows.sort(byKey(key)),
      { org: member.organisationId, retired: Boolean(query.includeRetired) },
      key,
      query.limit,
      query.cursor,
    );
    return { ...list, canManage: canManage(member) };
  });
}

type Db = (typeof Database)["Service"];

export function readType(db: Db, member: Member, id: string) {
  return Effect.gen(function* () {
    const [row] = yield* db
      .select()
      .from(types)
      .where(and(eq(types.organisationId, member.organisationId), eq(types.id, id)))
      .for("share");
    if (!row || !row.isActive)
      return yield* Effect.fail(problem(404, "Active document type not found."));
    return row;
  });
}

export function writeType(
  member: Member,
  change: { name: string } | { id: string; input: typeof EditType.Type },
) {
  return Effect.gen(function* () {
    if (!canManage(member))
      return yield* Effect.fail(problem(403, "Document types require an organisation admin."));
    const db = yield* Database;
    return yield* db.transaction((tx) =>
      Effect.gen(function* () {
        yield* tx
          .select({ id: organisations.id })
          .from(organisations)
          .where(eq(organisations.id, member.organisationId))
          .for("no key update");
        yield* requireScopedAdmin(tx, member);
        const target = "id" in change ? change.id : undefined;
        const name = "id" in change ? change.input.name : change.name;
        const scope = and(
          eq(types.organisationId, member.organisationId),
          target ? eq(types.id, target) : undefined,
        );
        const [row] = target ? yield* tx.select().from(types).where(scope) : [];
        if ("id" in change) {
          if (!row) return yield* Effect.fail(problem(404, "Document type not found."));
          if (row.version !== change.input.version) {
            return yield* Effect.fail(
              problem(409, "The document type version is stale.", row.version),
            );
          }
        }
        if (name !== undefined) {
          const [duplicate] = yield* tx
            .select({ id: types.id })
            .from(types)
            .where(
              and(
                eq(types.organisationId, member.organisationId),
                sql`lower(${types.name}) = lower(${name})`,
                target ? ne(types.id, target) : undefined,
              ),
            );
          if (duplicate)
            return yield* Effect.fail(
              problem(409, "A document type with this name already exists."),
            );
        }
        if ("id" in change) {
          const [saved] = yield* tx
            .update(types)
            .set({
              name,
              isActive: change.input.isActive,
              version: change.input.version + 1,
            })
            .where(scope)
            .returning();
          if (!saved) return yield* Effect.fail(problem(404, "Document type not found."));
          return saved;
        }
        const [created] = yield* tx
          .insert(types)
          .values({
            organisationId: member.organisationId,
            name: change.name,
          })
          .returning();
        if (!created)
          return yield* Effect.fail(problem(500, "The document type could not be created."));
        return created;
      }),
    );
  });
}
