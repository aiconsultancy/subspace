import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import type { Effect } from "effect";
import type { Config } from "../../config";
import type { MemberRow } from "../member-lookup/lookup";
import type { UsernameEdits } from "../usernames/contract";
import type { NameSource } from "../usernames/rules";

type Query<A> = Effect.Effect<A, EffectDrizzleQueryError>;

/** The development provider's settings, as the composition root validated them. */
export type DevOptions = NonNullable<Config["dev"]>;

/** A development sign-in: the e-mail it signs in as, the organisation it names and the name it gives. */
export interface DevSignIn {
  readonly email: string;
  readonly displayName: string;
  readonly externalId: string;
  readonly dev: DevOptions;
  readonly reserved: ReadonlySet<string>;
  readonly usernameFrom: NameSource;
}

/** A development organisation, and whether the sign-in that read it created it. */
export interface DevOrganisation {
  readonly id: string;
  readonly created: boolean;
}

export interface NewMember {
  readonly organisationId: string;
  readonly subject: string;
  readonly email: string;
  readonly displayName: string;
  readonly role: "admin" | "member";
  readonly username: string;
}

export interface NewFleet {
  readonly organisationId: string;
  readonly slug: string;
  readonly name: string;
  readonly ircHost: string;
  readonly ircPort: number;
  readonly ircTls: boolean;
}

export interface NewInitiative {
  readonly organisationId: string;
  readonly name: string;
  readonly channels: string;
  readonly ownerId: string;
  readonly fleetId: string;
  readonly status: "active";
}

export interface NewMembership {
  readonly organisationId: string;
  readonly initiativeId: string;
  readonly userId: string;
}

/**
 * The operations of one development sign-in, bound to a backend's transaction. The caller opens
 * that transaction and holds its write lock, so the lookups and inserts run in order and the
 * first sign-in to an organisation is the only one that creates it.
 */
export interface DevBootstrapEdits {
  readonly usernames: UsernameEdits;
  /** The development organisation with this external ID, created by this call if it did not exist. */
  readonly organisation: (externalId: string) => Query<DevOrganisation>;
  /** The member an e-mail signs in as in an organisation, active or not. */
  readonly memberWithSubject: (
    organisationId: string,
    subject: string,
  ) => Query<MemberRow | undefined>;
  readonly addMember: (member: NewMember) => Query<MemberRow>;
  readonly addFleet: (fleet: NewFleet) => Query<{ readonly id: string }>;
  readonly addInitiative: (initiative: NewInitiative) => Query<{ readonly id: string }>;
  readonly addMembership: (membership: NewMembership) => Query<void>;
}
