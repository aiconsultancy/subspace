import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";

import { projectEvidenceGeneration } from "@/integrations/project-evidence/keys.ts";
import { issueEvidenceEntry } from "@/mocks/fixtures/issues-evidence.ts";
import { server } from "@/test/msw-server.ts";
import { createTestServices, signInAs } from "@/test/services.ts";

import {
  evidenceEntryWasRemoved,
  issueEvidenceQuery,
  refreshIssueEvidenceAfterWrite,
  updateIssueEvidence,
} from "./evidence-cache.ts";
import { issueKeys } from "./keys.ts";

import type { IssueEvidence } from "./types.ts";

describe("issue evidence cache", () => {
  it("invalidates evidence-filtered counts after a write", async () => {
    const services = createTestServices();
    const { queryClient } = services;
    const gaps = issueKeys.count({ project: "PLAT", hasEvidence: "false" });
    const covered = issueKeys.count({ project: "PLAT", hasEvidence: "true" });
    const total = issueKeys.count({ project: "PLAT" });

    queryClient.setQueryData(gaps, 2);
    queryClient.setQueryData(covered, 3);
    queryClient.setQueryData(total, 5);

    await refreshIssueEvidenceAfterWrite(services, "PLAT-8");

    expect(queryClient.getQueryState(gaps)?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(covered)?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(total)?.isInvalidated).toBe(false);
  });

  it("reads the issue by its UUID for its project when no detail is cached", async () => {
    const services = createTestServices();
    const { queryClient } = services;
    const { issueId } = issueEvidenceEntry;
    const moved = projectEvidenceGeneration("MOB").queryKey;

    await signInAs(services);
    queryClient.setQueryData(moved, 0);
    server.use(
      http.get(`*/api/v1/issues/${issueId}`, () =>
        HttpResponse.json({
          id: issueId,
          identifier: "MOB-4",
          projectKey: "MOB",
        }),
      ),
    );

    await refreshIssueEvidenceAfterWrite(services, issueId);

    expect(queryClient.getQueryData(moved)).toBe(1);
  });

  it("keeps a removed entry marked until a complete read lists it again", async () => {
    const key = "PLAT-31";
    const route = `*/api/v1/issues/${key}/evidence`;
    const services = createTestServices();
    const { queryClient } = services;
    const entry = issueEvidenceEntry;
    let items: readonly IssueEvidence[] = [entry];
    let nextCursor: string | null = null;

    const list = http.get(route, () =>
      HttpResponse.json({ items, nextCursor }),
    );

    server.use(list);
    await signInAs(services);

    const read = () =>
      queryClient.query({ ...issueEvidenceQuery(services, key), staleTime: 0 });

    const wasRemoved = () =>
      evidenceEntryWasRemoved(queryClient, key, entry.id);

    await read();

    items = [];
    nextCursor = "next";
    await read();

    nextCursor = null;
    await read();
    expect(wasRemoved()).toBe(true);

    items = [entry];
    nextCursor = "next";
    await read();
    expect(wasRemoved()).toBe(true);

    updateIssueEvidence(services, key, () => [entry]);
    server.use(http.get(route, () => new HttpResponse(null, { status: 503 })));
    await expect(read()).rejects.toMatchObject({ kind: "unavailable" });
    expect(wasRemoved()).toBe(true);

    nextCursor = null;
    server.use(list);
    await read();
    expect(wasRemoved()).toBe(false);
  });
});
