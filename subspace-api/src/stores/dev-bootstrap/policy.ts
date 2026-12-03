import { Effect } from "effect";
import { allocateUsernameWith } from "../usernames/policy";
import type { DevBootstrapEdits, DevSignIn } from "./contract";

/** An empty tracker can still bootstrap with DEV_TOKEN_EXISTING_ONLY enabled. */
export function existingDevTokenAllowedWith<E>(
  organisations: Effect.Effect<readonly unknown[], E>,
  members: Effect.Effect<readonly unknown[], E>,
) {
  return Effect.gen(function* () {
    if (!(yield* organisations).length) return true;
    return (yield* members).length > 0;
  });
}

/**
 * The member a development sign-in acts as. The first sign-in to an organisation makes its
 * administrator, with a local fleet, workspace and membership. Later sign-ins make members, and a
 * repeat sign-in, including one by an inactive member, returns the member as it stands.
 */
export function localMemberWith(edits: DevBootstrapEdits, sign: DevSignIn) {
  return Effect.gen(function* () {
    const organisation = yield* edits.organisation(sign.externalId);
    yield* edits.usernames.lockOrganisation(organisation.id);
    const existing = yield* edits.memberWithSubject(organisation.id, sign.email);
    if (existing) return existing;
    const username = yield* allocateUsernameWith(
      edits.usernames,
      organisation.id,
      sign.usernameFrom,
      sign.reserved,
    );
    const member = yield* edits.addMember({
      organisationId: organisation.id,
      subject: sign.email,
      email: sign.email,
      displayName: sign.displayName,
      role: organisation.created ? "admin" : "member",
      username,
    });
    if (!organisation.created) return member;
    const fleet = yield* edits.addFleet({
      organisationId: organisation.id,
      slug: "local",
      name: "Local fleet",
      ircHost: sign.dev.ircHost,
      ircPort: sign.dev.ircPort,
      ircTls: false,
    });
    const initiative = yield* edits.addInitiative({
      organisationId: organisation.id,
      name: "Local workspace",
      channels: sign.dev.channels,
      ownerId: member.id,
      fleetId: fleet.id,
      status: "active",
    });
    yield* edits.addMembership({
      organisationId: organisation.id,
      initiativeId: initiative.id,
      userId: member.id,
    });
    return member;
  });
}
