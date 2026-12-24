import { Effect } from "effect";
import { CreateSubspaceIssue } from "../create-subspace-issue/contract.ts";
import { FindSubspaceIssues } from "../find-subspace-issues/contract.ts";
import { EnsureSubspaceIssue } from "./contract.ts";

// Two calls at the same moment can both create the issue, because
// Subspace cannot create one on a condition. A lock would only help on one machine.
export const EnsureSubspaceIssueLive = EnsureSubspaceIssue.live(
  Effect.gen(function* () {
    const findIssues = yield* FindSubspaceIssues;
    const createIssue = yield* CreateSubspaceIssue;

    return Effect.fn(function* (input) {
      const { project, title } = input;
      // Unicode case conversion in JavaScript can differ from database search
      // (for example, Greek final sigma). Compare those titles across all pages.
      const query = /^[ -~]+$/u.test(title) ? title : undefined;
      const search = {
        project,
        ...(query === undefined ? {} : { query }),
        type: input.type ?? "issue",
        openOnly: true,
      };
      // The search also gives issues that have the title in another text.
      let page = yield* findIssues(search);
      while (true) {
        const open = page.issues.find((issue) => issue.title.toLowerCase() === title.toLowerCase());
        if (open !== undefined) {
          return { issue: open, created: false };
        }
        if (page.next === null) {
          return { issue: yield* createIssue(input), created: true };
        }
        page = yield* findIssues({ ...search, after: page.next });
      }
    });
  }),
);
