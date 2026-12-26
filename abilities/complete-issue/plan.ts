import { createHash } from "node:crypto";
import { type CheckDeliveryReadiness, sameEvidence } from "../check-delivery-readiness/contract.ts";
import type { CollectDeliveryEvidence } from "../collect-delivery-evidence/contract.ts";
import type { PrepareReview } from "../prepare-review/contract.ts";
import type { CompleteIssue, State, Todo } from "./contract.ts";

export type Packet = typeof PrepareReview.contract.output.Type;
export type Gate = typeof CheckDeliveryReadiness.contract.output.Type;
export type Input = typeof CompleteIssue.contract.input.Type;
export type List<A> = { items: readonly A[]; nextCursor: string | null };
export type Identity = { actor: string; origin: string };
export type Item = typeof Todo.Type;

export const fingerprint = (data: unknown) =>
  createHash("sha256").update(JSON.stringify(data)).digest("hex");
// Keep only the inputs that govern completion. Closing changes the state and
// version, while the approved criteria, review and delivery revision must stand.
function snapshot(packet: Packet, gate: Gate, closeAs?: typeof State.Type) {
  const { issue, acceptanceCriteria, requirements, unansweredQuestions, documents, dependencies } =
    packet.feature;
  const { name, type } = closeAs ?? issue.state;
  return {
    issue: issue.identifier,
    version: issue.version + Number(!!closeAs),
    state: { name, type },
    acceptanceCriteria,
    requirements,
    unansweredQuestions,
    documents,
    dependencies,
    review: packet.review,
    revision: gate.review.revision,
    pullDigest: gate.pullDigest,
    checks: packet.checks,
    files: packet.files,
  };
}

export function completionBlockers(
  approved: Packet,
  gate: Gate,
  evidence: Gate["evidence"],
  packet: Packet,
  verified: Gate,
  closeAs?: typeof State.Type,
) {
  const blockers = obstacles(packet);
  const expected = closeAs
    ? verified.findings.length === 1 && verified.findings[0].code === "issueCompleted"
    : verified.ready;
  if (!expected) blockers.push(...verified.blockers, "Check delivery readiness again.");
  if (fingerprint(snapshot(packet, verified)) !== fingerprint(snapshot(approved, gate, closeAs)))
    blockers.push("The review packet changed.");
  if (!evidence || !sameEvidence(evidence, verified.evidence))
    blockers.push("Evidence changed. Inspect the saved entry.");
  return blockers;
}

export function obstacles(packet: Packet) {
  const blockers = packet.gaps.map((g) => g.path + " " + g.reason);
  if (packet.feature.openDecisions.length) blockers.push("Resolve proposed decisions.");
  if (
    packet.merged !== false ||
    packet.review.status !== "covered" ||
    !packet.review.revision ||
    !packet.review.reviews.length ||
    packet.unresolvedThreads.length
  )
    blockers.push("Verify an open, reviewed pull request without unresolved threads.");
  return blockers;
}

export function plan(
  { delivery, todoIds = [], evidence: draft, approval }: Input,
  identity: Identity,
  packet: Packet,
  gate: Gate,
  states: List<typeof State.Type>,
  detail: {
    identifier: string;
    version: number;
    todos: readonly Item[];
    todoCounts: { total: number };
  },
  replacement: typeof CollectDeliveryEvidence.contract.output.Type | null,
) {
  const blockers = obstacles(packet);
  const { pullRequest, revision } = packet.review;
  const finished = states.items.filter((s) => s.type === "completed");
  const closeAs = finished.length === 1 && !states.nextCursor ? finished[0] : null;
  if (!closeAs) blockers.push("Verify a single completion state.");
  if (
    detail.identifier !== delivery.issue ||
    detail.version !== packet.feature.issue.version ||
    detail.todoCounts.total !== detail.todos.length
  )
    blockers.push("Verify the issue revision and its full to-do list.");
  const todos = detail.todos.filter((t) => !t.done);
  if (todos.length !== todoIds.length || todos.some((t) => !todoIds.includes(t.id)))
    blockers.push("Specify each unfinished to-do exactly once.");
  const evidence = replacement?.preview ?? null;
  if (
    draft &&
    (!replacement?.digest ||
      !evidence ||
      evidence.actor !== identity.actor ||
      evidence.origin !== identity.origin)
  )
    blockers.push("Verify the evidence preview uses this account and origin.");
  const pinned = packet.evidence[0];
  const saved = gate.evidence;
  const changed = pinned?.id !== saved?.id || pinned?.version !== saved?.version;
  const differentDraft = evidence && !sameEvidence(evidence.previous, saved);
  if (packet.evidence.length > 1 || changed || differentDraft)
    blockers.push("Recheck the evidence revisions and duplicate entries.");
  if (
    !gate.pullDigest ||
    !gate.review.reviews.length ||
    gate.review.status !== "covered" ||
    fingerprint(gate.review.revision) !== fingerprint(revision) ||
    (!gate.ready && !gate.findings.length)
  )
    blockers.push("Readiness did not verify this revision.");
  // Only an explicit, individually previewed repair can precede a fresh unmodified gate.
  for (const finding of gate.findings) {
    if (finding.repair === "todos" && todos.length) continue;
    if (finding.repair === "evidence" && evidence) continue;
    blockers.push(finding.message);
  }
  const { issue, acceptanceCriteria, unansweredQuestions, requirements } = packet.feature;
  const preview = {
    ...identity,
    issue: delivery.issue,
    version: issue.version,
    pullRequest,
    head: revision?.head ?? "",
    criteria: acceptanceCriteria,
    questions: unansweredQuestions,
    requirements,
    todos,
    closeAs,
    evidence,
    fixtureHashes: gate.fixtureHashes,
    warning:
      "The tracker locks only the issue version. A concurrent change to to-dos, reviews, evidence or GitHub can leave the issue closed with unmet requirements. Inspect stopped results and reconcile any saved changes. Set acceptNonAtomicClose only if you accept this risk.",
  };
  const digest = fingerprint([
    preview,
    delivery,
    detail.todos,
    packet.evidence,
    gate.evidence?.mediaRevision ?? null,
    snapshot(packet, gate),
    replacement?.digest,
  ]);
  if (
    approval &&
    (approval.digest !== digest ||
      ((draft || gate.fixtureHashes.length) && !approval.fixturesVerified))
  )
    blockers.push("Inspect and approve the current preview and fixtures.");
  return { preview, digest, blockers };
}
