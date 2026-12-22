import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import type { Effect } from "effect";

export type DraftTarget = { project: string; kind: "issue" | "project"; documentId: string };
export type Draft = { token: string; baseRevision: number; title: string; content: string };
export type DraftAction =
  | { kind: "read" }
  | { kind: "save"; input: Omit<Draft, "token"> & { token?: string } }
  | { kind: "discard" | "publish"; token: string };

type Query<A> = Effect.Effect<A, EffectDrizzleQueryError>;

export type DraftStore = {
  read: () => Query<Draft | undefined>;
  save: (draft: Draft) => Query<unknown>;
  discard: () => Query<unknown>;
  advanceProjectDocument: (base: number, version: number) => Query<number | undefined>;
  appendProjectRevision: (number: number, draft: Draft) => Query<unknown>;
};
