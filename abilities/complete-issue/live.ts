import { createHash } from "node:crypto";
import { Effect, Schema } from "effect";
import { accountFor } from "../_subspace/client.ts";
import { pageOf, SubspaceIssue } from "../_subspace/schemas.ts";
import { PrepareReview } from "../prepare-review/contract.ts";
import { CheckDeliveryReadiness } from "../check-delivery-readiness/contract.ts";
import { CollectDeliveryEvidence } from "../collect-delivery-evidence/contract.ts";
import { CompleteIssue, State, Todo, type Step } from "./contract.ts";

const Records = pageOf(
  Schema.Struct({
    id: Schema.String,
    version: Schema.Int,
    title: Schema.String,
    note: Schema.NullOr(Schema.String),
    pullRequestUrl: Schema.NullOr(Schema.String),
    commitSha: Schema.NullOr(Schema.String),
    media: Schema.Array(Schema.Struct({ sha256: Schema.String })),
  }),
);
const Detail = Schema.Struct({ ...SubspaceIssue.fields, state: State });
const fingerprint = (data: unknown) =>
  createHash("sha256").update(JSON.stringify(data)).digest("hex");
type Packet = typeof PrepareReview.contract.output.Type;
const snapshot = ({ feature: { observedAt: _, ...feature }, review, files, checks }: Packet) =>
  fingerprint({ feature, review, files, checks });
function obstacles(packet: Packet) {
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
export const CompleteIssueLive = CompleteIssue.live(
  Effect.gen(function* () {
    const packetFor = yield* PrepareReview;
    const readiness = yield* CheckDeliveryReadiness;
    const evidence = yield* CollectDeliveryEvidence;
    return Effect.fn(function* (
      { delivery, todoIds = [], approval, evidence: draft },
      { secrets },
    ) {
      const account = accountFor(secrets.SUBSPACE_TOKEN);
      const { issue, review } = delivery;
      const path = "/issues/" + issue;
      const actor = yield* account.me;
      const origin = (yield* account.connect).base.origin;
      const packet = yield* packetFor({ issue, review });
      const blockers = obstacles(packet);
      const { pullRequest, revision } = packet.review;
      const head = revision?.head ?? "";
      const { projectKey, version } = packet.feature.issue;
      const statesPath = "/projects/" + encodeURIComponent(projectKey) + "/workflow-states";
      const states = yield* account.get(statesPath, pageOf(State));
      const finished = states.items.filter((s) => s.type === "completed");
      const closeAs = finished.length === 1 && !states.nextCursor ? finished[0] : null;
      if (!closeAs) blockers.push("Verify a single completion state.");
      const list = yield* account.get(path + "/todos", pageOf(Todo));
      const todos = list.items.filter((t) => todoIds.includes(t.id) && !t.done);
      if (
        list.nextCursor ||
        todos.length !== todoIds.length ||
        list.items.some((t) => !t.done && !todoIds.includes(t.id))
      )
        blockers.push("Specify each unfinished to-do exactly once.");
      const matching = packet.evidence.filter(
        (e) => e.pullRequestUrl?.toLowerCase() === pullRequest.toLowerCase(),
      );
      if (matching.length > 1) blockers.push("Reconcile duplicate evidence entries.");
      const supplied = draft && revision ? { ...draft, issue, head, pullRequest } : null;
      const replacement = supplied
        ? yield* evidence({ request: { ...supplied, mode: "preview" } })
        : null;
      if (draft && (!replacement?.digest || !replacement.preview))
        blockers.push("Recheck evidence preview.");
      const gate = yield* readiness(delivery);
      if (
        !gate.review.reviews.length ||
        gate.review.status !== "covered" ||
        fingerprint(gate.review.revision) !== fingerprint(revision) ||
        (!gate.ready && !gate.blockers.length)
      )
        blockers.push("Readiness did not verify this revision.");
      // A new blocker always stops the plan. Only explicit repairs may precede the final, unmodified gate.
      for (const reason of gate.blockers) {
        if (todos.length && reason === "Finish outstanding issue to-dos.") continue;
        if (
          replacement?.preview &&
          ((matching.length === 0 &&
            reason === "Keep exactly one evidence entry for this PR on the issue.") ||
            reason === "Update stale evidence to the current PR head." ||
            reason === "Record the checks and results in the evidence note." ||
            reason === "Match the PR cards to the evidence screenshots.")
        )
          continue;
        blockers.push(reason);
      }
      const preview = {
        actor: actor.userId,
        origin,
        issue,
        version,
        pullRequest,
        head,
        criteria: packet.feature.acceptanceCriteria,
        questions: packet.feature.unansweredQuestions,
        requirements: packet.feature.requirements,
        todos,
        closeAs,
        evidence: replacement?.preview ?? null,
      };
      const digest = fingerprint([
        preview,
        delivery,
        list.items,
        packet.evidence,
        snapshot(packet),
        replacement?.digest,
      ]);
      const steps: (typeof Step.Type)[] = [];
      const finish = (status: (typeof CompleteIssue.contract.output.Type)["status"]) => ({
        status,
        preview,
        digest,
        blockers,
        steps,
        observedAt: new Date().toISOString(),
      });
      if (approval && (approval.digest !== digest || (draft && !approval.fixturesVerified)))
        blockers.push("Inspect and approve the current preview and fixtures.");
      if (blockers.length || !closeAs) return finish("blocked");
      if (!approval) return finish("preview");

      const current = Effect.gen(function* () {
        const me = yield* account.me;
        const now = yield* account.get(path, Detail);
        return (
          (yield* account.connect).base.origin === origin &&
          me.userId === actor.userId &&
          now.identifier === issue &&
          now.version === version &&
          !now.blocked &&
          now.state.type === packet.feature.issue.state.type
        );
      });
      // Check persisted content even after a lost reply. Observation never authorises continuing.
      const approvedRecord = Effect.gen(function* () {
        const expected = replacement?.preview;
        if (!expected) return matching[0];
        const records = yield* account.get(path + "/evidence", Records, { limit: "100" });
        const entries = records.items.filter(
          (e) => e.pullRequestUrl?.toLowerCase() === pullRequest.toLowerCase(),
        );
        const entry = entries[0];
        if (
          records.nextCursor ||
          entries.length !== 1 ||
          !entry ||
          entry.commitSha !== head ||
          (expected.previous && expected.previous.id !== entry.id) ||
          entry.title !== expected.title ||
          entry.note !== expected.note ||
          fingerprint(entry.media.map((m) => m.sha256).sort()) !==
            fingerprint(expected.cards.map((c) => c.sha256).sort())
        )
          return undefined;
        return entry;
      });
      const execute = Effect.gen(function* () {
        if (!(yield* current)) return false;
        if (supplied && replacement?.digest) {
          const outcome = yield* Effect.option(
            evidence({
              request: {
                ...supplied,
                mode: "publish",
                approvedPreview: replacement.digest,
                fixturesVerified: true,
              },
            }),
          );
          steps.push({ action: "evidence", status: "uncertain" });
          const observed = yield* approvedRecord;
          if (outcome._tag === "None" || outcome.value.status !== "published" || !observed) {
            if (observed) steps[steps.length - 1] = { action: "evidence", status: "observed" };
            blockers.push("Inspect evidence before attempting a new preview.");
            return false;
          }
          steps[steps.length - 1] = { action: "evidence", status: "done" };
        }
        for (const todo of todos) {
          if (!(yield* current)) return false;
          const action = "todo/" + todo.id;
          const saved = yield* Effect.result(
            account.send(
              "PATCH",
              path + "/todos/" + todo.id,
              { version: todo.version, done: true },
              Todo,
              origin,
            ),
          );
          if (saved._tag === "Success" && saved.success.id === todo.id && saved.success.done) {
            steps.push({ action, status: "done" });
            continue;
          }
          steps.push({
            action,
            status:
              saved._tag === "Failure" && saved.failure._tag === "SubspaceRefused"
                ? "refused"
                : "uncertain",
          });
          const after = yield* account.get(path + "/todos", pageOf(Todo));
          if (after.items.some((t) => t.id === todo.id && t.done && t.version === todo.version + 1))
            steps[steps.length - 1] = { action, status: "observed" };
          return false;
        }
        const final = yield* packetFor({ issue, review });
        blockers.push(...obstacles(final));
        if (snapshot(final) !== snapshot(packet)) blockers.push("The review packet changed.");
        const verified = yield* readiness(delivery);
        blockers.push(...verified.blockers);
        const record = yield* approvedRecord;
        const pinned = final.evidence.find((e) => e.id === verified.evidenceId);
        if (!record || !pinned || record.id !== pinned.id || record.version !== pinned.version)
          blockers.push("Evidence changed. Inspect the saved entry.");
        if (
          blockers.length ||
          !verified.ready ||
          !verified.evidenceId ||
          fingerprint(verified.review.revision) !== fingerprint(revision) ||
          !(yield* current)
        )
          return false;
        const saved = yield* Effect.result(
          account.send("PATCH", path, { version, stateId: closeAs.id }, Detail, origin),
        );
        if (
          saved._tag === "Success" &&
          saved.success.identifier === issue &&
          saved.success.state.id === closeAs.id
        ) {
          steps.push({ action: "close", status: "done" });
          return true;
        }
        steps.push({
          action: "close",
          status:
            saved._tag === "Failure" && saved.failure._tag === "SubspaceRefused"
              ? "refused"
              : "uncertain",
        });
        const after = yield* account.get(path, Detail);
        if (after.state.id === closeAs.id)
          steps[steps.length - 1] = { action: "close", status: "observed" };
        return false;
      });
      if (yield* execute.pipe(Effect.orElseSucceed(() => false))) return finish("completed");
      blockers.push(
        "Stopped. Check the recorded outcomes and refresh the preview before retrying.",
      );
      return finish("stopped");
    });
  }),
);
