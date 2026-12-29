import { accountFor, signed } from "../_subspace/client.ts";
import { Effect, Schema } from "effect";

import { PostSubspaceProjectUpdate } from "./contract.ts";

const Posted = Schema.Struct({
  update: Schema.Struct({ id: Schema.String, createdAt: Schema.String }),
});

export const PostSubspaceProjectUpdateLive = PostSubspaceProjectUpdate.live(
  Effect.succeed(
    Effect.fn(function* ({ project, health, body, agent }, { secrets }) {
      const account = accountFor(secrets.SUBSPACE_TOKEN);
      const { update } = yield* account.send(
        "POST",
        `/projects/${encodeURIComponent(project)}/updates`,
        { health, body: yield* signed(yield* account.me, body, agent) },
        Posted,
      );
      return update;
    }),
  ),
);
