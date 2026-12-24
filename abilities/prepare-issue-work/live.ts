import { Effect, Schema } from "effect";
import { accountFor } from "../_subspace/client.ts";
import { pageOf, SubspaceDecision, SubspaceIssue } from "../_subspace/schemas.ts";
import { ReadSubspaceDecision } from "../read-subspace-decision/contract.ts";
import { Discussion, PrepareIssueWork, ProjectRules, Relations, ReviewRules } from "./contract.ts";

const Detail = Schema.Struct({
  ...SubspaceIssue.fields,
  description: Schema.NullOr(Schema.String),
  parent: Schema.NullOr(Schema.Struct({ identifier: Schema.String })),
  relations: Schema.optionalKey(Relations),
});

const partial = <A, E>(read: Effect.Effect<A, E>) =>
  read.pipe(Effect.catch(() => Effect.succeed(null)));

export const PrepareIssueWorkLive = PrepareIssueWork.live(
  Effect.gen(function* () {
    const readDecision = yield* ReadSubspaceDecision;
    return Effect.fn(function* (
      { issue: reference, commentsAfter, relationsAfter, decisionsAfter },
      { secrets },
    ) {
      const { get } = accountFor(secrets.SUBSPACE_TOKEN);
      const path = "/issues/" + encodeURIComponent(reference);
      const { description, parent, relations: first, ...issue } = yield* get(path, Detail);
      const project = "/projects/" + encodeURIComponent(issue.projectKey);
      const reviews = project + "/review-requirements";
      const comments = path + "/comments";
      const links = path + "/relations";
      const [discussion, relations, page, projectRules, reviewRules] = yield* Effect.all(
        [
          partial(get(comments, Discussion, { cursor: commentsAfter })),
          first && !relationsAfter
            ? Effect.succeed(first)
            : partial(get(links, Relations, { cursor: relationsAfter })),
          partial(
            get("/decisions", pageOf(SubspaceDecision), {
              issue: issue.identifier,
              cursor: decisionsAfter,
              limit: "5",
            }),
          ),
          partial(get(project, ProjectRules)),
          partial(get(reviews, ReviewRules)),
        ],
        { concurrency: 4 },
      );
      const items = yield* Effect.forEach(
        page?.items ?? [],
        Effect.fn(function* (entry) {
          const detail = yield* partial(readDecision({ decision: entry.identifier }));
          return { ...entry, detail };
        }),
        { concurrency: 3 },
      );
      const decisions = page && { items, nextCursor: page.nextCursor };
      const gaps: string[] = [];
      for (const [section, result] of Object.entries({
        discussion,
        relations,
        decisions,
        projectRules,
        reviewRules,
      })) {
        if (!result) gaps.push(section + " unavailable");
        else if ("nextCursor" in result && result.nextCursor)
          gaps.push(section + " has another page");
      }
      for (const item of items)
        if (!item.detail) gaps.push(item.identifier + " detail unavailable");
      const sources = [
        path,
        comments,
        links,
        "/decisions?issue=" + encodeURIComponent(issue.identifier),
        project,
        reviews,
        ...items.map((item) => "/decisions/" + encodeURIComponent(item.identifier)),
      ].map((source) => "/api/v1" + source);
      return {
        issue,
        description,
        parent: parent?.identifier ?? null,
        discussion,
        relations,
        decisions,
        projectRules,
        reviewRules,
        sources,
        gaps,
      };
    });
  }),
);
