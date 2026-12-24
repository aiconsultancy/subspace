import { Effect, Schema } from "effect";
import { accountFor, apiPath } from "../_subspace/client.ts";
import {
  Discussion,
  ProjectRules,
  Relations,
  ReviewRules,
  pageOf,
  SubspaceDecision,
  SubspaceIssue,
} from "../_subspace/schemas.ts";
import { ReadSubspaceDecision } from "../read-subspace-decision/contract.ts";
import { PrepareIssueWork, type Gap } from "./contract.ts";

const Detail = Schema.Struct({
  ...SubspaceIssue.fields,
  description: Schema.NullOr(Schema.String),
  parent: Schema.NullOr(Schema.Struct({ identifier: Schema.String })),
});

const expansionLimit = 5;
const concurrency = 3;

export const PrepareIssueWorkLive = PrepareIssueWork.live(
  Effect.gen(function* () {
    const readDecision = yield* ReadSubspaceDecision;
    return Effect.fn(function* ({ issue: reference }, { secrets }) {
      const { get } = accountFor(secrets.SUBSPACE_TOKEN);
      const path = "/issues/" + encodeURIComponent(reference);
      const { description, parent, ...issue } = yield* get(path, Detail);
      const project = "/projects/" + encodeURIComponent(issue.projectKey);
      const comments = path + "/comments";
      const sources = [apiPath(path)];
      const gaps: (typeof Gap.Type)[] = [];

      // Keep the result and its provenance together, including failed expansions.
      const collect = <
        A,
        E extends {
          _tag: "SubspaceRefused" | "SubspaceNotConnected" | "SubspaceUnavailable";
          status?: number;
        },
      >(
        route: string,
        read: Effect.Effect<A, E>,
      ) =>
        read.pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              sources.push(apiPath(route));
            }),
          ),
          Effect.catch((error) => {
            gaps.push({
              path: apiPath(route),
              reason: error._tag,
              ...(error.status ? { status: error.status } : {}),
            });
            return Effect.succeed(null);
          }),
        );
      const page = <A extends { nextCursor: string | null }, I>(
        route: string,
        schema: Schema.Codec<A, I>,
      ) =>
        collect(route, get(route, schema)).pipe(
          Effect.map((result) => {
            if (result?.nextCursor) {
              const join = route.includes("?") ? "&" : "?";
              gaps.push({
                path: apiPath(route) + join + "cursor=" + encodeURIComponent(result.nextCursor),
                reason: "more",
              });
            }
            return result;
          }),
        );

      const discussion = Effect.gen(function* () {
        const roots = yield* page(comments, Discussion);
        const threads = roots?.items.filter((root) => root.hasReplies || root.replyCount > 0) ?? [];
        const replies = yield* Effect.forEach(
          threads,
          Effect.fn(function* (root, index) {
            const route = comments + "/" + encodeURIComponent(root.id) + "/replies";
            if (index >= expansionLimit) {
              gaps.push({ path: apiPath(route), reason: "threadLimit" });
              return null;
            }
            const result = yield* page(route, Discussion);
            return result && { root: root.id, page: result };
          }),
          { concurrency },
        );
        return { discussion: roots, replies: replies.filter((row) => row !== null) };
      });
      const decisions = Effect.gen(function* () {
        const route =
          "/decisions?issue=" + encodeURIComponent(issue.identifier) + "&limit=" + expansionLimit;
        const list = yield* page(route, pageOf(SubspaceDecision));
        if (!list) return null;
        const items = yield* Effect.forEach(
          list.items,
          Effect.fn(function* (summary) {
            const detail = yield* collect(
              "/decisions/" + encodeURIComponent(summary.identifier),
              readDecision({ decision: summary.identifier }),
            );
            return detail ?? summary;
          }),
          { concurrency },
        );
        return { items, nextCursor: list.nextCursor };
      });

      const { threads, ...sections } = yield* Effect.all(
        {
          threads: discussion,
          relations: page(path + "/relations", Relations),
          decisions,
          projectRules: collect(project, get(project, ProjectRules)),
          reviewRules: collect(
            project + "/review-requirements",
            get(project + "/review-requirements", ReviewRules),
          ),
        },
        { concurrency },
      );
      return {
        issue,
        description,
        parent: parent?.identifier ?? null,
        ...threads,
        ...sections,
        sources: sources.sort(),
        gaps: gaps.sort((a, b) => a.path.localeCompare(b.path)),
      };
    });
  }),
);
