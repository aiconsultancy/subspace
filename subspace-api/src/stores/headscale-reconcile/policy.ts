import { Effect } from "effect";
import { effectiveRole, otherSignInRoleSource } from "../../identity";
import { issuerRefusalWith, signsInWith } from "../pairing-invite-ops/policy";
import {
  headscaleBatchSize,
  type HeadscaleBatch,
  type HeadscaleRemoval,
  type HeadscaleScan,
  type HeadscaleScanEdits,
} from "./contract";

/**
 * Decides which of a batch's invites the coordinator must forget, and withdraws the pending ones
 * that no longer pair a device. Runs in the caller's transaction, before any coordinator request.
 */
export const scanHeadscaleBatch = (edits: HeadscaleScanEdits, scan: HeadscaleScan) =>
  Effect.gen(function* () {
    const candidates = yield* edits.candidates(scan);
    const withdrawals: string[] = [];
    const removals: HeadscaleRemoval[] = [];
    const roleSource = otherSignInRoleSource(scan.policy);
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
        (yield* issuerRefusalWith(edits, invite, scan.policy.entraAdminRole)) ||
        (invite.createdById !== null &&
          invite.createdById !== invite.userId &&
          (yield* signsInWith(edits, member, scan.policy.workosSignInDisabled)));
      if (withdrawn) {
        withdrawals.push(invite.id);
        removals.push({ id: invite.id, keyId });
      }
    }
    if (withdrawals.length) yield* edits.withdraw(withdrawals, new Date());
    const batch: HeadscaleBatch = {
      after: candidates.length === headscaleBatchSize ? candidates.at(-1)?.invite.id : undefined,
      removals,
    };
    return batch;
  });
