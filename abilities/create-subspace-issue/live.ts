import { accountFor, signed } from "../_subspace/client.ts";
import { Effect, Schedule } from "effect";

import { SubspaceIssue } from "../_subspace/schemas.ts";
import { CreateSubspaceIssue } from "./contract.ts";

export const CreateSubspaceIssueLive = CreateSubspaceIssue.live(
  Effect.succeed(
    Effect.fn(function* ({ project, description, parent, agent, ...issue }, { secrets }) {
      const account = accountFor(secrets.SUBSPACE_TOKEN);
      const body = {
        ...issue,
        projectId: yield* account.projectId(project),
        // An issue without a description must also say who wrote it.
        description: yield* signed(yield* account.me, description ?? issue.summary, agent),
        ...(parent === undefined ? {} : { parentId: parent }),
        // Subspace creates one issue for this key, so a second try is safe.
        idempotencyKey: crypto.randomUUID(),
      };
      return yield* account.send("POST", "/issues/idempotent", body, SubspaceIssue).pipe(
        Effect.retry({
          times: 2,
          schedule: Schedule.exponential("300 millis"),
          while: ({ _tag }) => _tag === "SubspaceUnavailable",
        }),
      );
    }),
  ),
);
