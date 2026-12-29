import { accountFor, signed } from "../_subspace/client.ts";
import { DateTime, Effect, Schema } from "effect";
import { SubspaceDecision } from "../_subspace/schemas.ts";
import { ProposeSubspaceDecision } from "./contract.ts";

const Issue = Schema.Struct({ id: Schema.String });

export const ProposeSubspaceDecisionLive = ProposeSubspaceDecision.live(
  Effect.succeed(
    Effect.fn(function* (
      { project, decision, choices, issues = [], agent, ...texts },
      { secrets },
    ) {
      const account = accountFor(secrets.SUBSPACE_TOKEN);
      const me = yield* account.me;
      const issueIds = yield* Effect.forEach(
        issues,
        (issue) =>
          account
            .get(`/issues/${encodeURIComponent(issue)}`, Issue)
            .pipe(Effect.map(({ id }) => id)),
        { concurrency: 4 },
      );
      const [mainIssue] = issueIds;
      const today = (yield* DateTime.now).pipe(
        DateTime.setZone(DateTime.zoneMakeLocal()),
        DateTime.formatIsoDate,
      );
      const body = {
        ...texts,
        projectId: yield* account.projectId(project),
        decision: yield* signed(me, decision, agent),
        status: "proposed",
        decidedOn: today,
        issueIds,
        // Subspace asks the owner of the main issue if an agent has an account of its own,
        // and does not let the agent select a person.
        ...(me.kind === "human" ? { assigneeId: me.userId } : {}),
        ...(me.kind === "agent" && mainIssue !== undefined ? { primaryIssueId: mainIssue } : {}),
        ...(choices === undefined
          ? {}
          : {
              choices: {
                options: choices.options,
                recommendedOptionId: choices.recommended,
              },
            }),
      };
      return yield* account.send("POST", "/decisions", body, SubspaceDecision);
    }),
  ),
);
