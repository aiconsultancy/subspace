import { act, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { AppProviders } from "@/app/AppProviders.tsx";
import { projectEvidenceKeys } from "@/integrations/project-evidence/keys.ts";
import { createTestServices, signInAs } from "@/test/services.ts";

import { fetchIssue } from "./api.ts";
import { issueKeys, issueOrderReads } from "./keys.ts";
import { useCreateIssue } from "./mutations.ts";

import type { ReactNode } from "react";
import type { ProjectEvidenceSnapshot } from "@/integrations/project-evidence/types.ts";

const filters = {
  state: "all",
  groupBy: "tracker",
  addedBy: "anyone",
  q: "",
} as const;

const snapshot: ProjectEvidenceSnapshot = {
  pages: [
    {
      groups: [],
      items: [],
      summary: {
        issuesWithEvidence: 0,
        entries: 0,
        completedWithoutEvidence: 0,
      },
      nextCursor: "accepted-cursor",
    },
  ],
  pageParams: [undefined],
};

describe("refreshing after an issue write", () => {
  it("invalidates both order reads without refreshing unrelated detail panels", async () => {
    const { queryClient } = createTestServices();
    const key = "PLAT-1";

    const reads = [
      issueKeys.detail(key),
      issueKeys.children(key),
      issueKeys.attachments(key),
      issueKeys.issueEvidenceEntry(key, "children"),
      issueKeys.threads(key),
    ];

    for (const read of reads) queryClient.setQueryData(read, []);

    await queryClient.invalidateQueries(issueOrderReads);

    expect(
      reads.map((read) => queryClient.getQueryState(read)?.isInvalidated),
    ).toStrictEqual([true, true, false, false, false]);
  });

  it("retires the continuation in each filter for the created child's project only", async () => {
    const services = createTestServices();
    const { queryClient, api } = services;
    await signInAs(services);
    const tracker = await fetchIssue(api, "PLAT-1");
    const defaults = projectEvidenceKeys.list("PLAT", filters);

    const newest = projectEvidenceKeys.list("PLAT", {
      ...filters,
      groupBy: "none",
    });

    const elsewhere = projectEvidenceKeys.list("MOB", filters);

    for (const key of [defaults, newest, elsewhere])
      queryClient.setQueryData(key, snapshot);

    const wrapper = ({ children }: { readonly children: ReactNode }) => (
      <AppProviders services={services}>{children}</AppProviders>
    );

    const { result } = renderHook(() => useCreateIssue(), { wrapper });

    await act(async () => {
      await result.current.mutateAsync({
        projectId: tracker.projectId,
        parentId: tracker.id,
        title: "A child without evidence",
        summary: "Creating it changes the tracker group's total.",
      });
    });

    const cursor = (key: typeof defaults) =>
      queryClient.getQueryData<ProjectEvidenceSnapshot>(key)?.pages[0]
        ?.nextCursor;

    expect([cursor(defaults), cursor(newest), cursor(elsewhere)]).toStrictEqual(
      [null, null, "accepted-cursor"],
    );
    expect(queryClient.getQueryState(defaults)?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(newest)?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(elsewhere)?.isInvalidated).toBe(false);
  });
});
