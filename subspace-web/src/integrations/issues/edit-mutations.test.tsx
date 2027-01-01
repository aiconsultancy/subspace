import { act, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { AppProviders } from "@/app/AppProviders.tsx";
import { projectEvidenceKeys } from "@/integrations/project-evidence/keys.ts";
import { holdEdits, holdReads, loseAnswer } from "@/test/issues.ts";
import { createTestServices, signInAs } from "@/test/services.ts";

import { issueKeys } from "./keys.ts";
import { useCreateIssue, useEditIssue, useMoveIssue } from "./mutations.ts";
import { issueQuery, useIssue } from "./queries.ts";

import type { ReactNode } from "react";

async function setup() {
  const services = createTestServices();
  await signInAs(services);

  const read = async (key: string) =>
    services.queryClient.fetchQuery(issueQuery(services.api, key));

  return {
    issue: await read("PLAT-31"),
    read,
    queryClient: services.queryClient,
    wrapper: ({ children }: { readonly children: ReactNode }) => (
      <AppProviders services={services}>{children}</AppProviders>
    ),
  };
}

describe("issue edits", () => {
  it("reads everything that shows the issue again when only the answer was lost", async () => {
    const { issue, read, queryClient, wrapper } = await setup();
    const other = await read("PLAT-21");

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
    const { started, release } = holdReads(issue.identifier);

    const { result } = renderHook(
      () => {
        useIssue(issue.identifier);

        return useEditIssue(issue.identifier);
      },
      { wrapper },
    );

    await act(async () => {
      const edit = result.current.mutateAsync({
        version: issue.version,
        title: "Saved",
      });

      await started;
      // The next edit starts from the saved version, so this one waits for it.
      expect(queryClient.isMutating()).toBe(1);
      release();
      await expect(edit).rejects.toMatchObject({ kind: "savedNotRead" });
    });

    expect(
      queryClient.getQueryData(issueKeys.detail(issue.identifier)),
    ).toMatchObject({ version: issue.version + 1 });
    expect(
      [...shown, evidence].map(
        (read) => queryClient.getQueryState(read)?.isInvalidated,
      ),
    ).toStrictEqual([true, true, true, true, true]);
    expect(
      queryClient.getQueryState(issueKeys.detail(other.identifier)),
    ).toMatchObject({ isInvalidated: false });
  });

  it("keeps the saved version of a board move whose answer was lost", async () => {
    const { issue, read, queryClient, wrapper } = await setup();
    const { state } = await read("PLAT-21");
    queryClient.setQueryData(issueKeys.list({}), [issue]);
    loseAnswer("patch", issue.identifier, 2);
    const { result } = renderHook(() => useMoveIssue(), { wrapper });

    await act(async () => result.current.mutateAsync({ issue, state }));

    const moved = { ...issue, state, version: 2 };

    expect(queryClient.getQueryData(issueKeys.list({}))).toStrictEqual([moved]);

    // The next move sends what the list holds, and the API takes its version.
    await act(async () =>
      result.current.mutateAsync({ issue: moved, state: issue.state }),
    );
    expect(queryClient.getQueryData(issueKeys.list({}))).toMatchObject([
      { state: issue.state, version: 3 },
    ]);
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

  it("keeps a newer issue that was read before the answer to its creation", async () => {
    const { issue, queryClient, wrapper } = await setup();
    const newer = { ...issue, identifier: "PLAT-42", version: 9 };
    queryClient.setQueryData(issueKeys.detail("PLAT-42"), newer);
    const { result } = renderHook(() => useCreateIssue(), { wrapper });

    await act(async () => {
      const created = await result.current.mutateAsync({
        projectId: issue.projectId,
        title: "New issue",
        summary: "A fixture issue.",
      });

      expect(created.identifier).toBe("PLAT-42");
    });

    expect(queryClient.getQueryData(issueKeys.detail("PLAT-42"))).toStrictEqual(
      newer,
    );
  });
});
