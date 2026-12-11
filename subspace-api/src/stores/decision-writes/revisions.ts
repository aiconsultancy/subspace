import { Effect } from "effect";
import type { Member } from "../../identity";
import { type DecisionDto, decisionMember } from "../decision-reads/contract";
import type { DecisionWriteStore } from "./contract";

export function auditDecision(
  store: DecisionWriteStore,
  decision: DecisionDto,
  action: string,
  changes: Record<string, unknown>,
) {
  return store.audit({
    action,
    entityType: "Decision",
    entityId: decision.id,
    projectId: decision.projectId,
    summary: "Changed a project decision.",
    changes,
  });
}

export function saveRevision(
  store: DecisionWriteStore,
  member: Member,
  decisionId: string,
  changedFields: string[],
  existing = false,
) {
  return Effect.gen(function* () {
    const snapshot = yield* store.snapshot(decisionId);
    yield* store.insertRevision({
      id: snapshot.revisionNumber === 1 ? decisionId : undefined,
      decisionId,
      number: snapshot.revisionNumber,
      snapshot,
      savedBy: existing ? snapshot.recordedBy : decisionMember(member),
      savedAt: new Date(snapshot.updatedAt),
      changedFields,
    });
    return snapshot;
  });
}
