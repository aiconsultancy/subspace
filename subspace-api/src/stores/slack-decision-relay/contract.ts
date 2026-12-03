import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import type { Effect } from "effect";
import type { SqlError } from "effect/sql/SqlError";
import type { Member, RoleSource } from "../../identity";
import type { problem } from "../../problems";
import type { DecisionDto } from "../decision-reads/contract";
import type { DecisionChange } from "../decision-writes/policy";

type Query<A, E = never> = Effect.Effect<A, EffectDrizzleQueryError | SqlError | E>;
export type SlackProblem = ReturnType<typeof problem>;

/** The relay configuration without its secret: the digest the request credential must match. */
export type SlackRelay = {
  readonly organisationId: string;
  readonly workspace: string;
  readonly people: Readonly<Record<string, string>>;
  readonly captains: Readonly<Record<string, string>>;
  readonly roleSource: RoleSource;
  readonly secretHash: Buffer;
};

export type SlackActor = { readonly team: string; readonly bot: string; readonly user: string };

export type SlackAnswer = SlackActor & {
  readonly channel: string;
  readonly message: string;
  readonly status: "accepted" | "rejected";
  readonly selectedOptionId?: string;
  readonly version: number;
};

/**
 * The reads and writes the Slack relay makes on one backend. Each backend resolves the bound
 * member, reads the decision with the scope its own rules give, and answers it through its
 * transaction. The relay's checks and responses are shared (see `policy.ts`).
 */
export type SlackDecisionStore = {
  /** The mapped member when it is active and a person rather than an agent, else undefined. */
  readonly linkedMember: (organisationId: string, userId: string) => Query<Member | undefined>;
  readonly decision: (member: Member, reference: string) => Query<DecisionDto, SlackProblem>;
  readonly answer: (
    member: Member,
    decisionId: string,
    change: DecisionChange,
  ) => Query<DecisionDto, SlackProblem>;
};
