import { and, asc, eq, gt, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import { Effect, Redacted } from "effect";
import { lockOrganisation } from "./organisation-lock";
import { Database } from "./db";
import { effectiveRole, otherSignInRoleSource } from "./identity";
import { issuerRefusal, signsIn } from "./pairing-invites";
import { problem } from "./problems";
import { agentCredentials, pairingInvites, users } from "./schema";

export type Coordinator = {
  readonly url: string;
  readonly key: Redacted.Redacted<string>;
  readonly user: string;
  readonly operatorUser?: string;
  readonly organisationId: string;
};

const limit = 25;
const unavailable = () => problem(503, "The Headscale coordinator is unavailable. Try again.");

type CoordinatorRequest = (path: string, options?: RequestInit) => Promise<Response>;

function coordinatorRequest(config: Coordinator): CoordinatorRequest {
  return (path, options) =>
    fetch(config.url + "/api/v1/" + path, {
      ...options,
      redirect: "error",
      signal: AbortSignal.timeout(5000),
      headers: {
        Authorization: "Bearer " + Redacted.value(config.key),
        "Content-Type": "application/json",
        Accept: "application/json",
      },
    });
}

const validId = (value: unknown): value is string =>
  typeof value === "string" && /^[1-9]\d{0,19}$/u.test(value);

async function response<T>(
  client: CoordinatorRequest,
  path: string,
  options?: RequestInit,
): Promise<T> {
  const result = await client(path, options);
  if (!result.ok) throw new Error("The coordinator refused the request.");
  return result.json() as Promise<T>;
}

/** The plaintext pre-auth key is returned only to the person who requested it. */
export function createNetworkInvite(config: Coordinator, expires: Date, administrator: boolean) {
  return Effect.tryPromise({
    try: async () => {
      const client = coordinatorRequest(config);
      const name = (administrator && config.operatorUser) || config.user;
      const { users } = await response<{ users: { name: string; id: string }[] }>(
        client,
        "user?name=" + encodeURIComponent(name),
      );
      const user = users.find((entry) => entry.name === name)?.id;
      if (!validId(user)) throw new Error("The coordinator user was not found.");
      const { preAuthKey } = await response<{ preAuthKey: { id: string; key: string } }>(
        client,
        "preauthkey",
        {
          method: "POST",
          body: JSON.stringify({
            user,
            expiration: expires.toISOString(),
            reusable: false,
            ephemeral: false,
          }),
        },
      );
      if (!validId(preAuthKey.id) || !/^[A-Za-z0-9_-]{12,512}$/u.test(preAuthKey.key))
        throw new Error("The coordinator did not issue an enrolment key.");
      return preAuthKey;
    },
    catch: unavailable,
  });
}

type Node = { id: string; preAuthKey?: { id?: string } };
async function nodesForInvite(client: CoordinatorRequest, keyId: string) {
  const { nodes } = await response<{ nodes: Node[] }>(client, "node");
  return (nodes ?? []).filter((node) => node.preAuthKey?.id === keyId && validId(node.id));
}

/** Redemption follows enrolment. A single-use key identifies the exact node rather than its name. */
export function networkInviteUsed(config: Coordinator | null, url: string, keyId: string) {
  if (!config || config.url !== url || !validId(keyId)) return Effect.fail(unavailable());
  return Effect.tryPromise({
    try: async () => (await nodesForInvite(coordinatorRequest(config), keyId)).length === 1,
    catch: unavailable,
  });
}

async function expireNetworkInvite(config: Coordinator, keyId: string) {
  if (!validId(keyId)) throw new Error("Invalid coordinator key reference.");
  const client = coordinatorRequest(config);
  const expiry = await client("preauthkey/expire", {
    method: "POST",
    body: JSON.stringify({ id: keyId }),
  });
  if (!expiry.ok && expiry.status !== 404) throw new Error("Could not expire the enrolment key.");
  const nodes = await nodesForInvite(client, keyId);
  for (const node of nodes) {
    const result = await client(`node/${node.id}`, { method: "DELETE" });
    if (!result.ok && result.status !== 404) throw new Error("Could not remove the enrolled node.");
  }
}

/**
 * An API revocation takes effect immediately. Reconcile its coordinator side after the commit,
 * including cascades from other devices and invites withdrawn or left unredeemed. Retry if the
 * coordinator is down. IDs are used only on the coordinator that created them.
 */
export function reconcileHeadscale(
  config: Coordinator | null,
  policy: {
    readonly entraAdminRole: string | null;
    readonly workosSignInDisabled: boolean;
  },
) {
  // Continue past failures and wrap at the end so a full batch is retried
  // without preventing newer revocations from reaching the coordinator.
  let after: string | undefined;
  return Effect.gen(function* () {
    if (!config) return;
    const db = yield* Database;
    const invites = yield* db.transaction((tx) =>
      Effect.gen(function* () {
        // Redemption takes the same lock. Commit the withdrawal before the
        // network call so an invite cannot pair while its node is removed.
        yield* lockOrganisation(tx, config.organisationId);
        const candidates = yield* tx
          .select({
            invite: pairingInvites,
            member: users,
            deviceRevoked: sql<boolean>`${agentCredentials.revokedAt} IS NOT NULL`,
            expired: sql<boolean>`${pairingInvites.expiresAt} <= clock_timestamp()`,
          })
          .from(pairingInvites)
          .innerJoin(
            users,
            and(
              eq(users.id, pairingInvites.userId),
              eq(users.organisationId, pairingInvites.organisationId),
            ),
          )
          .leftJoin(agentCredentials, eq(agentCredentials.pairingInviteId, pairingInvites.id))
          .where(
            and(
              eq(pairingInvites.organisationId, config.organisationId),
              eq(pairingInvites.headscaleCoordinator, config.url),
              isNotNull(pairingInvites.headscaleKeyId),
              isNull(pairingInvites.headscaleRemovedAt),
              after ? gt(pairingInvites.id, after) : undefined,
              or(
                isNotNull(agentCredentials.revokedAt),
                isNotNull(pairingInvites.revokedAt),
                isNull(pairingInvites.redeemedAt),
              ),
            ),
          )
          .orderBy(asc(pairingInvites.id))
          .limit(limit);
        const withdrawals: string[] = [];
        const removals: { id: string; keyId: string }[] = [];
        const roleSource = otherSignInRoleSource(policy);
        for (const { invite, member, deviceRevoked, expired } of candidates) {
          const keyId = invite.headscaleKeyId;
          if (!keyId) continue;
          if (invite.revokedAt || deviceRevoked) {
            removals.push({ id: invite.id, keyId });
            continue;
          }
          if (invite.redeemedAt) continue;
          const withdrawn =
            expired ||
            !member.active ||
            member.agentRank !== null ||
            (invite.headscaleOperator && effectiveRole(member, roleSource) !== "admin") ||
            (yield* issuerRefusal(tx, invite, policy.entraAdminRole)) ||
            (invite.createdById !== null &&
              invite.createdById !== invite.userId &&
              (yield* signsIn(tx, member, policy.workosSignInDisabled)));
          if (withdrawn) {
            withdrawals.push(invite.id);
            removals.push({ id: invite.id, keyId });
          }
        }
        if (withdrawals.length)
          yield* tx
            .update(pairingInvites)
            .set({ revokedAt: new Date() })
            .where(inArray(pairingInvites.id, withdrawals));
        return {
          after: candidates.length === limit ? candidates.at(-1)?.invite.id : undefined,
          removals,
        };
      }),
    );
    after = invites.after;
    for (const row of invites.removals) {
      const removed = yield* Effect.tryPromise({
        try: () => expireNetworkInvite(config, row.keyId),
        catch: unavailable,
      }).pipe(
        Effect.as(true),
        Effect.catch(() => Effect.succeed(false)),
      );
      if (removed)
        yield* db
          .update(pairingInvites)
          .set({ headscaleRemovedAt: new Date() })
          .where(eq(pairingInvites.id, row.id));
    }
  });
}
