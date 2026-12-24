import { accountFor, signed } from "../_subspace/client.ts";
import { Effect, Schema } from "effect";
import { pageOf, SubspaceIssue } from "../_subspace/schemas.ts";
import { SubspaceStateNotFound, SubspaceUserNotFound, UpdateSubspaceIssue } from "./contract.ts";

const Users = pageOf(
  Schema.Struct({
    id: Schema.String,
    username: Schema.NullOr(Schema.String),
  }),
);

const States = pageOf(Schema.Struct({ id: Schema.String, name: Schema.String }));

const isSame = (name: string, other: string | null) => name.toLowerCase() === other?.toLowerCase();

export const UpdateSubspaceIssueLive = UpdateSubspaceIssue.live(
  Effect.succeed(
    Effect.fn(function* (
      { issue, state, assignee, parent, description, agent, ...changes },
      { secrets },
    ) {
      const account = accountFor(secrets.SUBSPACE_TOKEN);
      const path = `/issues/${encodeURIComponent(issue)}`;

      const current = yield* Effect.cached(account.get(path, SubspaceIssue));
      const me = yield* Effect.cached(account.me);
      const stateId = Effect.fnUntraced(function* (name: string) {
        const { projectKey } = yield* current;
        const { items } = yield* account.get(
          `/projects/${encodeURIComponent(projectKey)}/workflow-states`,
          States,
        );
        const found = items.find((each) => isSame(name, each.name));
        return (
          found?.id ??
          (yield* SubspaceStateNotFound.make({
            state: name,
            states: items.map((each) => each.name),
          }))
        );
      });

      const userId = Effect.fnUntraced(function* (username: string) {
        if (username === "me") {
          return (yield* me).userId;
        }
        // Subspace searches in names and email addresses, but not in usernames.
        const { projectKey } = yield* current;
        let cursor: string | null | undefined;
        while (cursor !== null) {
          const page: typeof Users.Type = yield* account.get("/users", Users, {
            project: projectKey,
            limit: "200",
            cursor,
          });
          const found = page.items.find((each) => isSame(username, each.username));
          if (found !== undefined) {
            return found.id;
          }
          cursor = page.nextCursor;
        }
        return yield* SubspaceUserNotFound.make({ username });
      });

      const body = {
        ...changes,
        ...(state === undefined ? {} : { stateId: yield* stateId(state) }),
        ...(assignee === undefined
          ? {}
          : {
              assigneeId: assignee === null ? null : yield* userId(assignee),
            }),
        ...(parent === undefined ? {} : { parentId: parent }),
        ...(description === undefined
          ? {}
          : { description: yield* signed(yield* me, description, agent) }),
      };
      return yield* account.send("PATCH", path, body, SubspaceIssue);
    }),
  ),
);
