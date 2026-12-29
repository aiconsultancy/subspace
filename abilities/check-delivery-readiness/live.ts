import { Effect } from "effect";
import { accountFor } from "../_subspace/client.ts";
import { CheckReviewClearance } from "../check-review-clearance/contract.ts";
import {
  CheckDeliveryReadiness,
  block,
  type Blocker,
  evidencePin,
  type EvidencePin,
} from "./contract.ts";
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
      const blockers: Blocker[] = [];
      const report = (
        pullDigest: string | null,
        entry?: typeof EvidencePin.Type & { media: readonly { sha256: string }[] },
      ) => ({
        pullDigest,
        ready: blockers.length === 0 && !!review.revision && !!review.reviews.length,
        review,
        issue,
        evidence: entry ? evidencePin(entry) : null,
        evidenceId: entry?.id ?? null,
        fixtureHashes: entry?.media.map((card) => card.sha256).sort() ?? [],
        findings: blockers,
        blockers: blockers.map((b) => b.message),
      });
      if (review.status !== "covered")
        blockers.push(block("Verify independent review coverage. " + review.reason));
      const revision = review.revision;
      // Only recognised Subspace policies produce review requirements and use these presubmits.
      if (!revision || !review.reviews.length) {
        if (!blockers.length) blockers.push(block("Verify the PR revision and reviews."));
        return report(null);
      }
      if (localChecksPassedAt !== revision.head)
        blockers.push(block("Run and confirm local project checks on " + revision.head + "."));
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
        Effect.orElseSucceed(() => ({
          pullDigest: null,
          blockers: [block("Verify GitHub access, checks and PR cards, then retry.")],
        })),
      );
      blockers.push(...checks.blockers);
      return report(checks.pullDigest, entry);
    });
  }),
);
