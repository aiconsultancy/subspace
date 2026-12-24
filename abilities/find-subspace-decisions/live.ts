import { accountFor } from "../_subspace/client.ts";
import { Effect } from "effect";
import { pageOf, SubspaceDecision } from "../_subspace/schemas.ts";
import { FindSubspaceDecisions } from "./contract.ts";

const Page = pageOf(SubspaceDecision);

export const FindSubspaceDecisionsLive = FindSubspaceDecisions.live(
  Effect.succeed(({ project, issue, query, status, mine = false, after }, { secrets }) =>
    accountFor(secrets.SUBSPACE_TOKEN)
      .get("/decisions", Page, {
        project,
        issue,
        q: query,
        status,
        assignedToMe: mine ? true : undefined,
        cursor: after,
      })
      .pipe(
        Effect.map(({ items, nextCursor }) => ({
          decisions: items,
          next: nextCursor,
        })),
      ),
  ),
);
