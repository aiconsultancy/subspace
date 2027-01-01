import { expect, test } from "bun:test";
import { Effect } from "effect";
import type { WorkflowBackend } from "./workflow-store-fixture";

export type WorkflowCaseRunner = (
  use: (backend: WorkflowBackend) => Effect.Effect<void, unknown>,
  includeOtherProject?: boolean,
) => Promise<void>;

export function trackerRefreshCases(run: WorkflowCaseRunner) {
  test("refreshes a tracker in another project when a child's state is deleted", () =>
    run(
      (b) =>
        Effect.gen(function* () {
          const tracker = yield* b.seedIssue({
            number: 1,
            project: "other",
            stateId: b.otherStates.todo,
            type: "tracker",
          });
          yield* b.seedIssue({ number: 1, stateId: b.states.waiting, parentId: tracker });

          yield* b.remove(b.members.admin, b.states.waiting, {
            version: 1,
            replacementStateId: b.states.doing,
          });

          expect(yield* b.issue(tracker)).toMatchObject({
            stateId: b.otherStates.doing,
            version: 2,
          });
        }),
      true,
    ));

  test("recovers a stale tracker in another project when a child is renamed", () =>
    run(
      (b) =>
        Effect.gen(function* () {
          const tracker = yield* b.seedIssue({
            number: 1,
            project: "other",
            stateId: b.otherStates.todo,
            type: "tracker",
          });
          const child = yield* b.seedIssue({
            number: 1,
            stateId: b.states.doing,
            parentId: tracker,
          });

          yield* b.renameIssue(b.members.admin, child);

          expect(yield* b.issue(tracker)).toMatchObject({
            stateId: b.otherStates.doing,
            version: 2,
          });
        }),
      true,
    ));

  test("settles both sibling trackers before refreshing their common parent once", () =>
    run((b) =>
      Effect.gen(function* () {
        const { admin } = b.members;
        const { todo, waiting, done } = b.states;
        const parent = yield* b.seedIssue({ number: 1, stateId: todo, type: "tracker" });
        const siblings = yield* Effect.forEach([2, 3], (number) =>
          b.seedIssue({ number, stateId: todo, type: "tracker", parentId: parent }),
        );
        for (const [index, sibling] of siblings.entries()) {
          yield* b.seedIssue({ number: index + 4, stateId: waiting, parentId: sibling });
        }

        yield* b.remove(admin, waiting, { version: 1, replacementStateId: done });

        for (const sibling of siblings) {
          expect(yield* b.issue(sibling)).toMatchObject({ stateId: done, version: 2 });
        }
        const updatedParent = yield* b.issue(parent);
        expect({
          stateId: updatedParent?.stateId,
          version: updatedParent?.version,
          activity: yield* b.activity(parent),
        }).toEqual({ stateId: done, version: 2, activity: ["issue.state-derived"] });
      }),
    ));
}
