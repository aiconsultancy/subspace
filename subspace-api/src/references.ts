import { Effect, Schema } from "effect";
import { pullRequestFields, resolvePullRequests } from "./github";
import type { Member } from "./identity";
import { chatUploadId, resolveChatUploadWith } from "./media";
import { ChatUpload } from "./media-contract";
import { parsePullRequestReference } from "./project-repositories";
import { PullReview } from "./stores/pull-reviews";
import { readReferenceCards } from "./stores/reference-cards/read";

export const ResolveInput = Schema.Struct({
  references: Schema.Array(Schema.String.check(Schema.isMaxLength(160))).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(50),
  ),
});

const PullRequestCard = Schema.Struct({
  repository: Schema.String,
  ...pullRequestFields,
  review: PullReview,
}).annotate({ identifier: "PullRequestCard" });

export const ReferenceCards = Schema.Struct({
  items: Schema.Array(
    Schema.Union([
      Schema.Struct({
        reference: Schema.String,
        kind: Schema.Literal("chatUpload"),
        status: Schema.Literals(["available", "expired", "missing"]),
        upload: Schema.NullOr(ChatUpload),
      }),
      Schema.Struct({
        reference: Schema.String,
        kind: Schema.Literal("pullRequest"),
        status: Schema.Literals(["available", "missing"]),
        pullRequest: Schema.NullOr(PullRequestCard),
      }),
    ]),
  ),
}).annotate({ identifier: "ReferenceCards" });

/** One card per reference, in order. Text that names no pull request is read as a chat upload. */
export const resolveReferences = (member: Member, refs: readonly string[]) =>
  Effect.gen(function* () {
    const parsed = refs.map((reference) => ({
      reference,
      pull: parsePullRequestReference(reference),
    }));
    const pullCards = yield* resolvePullRequests(
      member,
      parsed.flatMap(({ pull }) => (pull ? [pull] : [])),
    );
    const pulls = new Map(pullCards.map((card) => [`${card.repository}#${card.number}`, card]));
    const cards = yield* readReferenceCards(member, {
      uploads: [
        ...new Set(
          parsed.flatMap(({ reference, pull }) => (pull ? [] : (chatUploadId(reference) ?? []))),
        ),
      ],
    });
    const { byClientId, readableIssues, scoped } = cards.uploads;
    // The rows are read already, so that one rule decides what a reader sees of an upload.
    const media = {
      scopedAccess: () => Effect.succeed(scoped),
      readableIssue: (_member: Member, id: string) => Effect.succeed(readableIssues.get(id)),
    };
    const chats = {
      findByClientId: (_organisationId: string, id: string) => Effect.succeed(byClientId.get(id)),
    };
    const items = yield* Effect.forEach(
      parsed,
      Effect.fnUntraced(function* ({ reference, pull }) {
        if (!pull) return yield* resolveChatUploadWith(media, chats, member, reference);
        const pullRequest = pulls.get(`${pull.repository}#${pull.number}`) ?? null;
        return {
          reference,
          kind: "pullRequest" as const,
          status: pullRequest ? ("available" as const) : ("missing" as const),
          pullRequest,
        };
      }),
    );
    return { items };
  });
