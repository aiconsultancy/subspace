import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import type { Effect } from "effect";
import type { Member } from "../../identity";
import type { InitiativePolicy } from "../initiative-access/policy";
import type { problem } from "../../problems";

export type Evidence = {
  kind: "issue" | "decision" | "pullRequest";
  reference: string;
  title: string;
  state: string;
  occurredAt: string;
};
export type DailyUpdate = {
  initiativeId: string;
  reportDate: string;
  authorId: string;
  body: string;
  publishedAt: Date;
};
type Query<A> = Effect.Effect<A, EffectDrizzleQueryError | ReturnType<typeof problem>>;
export interface DailyUpdateStore {
  lock: (organisationId: string) => Query<void>;
  policy: (member: Member) => Query<InitiativePolicy>;
  registered: (member: Member, fleet: string) => Query<boolean>;
  fleets: (organisationId: string, id: string) => Query<readonly string[]>;
  list: (member: Member, id: string, query: ListQuery) => Query<readonly DailyUpdate[]>;
  previous: (member: Member, id: string, date: string) => Query<DailyUpdate | undefined>;
  names: (member: Member, ids: readonly string[]) => Query<readonly { id: string; name: string }[]>;
  evidence: (member: Member, id: string, from: Date, through: Date) => Query<Evidence[]>;
  insert: (
    member: Member,
    id: string,
    date: string,
    body: string,
  ) => Query<DailyUpdate | undefined>;
}
export type ListQuery = { from?: string; through?: string; before?: string; limit?: number };
