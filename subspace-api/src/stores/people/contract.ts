import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import type { Effect } from "effect";
import type { Member } from "../../identity";

type Membership = Pick<Member, "active" | "role" | "tokenRole">;

export type PeopleLookup = (
  organisationId: string,
  memberId: string,
) => Effect.Effect<Member | undefined, EffectDrizzleQueryError>;

export type CallerRecheck = {
  readonly membership: (
    organisationId: string,
    memberId: string,
  ) => Effect.Effect<Membership | undefined, EffectDrizzleQueryError>;
  readonly credentialActive: (id: string) => Effect.Effect<boolean, EffectDrizzleQueryError>;
  /** Whether a service identity is neither deactivated nor suspended (`service-identity.ts`). */
  readonly serviceActive: (
    organisationId: string,
    memberId: string,
  ) => Effect.Effect<boolean, EffectDrizzleQueryError>;
};
