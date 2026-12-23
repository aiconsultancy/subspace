import type { Confinement, IssueServiceKey } from "../service-agents/contract";
import { requireServiceWrite, type ServiceWrite } from "../service-switch/guard";
import { Effect } from "effect";
import {
  certificateProblemDetail,
  type CredentialScope,
  type ParsedCertificate,
  parseCertificate,
} from "../../agent-keys";
import { isAdministrator, type Member } from "../../identity";
import { problem, validationProblem } from "../../problems";
import { dateTime, dateTimeOrNull } from "../../validation";
import { serviceIdentitiesDisabled } from "../service-switch/refusal";
import type {
  CredentialEdits,
  CredentialRow,
  CredentialStore,
  RestorationCredentials,
} from "./contract";

export interface AddCredential {
  readonly certificate: string;
  readonly scopes: readonly CredentialScope[];
  readonly label?: string | null;
}

export interface CertificateRegistration {
  readonly organisationId: string;
  readonly userId: string;
  readonly certificate: ParsedCertificate;
  readonly scopes: readonly CredentialScope[];
  readonly label?: string | null;
  readonly createdById?: string | null;
  readonly enrolmentTokenId?: string | null;
  readonly pairingInviteId?: string | null;
}

/** A certificate read strictly, or a 400 naming the field. */
export const readCertificate = (pem: string, field = "certificate") =>
  Effect.flatMap(
    Effect.promise(() => parseCertificate(pem)),
    (check) =>
      check.ok
        ? Effect.succeed(check.certificate)
        : Effect.fail(validationProblem(field, certificateProblemDetail[check.reason])),
  );

export const credentialDto = (row: CredentialRow) => ({
  id: row.id,
  agentId: row.userId,
  fingerprint: row.fingerprint,
  algorithm: row.algorithm,
  scopes: row.scopes,
  label: row.label,
  certificate: row.certificate,
  createdAt: dateTime(row.createdAt),
  createdByUserId: row.createdById,
  enrolmentTokenId: row.enrolmentTokenId,
  lastUsedAt: dateTimeOrNull(row.lastUsedAt),
  revokedAt: dateTimeOrNull(row.revokedAt),
  revokedByUserId: row.revokedById,
});

const activeConflict = () => problem(409, "This certificate is already registered.");

/**
 * Registers a certificate as a credential of an agent, or of a person's device, in the caller's
 * transaction, which holds the organisation's lock and has checked that the member belongs to it.
 * A certificate that is active anywhere, or was revoked in this organisation, is refused (409): a
 * fingerprint names one active credential, because a token names no organisation, and a revoked
 * key stays revoked. Only guarded service writes can register a decisions-only key.
 */
export function registerCertificate(edits: CredentialEdits, values: CertificateRegistration) {
  return Effect.gen(function* () {
    if (yield* edits.isServiceAgent(values.organisationId, values.userId))
      return yield* Effect.fail(serviceIdentitiesDisabled());
    if (values.scopes.includes("decisions"))
      return yield* Effect.fail(
        problem(409, "Only a service identity's key has the scope decisions."),
      );
    return yield* insertCredential(edits, values);
  });
}

type Issuance = Pick<
  CredentialEdits,
  "activeCredential" | "revokedInOrganisation" | "audit" | "insert"
>;

function insertCredential(edits: Issuance, values: CertificateRegistration) {
  return Effect.gen(function* () {
    const { certificate } = values;
    const scopes = [...new Set(values.scopes)].sort();
    if (yield* edits.activeCredential(certificate.fingerprint))
      return yield* Effect.fail(activeConflict());
    if (yield* edits.revokedInOrganisation(values.organisationId, certificate.fingerprint))
      return yield* Effect.fail(
        problem(409, "This certificate was revoked. Generate a new key and certificate."),
      );
    const row = yield* edits.insert({
      organisationId: values.organisationId,
      userId: values.userId,
      fingerprint: certificate.fingerprint,
      algorithm: certificate.algorithm,
      certificate: certificate.pem,
      publicKey: certificate.publicKey,
      scopes,
      label: values.label ?? null,
      createdById: values.createdById ?? null,
      enrolmentTokenId: values.enrolmentTokenId ?? null,
      pairingInviteId: values.pairingInviteId ?? null,
    });
    if (!row) return yield* Effect.fail(activeConflict());
    return row;
  });
}

function auditCredential(
  edits: Pick<CredentialEdits, "audit">,
  actor: Member,
  row: CredentialRow,
  summary: string,
) {
  return edits.audit(actor, {
    action: "agentCredentialAdded",
    entityType: "AgentCredential",
    entityId: row.id,
    summary,
    changes: { agentId: row.userId, fingerprint: row.fingerprint, scopes: row.scopes },
  });
}

function issueServiceKey(
  edits: Issuance,
  actor: Member,
  userId: string,
  certificate: ParsedCertificate,
  label: string | null,
  summary: string,
) {
  return Effect.gen(function* () {
    const credential = yield* insertCredential(edits, {
      organisationId: actor.organisationId,
      userId,
      certificate,
      label,
      scopes: ["decisions"],
      createdById: actor.id,
    });
    yield* auditCredential(edits, actor, credential, summary);
    return credential;
  });
}

export function initialServiceCredential<T extends Parameters<typeof requireServiceWrite>[0]>(
  tx: T,
  lease: ServiceWrite,
  credentials: (transaction: T) => CredentialEdits,
  insert: (
    transaction: T,
    row: Confinement,
  ) => Effect.Effect<unknown, import("drizzle-orm/effect-core/errors").EffectDrizzleQueryError>,
): IssueServiceKey<Confinement> {
  return (row, certificate, label, actor) =>
    Effect.gen(function* () {
      yield* requireServiceWrite(tx, actor.organisationId, lease);
      if (row.organisationId !== actor.organisationId || row.createdById !== actor.id)
        return yield* Effect.fail(serviceIdentitiesDisabled());
      yield* insert(tx, row);
      const edits = credentials(tx);
      const userId = row.userId;
      if (
        !(yield* edits.isServiceAgent(actor.organisationId, userId)) ||
        (yield* edits.listCredentials(actor.organisationId, userId)).length !== 0
      )
        return yield* Effect.fail(serviceIdentitiesDisabled());
      return yield* issueServiceKey(
        edits,
        actor,
        userId,
        certificate,
        label,
        "Added a key credential to a service identity.",
      );
    });
}

export function reissueServiceCredential<T extends Parameters<typeof requireServiceWrite>[0]>(
  tx: T,
  lease: ServiceWrite,
  credentials: (transaction: T) => RestorationCredentials,
): IssueServiceKey<string> {
  return (userId, certificate, label, actor) =>
    Effect.gen(function* () {
      const organisationId = actor.organisationId;
      yield* requireServiceWrite(tx, organisationId, lease);
      const edits = credentials(tx);
      if (!(yield* edits.isServiceAgent(organisationId, userId)))
        return yield* Effect.fail(serviceIdentitiesDisabled());
      const previous = yield* edits.listCredentials(organisationId, userId);
      if (previous.some((row) => row.publicKey === certificate.publicKey))
        return yield* Effect.fail(
          problem(409, "Generate a new service key, not another certificate for a previous key."),
        );
      if (previous.some((row) => row.revokedAt === null))
        return yield* Effect.fail(
          problem(409, "Retire existing service keys before issuing a replacement."),
        );
      return yield* issueServiceKey(
        { ...edits, insert: edits.insertRestoration },
        actor,
        userId,
        certificate,
        label,
        "Issued a new key to a retired service identity.",
      );
    });
}

const adminOnly = (member: Member) =>
  !isAdministrator(member)
    ? Effect.fail(problem(403, "Agent credentials are managed by an organisation administrator."))
    : Effect.void;

const agentNotFound = () =>
  problem(404, "Agent was not found. Use the userId returned by the agents list.");

const credentialNotFound = () =>
  problem(404, "Credential was not found. Use an ID from the agent's credentials.");

export function listCredentialsWith(store: CredentialStore, member: Member, agentId: string) {
  return Effect.gen(function* () {
    yield* adminOnly(member);
    const organisationId = member.organisationId;
    if (!(yield* store.reads.agentExists(organisationId, agentId)))
      return yield* Effect.fail(agentNotFound());
    const rows = yield* store.reads.listCredentials(organisationId, agentId);
    return { items: rows.map(credentialDto) };
  });
}

export function addCredentialWith(
  store: CredentialStore,
  member: Member,
  agentId: string,
  payload: AddCredential,
) {
  return Effect.gen(function* () {
    yield* adminOnly(member);
    const certificate = yield* readCertificate(payload.certificate);
    const organisationId = member.organisationId;
    const add = (tx: CredentialEdits) =>
      Effect.gen(function* () {
        if (!(yield* tx.agentExists(organisationId, agentId)))
          return yield* Effect.fail(agentNotFound());
        const row = yield* registerCertificate(tx, {
          organisationId,
          userId: agentId,
          certificate,
          scopes: payload.scopes,
          label: payload.label,
          createdById: member.id,
        });
        yield* auditCredential(tx, member, row, "Added a key credential to an agent.");
        return credentialDto(row);
      });
    return yield* store.transaction(add, organisationId);
  });
}

export function revokeCredentialWith(
  store: CredentialStore,
  member: Member,
  agentId: string,
  credentialId: string,
) {
  return Effect.gen(function* () {
    yield* adminOnly(member);
    return yield* store.transaction(
      (tx) =>
        Effect.gen(function* () {
          // A person's device credentials are not an agent's, whatever the path names.
          if (!(yield* tx.agentExists(member.organisationId, agentId)))
            return yield* Effect.fail(agentNotFound());
          const old = yield* tx.lockCredential(member.organisationId, agentId, credentialId);
          if (!old) return yield* Effect.fail(credentialNotFound());
          if (old.revokedAt) return credentialDto(old);
          const row = yield* tx.revoke(old.id, member.id);
          yield* tx.audit(member, {
            action: "agentCredentialRevoked",
            entityType: "AgentCredential",
            entityId: row.id,
            summary: "Revoked an agent's key credential.",
            changes: { agentId, fingerprint: row.fingerprint },
          });
          return credentialDto(row);
        }),
      member.organisationId,
    );
  });
}
