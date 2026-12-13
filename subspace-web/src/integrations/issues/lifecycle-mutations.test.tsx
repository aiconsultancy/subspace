import { act, renderHook } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";

import { AppProviders } from "@/app/AppProviders.tsx";
import { projectEvidenceKeys } from "@/integrations/project-evidence/keys.ts";
import { server } from "@/test/msw-server.ts";
import { createTestServices, signInAs } from "@/test/services.ts";

import { fetchIssue } from "./api.ts";
import { useArchiveIssue, useMoveIssueToProject } from "./mutations.ts";

import type { ReactNode } from "react";

const source = "PLAT";
const destination = "WEB";
const unrelated = "DATA";
const issuePath = "/issues/PLAT-31";

const evidenceFilters = {
  state: "all",
  groupBy: "tracker",
  addedBy: "anyone",
  q: "",
} as const;

async function setup() {
  const services = createTestServices();
  const { queryClient } = services;

  await signInAs(services);
  const issue = await fetchIssue(services.api, "PLAT-31");

  for (const project of [source, destination, unrelated])
    queryClient.setQueryData(
      projectEvidenceKeys.list(project, evidenceFilters),
      { pages: [], pageParams: [] },
    );

  return {
    issue,
    invalidated: (project: string) =>
      queryClient.getQueryState(
        projectEvidenceKeys.list(project, evidenceFilters),
      )?.isInvalidated,
    wrapper: ({ children }: { readonly children: ReactNode }) => (
      <AppProviders services={services}>{children}</AppProviders>
    ),
  };
}

describe("issue lifecycle writes", () => {
  it("invalidates Project evidence only for the archived issue's project", async () => {
    const { issue, invalidated, wrapper } = await setup();

    server.use(
      http.post(`*/api/v1${issuePath}/archive`, () =>
        HttpResponse.json({ ...issue, archivedAt: "2026-01-02T00:00:00Z" }),
      ),
    );

    const { result } = renderHook(() => useArchiveIssue(issue.identifier), {
      wrapper,
    });

    await act(async () => {
      await result.current.mutateAsync(issue.version);
    });

    expect([
      invalidated(source),
      invalidated(destination),
      invalidated(unrelated),
    ]).toStrictEqual([true, false, false]);
  });

  it("invalidates Project evidence for the source and destination of a move", async () => {
    const { issue, invalidated, wrapper } = await setup();

    server.use(
      http.post(`*/api/v1${issuePath}/move`, () =>
        HttpResponse.json({
          issue: { ...issue, identifier: "WEB-21", projectKey: destination },
          moved: [],
        }),
      ),
    );

    const { result } = renderHook(() => useMoveIssueToProject(issue), {
      wrapper,
    });

    await act(async () => {
      await result.current.mutateAsync({
        destinationProjectId: "12345678-9abc-4def-8123-456789abcdef",
        token: "mock-preview-token",
        version: issue.version,
      });
    });

    expect([
      invalidated(source),
      invalidated(destination),
      invalidated(unrelated),
    ]).toStrictEqual([true, true, false]);
  });
});
