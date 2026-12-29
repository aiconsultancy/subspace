import { accountFor } from "../_subspace/client.ts";
import { Effect, Schema } from "effect";
import { pageOf, SubspaceComment, SubspaceIssue } from "../_subspace/schemas.ts";
import { ReadSubspaceIssue } from "./contract.ts";

const Detail = Schema.Struct({
  ...SubspaceIssue.fields,
  description: Schema.NullOr(Schema.String),
  parent: Schema.NullOr(Schema.Struct({ identifier: Schema.String })),
  children: SubspaceIssue.pipe(pageOf, Schema.NullOr),
});

const Comments = pageOf(SubspaceComment);

export const ReadSubspaceIssueLive = ReadSubspaceIssue.live(
  Effect.succeed(
    Effect.fn(function* ({ issue: reference, commentsAfter }, { secrets }) {
      const account = accountFor(secrets.SUBSPACE_TOKEN);
      const path = `/issues/${encodeURIComponent(reference)}`;
      const [detail, { items, nextCursor }] = yield* Effect.all(
        [
          account.get(path, Detail),
          account.get(`${path}/comments`, Comments, { cursor: commentsAfter }),
        ],
        { concurrency: "unbounded" },
      );
      const { description, parent, children, ...issue } = detail;
      return {
        issue,
        description,
        parent: parent?.identifier ?? null,
        children: children?.items ?? [],
        comments: items,
        nextComments: nextCursor,
      };
    }),
  ),
);
