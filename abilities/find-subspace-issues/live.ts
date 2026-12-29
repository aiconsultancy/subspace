import { accountFor } from "../_subspace/client.ts";
import { Effect } from "effect";
import { pageOf, SubspaceIssue } from "../_subspace/schemas.ts";
import { FindSubspaceIssues } from "./contract.ts";

const OPEN = ["triage", "backlog", "unstarted", "started"];

const Page = pageOf(SubspaceIssue);

export const FindSubspaceIssuesLive = FindSubspaceIssues.live(
  Effect.succeed(
    (
      { project, query, type, includeArchived, openOnly = false, mine = false, parent, after },
      { secrets },
    ) =>
      accountFor(secrets.SUBSPACE_TOKEN)
        .get("/issues", Page, {
          project,
          q: query,
          type,
          includeArchived,
          stateType: openOnly ? OPEN : undefined,
          assignee: mine ? "me" : undefined,
          parent,
          cursor: after,
        })
        .pipe(
          Effect.map(({ items, nextCursor }) => ({
            issues: items,
            next: nextCursor,
          })),
        ),
  ),
);
