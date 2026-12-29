import { Effect } from "effect";
import type { CommandAudit, OrganisationRef, UsernameEdits, UsernameRecord } from "./contract";
import {
  canonicalName,
  isReservedUsername,
  type NameSource,
  nameParts,
  settableUsername,
  UsernameRefused,
  usernameCandidates,
} from "./rules";

/** The audit row a username command writes: attributed to the command, whichever backend stores it. */
export const commandAudit = (organisationId: string, fields: CommandAudit) => ({
  ...fields,
  organisationId,
  actorType: "integration" as const,
  actorId: null,
  actorDisplayName: "Username command",
  source: "cli" as const,
  entityType: "Member",
});

const retiredRefusal =
  "That name was issued to someone else before and stays retired. Pass --retired to give it to this member or agent.";

declare const validatedUsername: unique symbol;
type ValidatedUsername = string & { readonly [validatedUsername]: true };

export function validateSetUsername(
  name: string,
): Effect.Effect<ValidatedUsername, UsernameRefused> {
  if (!settableUsername.test(name))
    return Effect.fail(
      new UsernameRefused(
        "Use a letter, then letters, digits, - or _, at most 32 characters in all.",
      ),
    );
  // An operator's reserved name may be given deliberately; the IRC server's own may not.
  if (isReservedUsername(name, new Set()))
    return Effect.fail(
      new UsernameRefused("That name belongs to the IRC server's services or guests."),
    );
  return Effect.succeed(name as ValidatedUsername);
}

/**
 * The first candidate username for a person in an organisation that no record holds as a
 * username, an IRC nick or an agent's name, that was never issued and retired, and that is not
 * reserved. Call it in a transaction whose edits hold the organisation's lock; the unique index
 * is the final guarantee.
 */
export function allocateUsernameWith(
  edits: UsernameEdits,
  organisationId: string,
  source: NameSource,
  reserved: ReadonlySet<string>,
) {
  return Effect.gen(function* () {
    const candidates = usernameCandidates(nameParts(source));
    for (;;) {
      const batch: string[] = [];
      while (batch.length < 64) {
        const candidate = candidates.next().value!;
        if (!isReservedUsername(candidate, reserved)) batch.push(candidate);
      }
      const taken = yield* edits.takenNames(organisationId, batch);
      const free = batch.find((candidate) => !taken.has(candidate));
      if (free) return free;
    }
  });
}

/**
 * Sets a member's or an agent's username explicitly, as the username command does: so that the
 * owner of an existing IRC account is given that account's name, or an agent that had to be
 * registered again gets its old nick back. For an agent the name is its IRC nick. An operator's
 * reserved name is allowed; Ergo's service and guest names, and a name another record holds as
 * its username, IRC nick or agent name, are refused (a record's own name may be set again). A
 * name another record retired is refused unless `reuseRetired`, which releases it to this record.
 * The name the record held is retired, and every change is audited.
 */
export function setUsernameWith(
  edits: UsernameEdits,
  identity: OrganisationRef & { subject: string },
  name: ValidatedUsername,
  options: { reuseRetired?: boolean } = {},
) {
  return Effect.gen(function* () {
    const organisationId = yield* edits.organisation(identity);
    const record = organisationId
      ? yield* edits.recordOf(organisationId, { subject: identity.subject })
      : undefined;
    if (!organisationId || !record)
      return yield* Effect.fail(
        new UsernameRefused("No member or agent has that organisation and subject."),
      );
    return yield* applyUsername(edits, organisationId, record, name, options);
  });
}

export function applyUsername(
  edits: UsernameEdits,
  organisationId: string,
  record: UsernameRecord,
  name: ValidatedUsername,
  options: { reuseRetired?: boolean },
) {
  return Effect.gen(function* () {
    // The database refuses it too, whatever writes it; this says why.
    if (record.service)
      return yield* Effect.fail(
        new UsernameRefused("That is a service identity: its username and IRC nick never change."),
      );
    const key = canonicalName(name);
    // A name the record already has may be set again, even where it already matches another
    // agent's name: names an organisation shares that way stay until one of them changes.
    const unchanged = record.username !== null && canonicalName(record.username) === key;
    const held = unchanged
      ? yield* edits.usernameHeldByAnother(organisationId, key, record.id)
      : yield* edits.nameHeldByAnother(organisationId, key, record.id);
    if (held)
      return yield* Effect.fail(new UsernameRefused("Another member or agent has that name."));
    let releasedFrom: string | undefined;
    if (yield* edits.retiredByAnother(organisationId, name, record.id)) {
      if (!options.reuseRetired) return yield* Effect.fail(new UsernameRefused(retiredRefusal));
      releasedFrom = yield* edits.releaseRetired(organisationId, name);
      yield* edits.audit(organisationId, {
        action: "usernameReleased",
        entityId: releasedFrom ?? null,
        summary: "Released a retired username with the username command.",
        changes: { name: key, to: record.id },
      });
    }
    if (record.username !== name && record.version === 2147483647)
      return yield* Effect.fail(new UsernameRefused("The member version limit is reached."));
    if (record.username !== name && !(yield* edits.changeUsername(organisationId, record, name)))
      return yield* Effect.fail(new UsernameRefused(retiredRefusal));
    yield* edits.audit(organisationId, {
      action: "usernameSet",
      entityId: record.id,
      summary: "Set the username with the username command.",
      changes: {
        from: record.username,
        to: name,
        ...(releasedFrom ? { releasedFrom } : {}),
      },
    });
    const username: string = name;
    return { userId: record.id, previous: record.username, username };
  });
}

/**
 * Releases a retired name, as `bun run auth:username --release` does, so that it may be allocated
 * or given again. Audited. Retirement and release are separate: a name is retired only when its
 * holder changes it, and released only by this operation.
 */
export function releaseUsernameWith(
  edits: UsernameEdits,
  organisation: OrganisationRef,
  name: string,
) {
  return Effect.gen(function* () {
    const organisationId = yield* edits.organisation(organisation);
    if (!organisationId) return yield* Effect.fail(new UsernameRefused("No such organisation."));
    const releasedFrom = yield* edits.releaseRetired(organisationId, name);
    if (!releasedFrom) return yield* Effect.fail(new UsernameRefused("That name is not retired."));
    yield* edits.audit(organisationId, {
      action: "usernameReleased",
      entityId: releasedFrom,
      summary: "Released a retired username with the username command.",
      changes: { name: canonicalName(name) },
    });
    return { name: canonicalName(name), releasedFrom };
  });
}
