import { Effect } from "effect";
import { accountFor } from "../_subspace/client.ts";
import { pageOf } from "../_subspace/schemas.ts";
import { sections } from "../_subspace/sections.ts";
import { CheckReviewClearance } from "../check-review-clearance/contract.ts";
import { PrepareFeatureWork } from "../prepare-feature-work/contract.ts";
import { Evidence, PrepareReview } from "./contract.ts";
import { inspect } from "./packet.ts";

export const PrepareReviewLive = PrepareReview.live(
  Effect.gen(function* () {
    const featureBrief = yield* PrepareFeatureWork;
    const clearance = yield* CheckReviewClearance;
    return Effect.fn(function* (input, { secrets }) {
      const { page } = sections(accountFor(secrets.SUBSPACE_TOKEN).get);
      const { issue } = input;
      const [feature, review, records] = yield* Effect.all(
        [
          featureBrief({ issue }),
          clearance(input.review),
          page("/issues/" + issue + "/evidence", pageOf(Evidence), { limit: "100" }),
        ],
        { concurrency: 3 },
      );
      const packet = yield* Effect.promise((signal) => inspect(input, review, signal));
      if (feature.issue.identifier !== issue)
        packet.gaps.push({ path: issue, reason: "issueChanged" });
      return {
        ...packet,
        feature,
        review,
        evidence:
          records.value?.items.filter(
            (e) => e.pullRequestUrl?.toLowerCase() === review.pullRequest.toLowerCase(),
          ) ?? [],
        observedAt: new Date().toISOString(),
        sources: [...feature.sources, ...records.sources, ...packet.sources],
        gaps: [...feature.gaps, ...records.gaps, ...packet.gaps],
      };
    });
  }),
);
