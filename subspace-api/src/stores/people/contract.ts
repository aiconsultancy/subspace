import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import type { Effect } from "effect";
import type { Member, ServiceGrant } from "../../identity";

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
  /**
   * A service identity's confinement as it stands under the caller's lock, or undefined for any
   * other caller: an assignee replaced after sign-in is the one a proposal routes to.
   */
  readonly serviceGrant: (
    organisationId: string,
    userId: string,
  ) => Effect.Effect<ServiceGrant | undefined, EffectDrizzleQueryError>;
};
