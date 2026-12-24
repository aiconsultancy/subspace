import { Effect } from "effect";
import { accountFor } from "../_subspace/client.ts";
import { CheckReviewClearance } from "../check-review-clearance/contract.ts";
import { CheckDeliveryReadiness } from "./contract.ts";
import { tracker } from "./tracker.ts";
import { inspect } from "./checks.ts";

export const CheckDeliveryReadinessLive = CheckDeliveryReadiness.live(
  Effect.gen(function* () {
    const clearance = yield* CheckReviewClearance;
    return Effect.fn(function* (
      { issue, review: input, requiredChecks = [], localChecksPassedAt, maintainerReadAt },
      { secrets },
    ) {
      const review = yield* clearance(input);
      const blockers: string[] = [];
      if (review.status !== "covered")
        blockers.push("Verify independent review coverage. " + review.reason);
      const revision = review.revision;
      // Only recognised Subspace policies produce review requirements and use these presubmits.
      if (!revision || !review.reviews.length)
        return { ready: false, issue, review, evidenceId: null, blockers };
      if (localChecksPassedAt !== revision.head)
        blockers.push("Run and confirm local project checks on " + revision.head + ".");
      const { entry, blockers: more } = yield* tracker(
        accountFor(secrets.SUBSPACE_TOKEN).get,
        issue,
        review.pullRequest,
        revision.head,
      );
      blockers.push(...more);
      const checks = yield* Effect.tryPromise((signal) =>
        inspect(
          {
            repository: input.repository,
            pullRequest: input.pullRequest,
            revision,
            issue,
            required: requiredChecks,
            maintainerRead: maintainerReadAt === revision.head,
            media: entry?.media ?? [],
          },
          signal,
        ),
      ).pipe(
        Effect.orElseSucceed(() => ["Verify GitHub access, checks and PR cards, then retry."]),
      );
      blockers.push(...checks);
      return {
        ready: blockers.length === 0,
        review,
        issue,
        evidenceId: entry?.id ?? null,
        blockers,
      };
    });
  }),
);
