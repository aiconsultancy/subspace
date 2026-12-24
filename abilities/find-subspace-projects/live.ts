import { accountFor } from "../_subspace/client.ts";
import { Effect } from "effect";
import { pageOf, SubspaceProject } from "../_subspace/schemas.ts";
import { FindSubspaceProjects } from "./contract.ts";

const Page = pageOf(SubspaceProject);

export const FindSubspaceProjectsLive = FindSubspaceProjects.live(
  Effect.succeed(({ query, status, after }, { secrets }) =>
    accountFor(secrets.SUBSPACE_TOKEN)
      .get("/projects", Page, { q: query, status, cursor: after })
      .pipe(
        Effect.map(({ items, nextCursor }) => ({
          projects: items,
          next: nextCursor,
        })),
      ),
  ),
);
