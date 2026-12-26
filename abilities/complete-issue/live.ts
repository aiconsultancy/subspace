import { Effect } from "effect";
import { accountFor } from "../_subspace/client.ts";
import { pageOf } from "../_subspace/schemas.ts";
import { PrepareReview } from "../prepare-review/contract.ts";
import { CheckDeliveryReadiness, sameEvidence } from "../check-delivery-readiness/contract.ts";
import { CollectDeliveryEvidence } from "../collect-delivery-evidence/contract.ts";
import { CompleteIssue, State, Todo } from "./contract.ts";
import { plan, obstacles, snapshot, fingerprint } from "./plan.ts";
import { Detail, current, readEvidence, closingChecks, runStep, type Outcome } from "./guards.ts";

export const CompleteIssueLive = CompleteIssue.live(
  Effect.gen(function* () {
    const packetFor = yield* PrepareReview;
    const readiness = yield* CheckDeliveryReadiness;
    const evidence = yield* CollectDeliveryEvidence;
    return Effect.fn(function* (input, { secrets }) {
      const { delivery, approval, evidence: draft } = input;
      const account = accountFor(secrets.SUBSPACE_TOKEN);
      const { issue, review } = delivery;
      const path = "/issues/" + encodeURIComponent(issue);
      const [actor, packet, detail] = yield* Effect.all(
        [
          account.identity,
          packetFor({ issue, review }),
          // IssueDetail carries the complete, bounded to-do list on both stores.
          account.get(path, Detail),
        ],
        { concurrency: 3 },
      );
      const { pullRequest, revision } = packet.review;
      const statesPath =
        "/projects/" + encodeURIComponent(packet.feature.issue.projectKey) + "/workflow-states";
      const supplied =
        draft && revision ? { ...draft, issue, head: revision.head, pullRequest } : null;
      const [states, replacement, gate] = yield* Effect.all(
        [
          account.get(statesPath, pageOf(State)),
          supplied ? evidence({ request: { ...supplied, mode: "preview" } }) : Effect.succeed(null),
          readiness(delivery),
        ],
        { concurrency: 3 },
      );
      const result = plan(input, actor, packet, gate, states, detail, replacement);
      const { preview, blockers } = result;
      const { closeAs, todos, version } = preview;
      const steps: Outcome[] = [];
      const finish = (status: (typeof CompleteIssue.contract.output.Type)["status"]) => ({
        ...result,
        status,
        steps,
        observedAt: new Date().toISOString(),
      });
      if (blockers.length || !closeAs) return finish("blocked");
      if (!approval) return finish("preview");

      const execute = Effect.gen(function* () {
        let pin = gate.evidence;
        if (supplied && replacement?.digest) {
          yield* current(account, path, preview);
          const saved = yield* runStep(
            steps,
            "evidence",
            evidence({
              request: {
                ...supplied,
                mode: "publish",
                approvedPreview: replacement.digest,
                fixturesVerified: true,
              },
            }),
            (r) => r.status === "published",
            readEvidence(account, path, preview).pipe(Effect.map(Boolean)),
          );
          if (!saved) return false;
          const record = yield* readEvidence(account, path, preview);
          if (!record) {
            blockers.push("Verify the evidence saved for this PR.");
            return false;
          }
          pin = record;
        }
        for (const todo of todos) {
          yield* current(account, path, preview);
          const done = (t: typeof Todo.Type) =>
            t.id === todo.id && t.done && t.version === todo.version + 1;
          const saved = yield* runStep(
            steps,
            `todo/${todo.id}`,
            account.send(
              "PATCH",
              path + "/todos/" + todo.id,
              { version: todo.version, done: true },
              Todo,
              actor,
            ),
            done,
            account.get(path, Detail).pipe(Effect.map((after) => after.todos.some(done))),
          );
          if (!saved) return false;
        }
        const [final, verified] = yield* Effect.all(
          [packetFor({ issue, review }), readiness(delivery)],
          { concurrency: 2 },
        );
        blockers.push(...obstacles(final), ...verified.blockers);
        if (
          verified.pullDigest !== gate.pullDigest ||
          snapshot(final) !== snapshot(packet) ||
          fingerprint(verified.review.revision) !== fingerprint(revision)
        )
          blockers.push("The review packet changed.");
        if (!pin || !sameEvidence(pin, verified.evidence))
          blockers.push("Evidence changed. Inspect the saved entry.");
        if (blockers.length || !verified.ready) return false;
        const checks = closingChecks(account, path, preview, delivery, detail.todos, verified);
        yield* checks.verify(false);
        const closed = (row: typeof Detail.Type) =>
          row.identifier === issue && row.state.id === closeAs.id && row.version === version + 1;
        const saved = yield* runStep(
          steps,
          "close",
          account.send("PATCH", path, { version, stateId: closeAs.id }, Detail, actor),
          (row) => closed(row) && checks.done(row),
          account.get(path, Detail).pipe(Effect.map(closed)),
        );
        if (!saved) return false;
        yield* checks.verify(true);
        return true;
      });
      const outcome = yield* Effect.result(execute);
      if (outcome._tag === "Success" && outcome.success) return finish("completed");
      if (outcome._tag === "Failure") blockers.push(outcome.failure.reason);
      blockers.push("Stopped. Inspect recorded outcomes and refresh the preview before retrying.");
      return finish("stopped");
    });
  }),
);
