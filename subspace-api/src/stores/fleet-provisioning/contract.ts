import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import type { Effect } from "effect";
import type { SqlError } from "effect/sql/SqlError";
import type { AgentCatalogueEdits, AgentRow } from "../agent-catalogue/contract";
import type { AuditFields } from "../audit/contract";
import type { EnrolmentGrantInput } from "../../enrolment";
import type { Member } from "../../identity";
import type { problem } from "../../problems";
import type { FleetProvisionSpec } from "../../provisioning";
import type { FleetRow, ShipRow } from "../fleet-reads/reads";
import type { FleetWriteTransaction } from "../fleet-writes/contract";
import type { OwnerRequest } from "../owner-bootstrap/contract";
import type { BootstrapRefused } from "../owner-bootstrap/policy";

export type FleetProvisionInput = typeof FleetProvisionSpec.Type;

/** Every failure one fleet provisioning transaction can end with, all of which roll it back. */
export type ProvisionFailure =
  | BootstrapRefused
  | ReturnType<typeof problem>
  | EffectDrizzleQueryError
  | SqlError;

type Operation<A> = Effect.Effect<A, ProvisionFailure>;

export interface Organisation {
  readonly id: string;
  readonly created: boolean;
}

export interface OwnerResult {
  readonly owner: Member;
  /** The audit fields of a newly registered owner, which the caller writes. */
  readonly registered?: AuditFields;
}

export interface FleetRef {
  readonly organisationId: string;
  readonly id: string;
  readonly slug: string;
}

export interface ProjectCheck {
  readonly id: string;
  readonly key: string;
  readonly repository: string;
  readonly fleetId: string | null;
}

export interface IssuedGrant {
  readonly id: string;
  readonly token: string;
  readonly expiresAt: string;
  readonly maxUses: number;
}

/**
 * The operations of one fleet provisioning transaction, each bound to the transaction its backend
 * opened. The shared policy in `policy.ts` decides the order and every write; a backend supplies
 * only how each one runs. Fleet and ship writes take `fleetWrites`, which must not open a nested
 * transaction on SQLite, where the caller's transaction already holds the write lock.
 */
export interface FleetProvisioningEdits {
  /** The pairing organisation, created if new and locked for the rest of the transaction. */
  readonly organisation: (externalId: string) => Operation<Organisation>;
  readonly owner: (organisationId: string, request: OwnerRequest) => Operation<OwnerResult>;
  /** The organisation's fleet with this slug, row-locked for the rest of the transaction. */
  readonly findFleet: (organisationId: string, slug: string) => Operation<FleetRow | undefined>;
  readonly fleetWrites: FleetWriteTransaction;
  readonly access: (
    owner: Member,
    fleetId: string,
    created: boolean,
    spec: NonNullable<FleetProvisionInput["fleetAccess"]>,
    stargateOrigin?: string,
  ) => Operation<void>;
  /** A fleet's ships, or null when the fleet is missing in the organisation. */
  readonly ships: (organisationId: string, fleetId: string) => Operation<readonly ShipRow[] | null>;
  readonly agents: AgentCatalogueEdits;
  /** The fleet's active rear admirals and captains, for deactivateMissing. */
  readonly fleetOfficers: (
    organisationId: string,
    fleetId: string,
  ) => Operation<readonly AgentRow[]>;
  readonly initiative: (
    owner: Member,
    fleet: FleetRef,
    spec: FleetProvisionInput,
  ) => Operation<string>;
  readonly projects: (
    organisationId: string,
    repositories: readonly string[],
  ) => Operation<readonly ProjectCheck[]>;
  readonly grant: (input: EnrolmentGrantInput) => Operation<IssuedGrant>;
  readonly audit: (organisationId: string, fields: AuditFields) => Operation<void>;
}
