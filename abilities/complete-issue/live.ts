import { Effect } from "effect";
import { accountFor } from "../_subspace/client.ts";
import { pageOf } from "../_subspace/schemas.ts";
import { PrepareReview } from "../prepare-review/contract.ts";
import { CheckDeliveryReadiness } from "../check-delivery-readiness/contract.ts";
import { CollectDeliveryEvidence } from "../collect-delivery-evidence/contract.ts";
import { CompleteIssue, State, Todo } from "./contract.ts";
import { plan, completionBlockers } from "./plan.ts";
import { Detail, current, readEvidence, closingChecks, runStep, type Outcome } from "./guards.ts";

export const CompleteIssueLive = CompleteIssue.live(
  Effect.gen(function* () {
    const packetFor = yield* PrepareReview;
    const readiness = yield* CheckDeliveryReadiness;
    const evidence = yield* CollectDeliveryEvidence;
    return (input, { secrets }) => {
      const account = accountFor(secrets.SUBSPACE_TOKEN);
      return account.withSession(
        Effect.fn(function* (actor) {
          const { delivery, approval, evidence: draft } = input;
          const { issue, review } = delivery;
          const path = "/issues/" + encodeURIComponent(issue);
          const [packet, detail] = yield* Effect.all(
            [
              packetFor({ issue, review }),
              // IssueDetail carries the complete, bounded to-do list on both stores.
              account.pinnedGet(actor, path, Detail),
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
              account.pinnedGet(actor, statesPath, pageOf(State)),
              supplied
                ? evidence({ request: { ...supplied, mode: "preview" } })
                : Effect.succeed(null),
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
            const checks = closingChecks(account, path, preview, delivery, detail.todos, gate);
            const guard = Effect.all([current(account, path, preview), checks.revisionCheck], {
              concurrency: 2,
            });
            if (supplied && replacement?.digest) {
              yield* guard;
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
                readEvidence(account, path, preview).pipe(
                  Effect.map((entry) => {
                    const previous = replacement.preview?.previous;
                    return (
                      !!entry &&
                      (!previous ||
                        entry.version > previous.version ||
                        entry.mediaRevision > previous.mediaRevision)
                    );
                  }),
                ),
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
              yield* guard;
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
                account
                  .pinnedGet(actor, path, Detail)
                  .pipe(Effect.map((after) => after.todos.some(done))),
              );
              if (!saved) return false;
            }
            // Re-run the same review and readiness policies after closing. The *only*
            // expected blocker is that the issue is now completed.
            const verifyDelivery = Effect.fn(function* (closed: boolean) {
              const [final, verified] = yield* Effect.all(
                [packetFor({ issue, review }), readiness(delivery)],
                { concurrency: 2 },
              );
              blockers.push(
                ...completionBlockers(
                  packet,
                  gate,
                  pin,
                  final,
                  verified,
                  closed ? closeAs : undefined,
                ),
              );
              if (!blockers.length) yield* checks.verify(closed, pin);
              return !blockers.length;
            });
            if (!(yield* verifyDelivery(false))) return false;
            const closed = (row: typeof Detail.Type) =>
              row.identifier === issue &&
              row.state.id === closeAs.id &&
              row.version === version + 1;
            const saved = yield* runStep(
              steps,
              "close",
              account.send("PATCH", path, { version, stateId: closeAs.id }, Detail, actor),
              (row) => closed(row) && checks.done(row),
              account.pinnedGet(actor, path, Detail).pipe(Effect.map(closed)),
            );
            if (!saved) return false;
            return yield* verifyDelivery(true);
          });
          const outcome = yield* Effect.result(execute);
          if (outcome._tag === "Success" && outcome.success) return finish("completed");
          if (outcome._tag === "Failure") blockers.push(outcome.failure.reason);
          blockers.push(
            "Stopped. Inspect recorded outcomes and refresh the preview before retrying.",
          );
          return finish("stopped");
        }),
      );
    };
  }),
);
