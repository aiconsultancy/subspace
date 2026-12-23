import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import { Effect } from "effect";
import { isAdministrator, type Member } from "../../identity";
import { byKey, page } from "../../paging";
import { problem } from "../../problems";
import type { LabelInput, LabelList } from "../../projects";
import type { labels } from "../../schema";
import type { AuditFields } from "../audit/contract";

type Row = typeof labels.$inferSelect;
type Input = typeof LabelInput.Type;
export type LabelQuery = typeof LabelList.Type;
type Query<A> = Effect.Effect<A, EffectDrizzleQueryError>;

export type LabelInventory = {
  readonly list: (
    organisationId: string,
    state: Row["state"] | undefined,
    q?: string,
  ) => Query<Row[]>;
  readonly create: (organisationId: string, fields: Input) => Query<Row | undefined>;
};

export type LabelChanges = {
  /** Requires a human organisation administrator while the organisation is scoped by initiative. */
  readonly requireAdmin: (
    member: Member,
  ) => Effect.Effect<void, EffectDrizzleQueryError | ReturnType<typeof problem>>;
  readonly find: (organisationId: string, id: string) => Query<Row | undefined>;
  readonly hasFrontendPolicy: (organisationId: string) => Query<boolean>;
  readonly nameTaken: (organisationId: string, id: string, name: string) => Query<boolean>;
  readonly save: (organisationId: string, id: string, input: Input) => Query<Row | undefined>;
  readonly audit: (member: Member, fields: AuditFields) => Query<unknown>;
};

const nameTaken = () => problem(409, "A label already uses that name.");

export function listLabelsWith(store: LabelInventory, member: Member, query: LabelQuery) {
  return Effect.gen(function* () {
    const state = query.state ?? (query.includeArchived ? undefined : "active");
    const rows = yield* store.list(member.organisationId, state, query.q);
    const key = (row: Row) => `${row.name.toLowerCase()}:${row.id}`;
    return yield* page(
      rows.sort(byKey(key)),
      {
        org: member.organisationId,
        labels: state === undefined,
        archivedOnly: state === "archived" || undefined,
        q: query.q,
      },
      key,
      query.limit,
      query.cursor,
    );
  });
}

export function createLabelWith(store: LabelInventory, member: Member, input: Input) {
  return Effect.gen(function* () {
    const row = yield* store.create(member.organisationId, input);
    if (!row) return yield* Effect.fail(nameTaken());
    return row;
  });
}

/** Run with a native store bound to the caller's write transaction. */
export function changeLabelWith(store: LabelChanges, member: Member, id: string, input: Input) {
  return Effect.gen(function* () {
    const org = member.organisationId;
    yield* store.requireAdmin(member);
    const before = yield* store.find(org, id);
    if (!before) return yield* Effect.fail(problem(404, "Label not found."));
    if (
      !isAdministrator(member) &&
      (before.name.toLowerCase() === "frontend") !== (input.name.toLowerCase() === "frontend") &&
      (yield* store.hasFrontendPolicy(org))
    )
      return yield* Effect.fail(
        problem(403, "Ask an organisation administrator to rename the frontend label."),
      );
    if (yield* store.nameTaken(org, id, input.name)) return yield* Effect.fail(nameTaken());
    const label = yield* store.save(org, id, input);
    yield* store.audit(member, {
      action: "labelUpdated",
      entityType: "Label",
      entityId: id,
      summary: "Changed an issue label.",
      changes: { state: label?.state },
    });
    return label!;
  });
}
