import { Effect, Schema } from "effect";
import { Database } from "../db";
import { onBackend } from "../db/selected";
import type { Member } from "../identity";
import { Version } from "../initiative-contract";
import { byKey, page } from "../paging";
import { problem } from "../problems";
import type {
  ChangeDocumentType,
  DocumentType,
  DocumentTypeLookup,
  DocumentTypeStore,
} from "../stores/document-types/contract";
import {
  documentTypeStorePostgres,
  lookupDocumentTypePostgres,
} from "../stores/document-types/postgres";
import { documentTypeStoreSqlite } from "../stores/document-types/sqlite";
import { waitingForInitiative } from "../stores/initiative-access/policy";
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

export function listTypesWith(
  store: DocumentTypeStore,
  member: Member,
  query: typeof TypeQuery.Type,
) {
  return Effect.gen(function* () {
    if ((yield* store.scope(member))?.waiting) return yield* Effect.fail(waitingForInitiative());
    const rows = yield* store.list(member.organisationId, Boolean(query.includeRetired));
    const key = (row: DocumentType) => `${row.name.toLowerCase()}:${row.id}`;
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

export const listTypes = (member: Member, query: typeof TypeQuery.Type) =>
  onBackend({
    postgres: (db) => listTypesWith(documentTypeStorePostgres(db), member, query),
    sqlite: ({ db }) => listTypesWith(documentTypeStoreSqlite(db), member, query),
  });

type Db = (typeof Database)["Service"];

export function readTypeWith(
  lookup: DocumentTypeLookup,
  member: Member,
  id: string,
  refusal: () => ReturnType<typeof problem<400 | 404>> = () =>
    problem(404, "Active document type not found."),
) {
  return Effect.gen(function* () {
    const row = yield* lookup(member.organisationId, id);
    if (!row?.isActive) return yield* Effect.fail(refusal());
    return row;
  });
}

export const readType = (db: Db, member: Member, id: string) =>
  readTypeWith(lookupDocumentTypePostgres(db), member, id);

export function writeTypeWith(
  store: DocumentTypeStore,
  member: Member,
  change: ChangeDocumentType,
) {
  return Effect.gen(function* () {
    if (!canManage(member))
      return yield* Effect.fail(problem(403, "Document types require an organisation admin."));
    const org = member.organisationId;
    return yield* store.transaction(
      (tx) =>
        Effect.gen(function* () {
          yield* tx.requireScopedAdmin(member);
          if ("id" in change) {
            const { id, input } = change;
            const row = yield* tx.find(org, id);
            if (!row) return yield* Effect.fail(problem(404, "Document type not found."));
            if (row.version !== input.version) {
              return yield* Effect.fail(
                problem(409, "The document type version is stale.", row.version),
              );
            }
            if (input.name !== undefined && (yield* tx.nameTaken(org, input.name, id)))
              return yield* Effect.fail(
                problem(409, "A document type with this name already exists."),
              );
            const saved = yield* tx.update(org, id, {
              name: input.name,
              isActive: input.isActive,
              version: input.version + 1,
            });
            if (!saved) return yield* Effect.fail(problem(404, "Document type not found."));
            return saved;
          }
          if (yield* tx.nameTaken(org, change.name))
            return yield* Effect.fail(
              problem(409, "A document type with this name already exists."),
            );
          const created = yield* tx.create(org, change.name);
          if (!created)
            return yield* Effect.fail(problem(500, "The document type could not be created."));
          return created;
        }),
      org,
    );
  });
}

export const writeType = (member: Member, change: ChangeDocumentType) =>
  onBackend({
    postgres: (db) => writeTypeWith(documentTypeStorePostgres(db), member, change),
    sqlite: ({ db }) => writeTypeWith(documentTypeStoreSqlite(db), member, change),
  });
