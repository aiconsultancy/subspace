import { Effect, Schema } from "effect";
import { accountFor, apiPath } from "../_subspace/client.ts";
import {
  SUBSPACE_ERRORS,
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

type Failure = (typeof SUBSPACE_ERRORS)[number]["Type"];
type Evidence = { sources: string[]; gaps: (typeof Gap.Type)[] };
type Section<A> = Evidence & { value: A | null };

const missing = (gap: typeof Gap.Type): Section<never> => ({
  value: null,
  sources: [],
  gaps: [gap],
});

const collect = <A>(path: string, read: Effect.Effect<A, Failure>) =>
  read.pipe(
    Effect.match({
      onSuccess: (value): Section<A> => ({ value, sources: [path], gaps: [] }),
      onFailure: (error) =>
        missing({
          path,
          reason: error._tag,
          ...(error._tag === "SubspaceRefused" ? { status: error.status } : {}),
        }),
    }),
  );

export const PrepareIssueWorkLive = PrepareIssueWork.live(
  Effect.gen(function* () {
    const readDecision = yield* ReadSubspaceDecision;
    return Effect.fn(function* ({ issue: reference }, { secrets }) {
      const { get } = accountFor(secrets.SUBSPACE_TOKEN);
      const path = "/issues/" + encodeURIComponent(reference);
      const { description, parent, ...issue } = yield* get(path, Detail);
      const project = "/projects/" + encodeURIComponent(issue.projectKey);
      const comments = path + "/comments";

      const section = <A, I>(
        route: string,
        schema: Schema.Codec<A, I>,
        query: Record<string, string> = {},
      ) => collect(apiPath(route, query), get(route, schema, query));
      const page = <A extends { nextCursor: string | null }, I>(
        route: string,
        schema: Schema.Codec<A, I>,
        query: Record<string, string> = {},
      ) =>
        section(route, schema, query).pipe(
          Effect.map((result) => {
            const cursor = result.value?.nextCursor;
            if (!cursor) return result;
            const gap: typeof Gap.Type = {
              path: apiPath(route, { ...query, cursor }),
              reason: "more",
            };
            return { ...result, gaps: [gap] };
          }),
        );

      const discussion = Effect.gen(function* () {
        const roots = yield* page(comments, Discussion);
        const threads = roots.value?.items.filter((root) => root.hasReplies) ?? [];
        const replies = yield* Effect.forEach(
          threads,
          Effect.fn(function* (root, index) {
            const route = comments + "/" + encodeURIComponent(root.id) + "/replies";
            const result =
              index >= expansionLimit
                ? missing({ path: apiPath(route), reason: "threadLimit" })
                : yield* page(route, Discussion);
            return { ...result, root: root.id };
          }),
          { concurrency },
        );
        return { roots, replies };
      });
      const decisions = Effect.gen(function* () {
        const list = yield* page("/decisions", pageOf(SubspaceDecision), {
          issue: issue.identifier,
          limit: String(expansionLimit),
        });
        const details = yield* Effect.forEach(
          list.value?.items ?? [],
          Effect.fn(function* (summary) {
            const result = yield* collect(
              apiPath("/decisions/" + encodeURIComponent(summary.identifier)),
              readDecision({ decision: summary.identifier }),
            );
            const item = result.value
              ? { kind: "detail" as const, value: result.value }
              : { kind: "summary" as const, value: summary };
            return { ...result, item };
          }),
          { concurrency },
        );
        return { list, details };
      });
      const { threads, choices, relations, projectRules, reviewRules } = yield* Effect.all(
        {
          threads: discussion,
          choices: decisions,
          relations: page(path + "/relations", Relations),
          projectRules: section(project, ProjectRules),
          reviewRules: section(project + "/review-requirements", ReviewRules),
        },
        { concurrency },
      );
      const { roots, replies } = threads;
      const { list, details } = choices;
      const evidence = [roots, ...replies, relations, list, ...details, projectRules, reviewRules];
      return {
        issue,
        description,
        parent: parent?.identifier ?? null,
        discussion: roots.value,
        replies: replies.flatMap(({ root, value }) => (value ? [{ root, page: value }] : [])),
        relations: relations.value,
        decisions: list.value && {
          items: details.map((row) => row.item),
          nextCursor: list.value.nextCursor,
        },
        projectRules: projectRules.value,
        reviewRules: reviewRules.value,
        sources: [apiPath(path), ...evidence.flatMap((row) => row.sources)],
        gaps: evidence.flatMap((row) => row.gaps),
      };
    });
  }),
);
