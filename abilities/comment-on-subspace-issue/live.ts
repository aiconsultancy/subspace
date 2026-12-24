import { accountFor, signed } from "../_subspace/client.ts";
import { Effect, Schema } from "effect";

import { CommentOnSubspaceIssue } from "./contract.ts";

const Added = Schema.Struct({
  id: Schema.String,
  createdAt: Schema.String,
});

export const CommentOnSubspaceIssueLive = CommentOnSubspaceIssue.live(
  Effect.succeed(
    Effect.fn(function* ({ issue, body, needsAttention = false, agent }, { secrets }) {
      const account = accountFor(secrets.SUBSPACE_TOKEN);
      return yield* account.send(
        "POST",
        `/issues/${encodeURIComponent(issue)}/comments`,
        { body: yield* signed(yield* account.me, body, agent), needsAttention },
        Added,
      );
    }),
  ),
);
