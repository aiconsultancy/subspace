import { act, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { AppProviders } from "@/app/AppProviders.tsx";
import { projectEvidenceKeys } from "@/integrations/project-evidence/keys.ts";
import { holdEdits, loseAnswer, slowRead } from "@/test/issues.ts";
import { createTestServices, signInAs } from "@/test/services.ts";

import { issueKeys } from "./keys.ts";
import { useEditIssue, useMoveIssue } from "./mutations.ts";
import { issueQuery, useIssue } from "./queries.ts";

import type { ReactNode } from "react";

async function setup() {
  const services = createTestServices();
  await signInAs(services);

  return {
    issue: await services.queryClient.fetchQuery(
      issueQuery(services.api, "PLAT-31"),
    ),
    queryClient: services.queryClient,
    wrapper: ({ children }: { readonly children: ReactNode }) => (
      <AppProviders services={services}>{children}</AppProviders>
    ),
  };
}

describe("issue edits", () => {
  it("reads everything that shows the issue again when only the answer was lost", async () => {
    const { issue, queryClient, wrapper } = await setup();

    const evidence = projectEvidenceKeys.list("PLAT", {
      state: "all",
      groupBy: "none",
      addedBy: "anyone",
      q: "",
    });

    const shown = [
      issueKeys.activity(issue.id),
      issueKeys.threads(issue.identifier),
      issueKeys.relations(issue.identifier),
      issueKeys.list({}),
    ];

    for (const read of shown) queryClient.setQueryData(read, []);
    queryClient.setQueryData(evidence, { pages: [], pageParams: [] });
    loseAnswer("patch", issue.identifier, issue.version + 1);
    slowRead(issue.identifier);

    const { result } = renderHook(
      () => {
        useIssue(issue.identifier);

        return useEditIssue(issue.identifier);
      },
      { wrapper },
    );

    await act(async () => {
      await expect(
        result.current.mutateAsync({
          version: issue.version,
          title: "Saved",
        }),
      ).rejects.toMatchObject({ kind: "savedNotRead" });
    });

    // The next edit starts from this version.
    expect(
      queryClient.getQueryData(issueKeys.detail(issue.identifier)),
    ).toMatchObject({ version: issue.version + 1 });
    expect(
      [...shown, evidence].map(
        (read) => queryClient.getQueryState(read)?.isInvalidated,
      ),
    ).toStrictEqual([true, true, true, true, true]);
  });

  it("keeps a newer issue that was read before the answer to a board move", async () => {
    const { issue, queryClient, wrapper } = await setup();
    const detail = issueKeys.detail(issue.identifier);
    const newer = { ...issue, title: "Edited since", version: 9 };
    const { release } = holdEdits(issue.identifier);
    const { result } = renderHook(() => useMoveIssue(), { wrapper });

    await act(async () => {
      const move = result.current.mutateAsync({ issue, state: issue.state });
      queryClient.setQueryData(detail, newer);
      release();
      await move;
    });

    expect(queryClient.getQueryData(detail)).toStrictEqual(newer);
  });
});
