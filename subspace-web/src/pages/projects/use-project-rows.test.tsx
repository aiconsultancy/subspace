import { waitFor } from "@testing-library/react";
import { describe, expect, it, onTestFinished } from "vitest";

import { projectKeys } from "@/integrations/projects/keys.ts";
import { projects } from "@/mocks/fixtures/projects.ts";
import { liveTestTransport } from "@/test/live-transport.ts";
import { renderWithProviders } from "@/test/render.tsx";
import { createTestServices, signInAs } from "@/test/services.ts";

import { useProjectRows } from "./use-project-rows.ts";

const sampleProjects = projects.slice(0, 2);

function RowsHarness() {
  useProjectRows(sampleProjects);

  return null;
}

describe("useProjectRows", () => {
  it("reads the progress of every project again after events were lost", async () => {
    const live = liveTestTransport();
    const services = createTestServices({ transport: live.transport });
    const client = services.queryClient;

    await signInAs(services);
    renderWithProviders(<RowsHarness />, services);
    onTestFinished(services.live.start());

    const readAt = () =>
      client
        .getQueriesData({ queryKey: projectKeys.perProject })
        .map(([queryKey]) => client.getQueryState(queryKey)?.dataUpdateCount);

    await waitFor(() => {
      expect(readAt()).toStrictEqual([1, 1]);
      expect(live.watched()).toHaveLength(2);
    });
    live.reconnect();
    await waitFor(() => expect(readAt()).toStrictEqual([2, 2]));
  });
});
