import { Effect } from "effect";
import type { Member } from "../../identity";
import { problem } from "../../problems";
import type { DecisionRecord } from "../decision-reads/contract";

export function statusFields(status: DecisionRecord["status"], userId: string) {
  return {
    acceptedAt: status === "accepted" ? new Date() : null,
    acceptedByUserId: status === "accepted" ? userId : null,
    rejectedAt: status === "rejected" ? new Date() : null,
    rejectedByUserId: status === "rejected" ? userId : null,
  };
}

export function chatExpiry(member: Member, minutes: number | undefined, hasChoices: boolean) {
  return Effect.gen(function* () {
    if (!minutes) return undefined;
    if (member.agentRank !== "captain")
      return yield* Effect.fail(problem(403, "Only a captain can open a chat answer window."));
    if (!hasChoices)
      return yield* Effect.fail(problem(400, "A chat question needs selectable options."));
    return new Date(Date.now() + minutes * 60_000);
  });
}
