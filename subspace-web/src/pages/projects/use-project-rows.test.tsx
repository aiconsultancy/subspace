import { waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { projectKeys } from "@/integrations/projects/keys.ts";
import { apiErrorFor } from "@/lib/api/errors.ts";
import { projects } from "@/mocks/fixtures/projects.ts";
import { renderWithProviders } from "@/test/render.tsx";
import { createTestServices } from "@/test/services.ts";

import { useProjectRows } from "./use-project-rows.ts";

import type { UpdateRequest, UpdateTransport } from "@/lib/live/transport.ts";

interface ControlledStream {
  readonly request: UpdateRequest;
  readonly end: () => void;
  readonly fail: (error: unknown) => void;
  readonly sendReady: () => void;
}

function controllableTransport() {
  const streams: ControlledStream[] = [];

  const transport: UpdateTransport = {
    open: async (request) => {
      const { promise, resolve, reject } = Promise.withResolvers<undefined>();

      request.signal.addEventListener("abort", () => {
        resolve(undefined);
      });
      streams.push({
        request,
        end: () => {
          resolve(undefined);
        },
        fail: reject,
        sendReady: () => {
          request.onEvent({ event: "ready", data: "{}", id: null });
        },
      });

      await promise;
    },
  };

  return { transport, streams };
}

const sampleProjects = projects.slice(0, 2);

function RowsHarness({ onReconnect }: { readonly onReconnect: () => void }) {
  useProjectRows(sampleProjects, onReconnect);

  return null;
}

describe("useProjectRows", () => {
  it("skips full invalidation on routine SSE rotation and still refetches after a genuine failure", async () => {
    const { transport, streams } = controllableTransport();
    const services = createTestServices({ transport });
    const invalidateSpy = vi.spyOn(services.queryClient, "invalidateQueries");
    const onReconnect = vi.fn<() => void>();

    services.live.start();
    renderWithProviders(<RowsHarness onReconnect={onReconnect} />, services);

    await waitFor(() => {
      expect(streams).toHaveLength(1);
    });

    streams[0]?.sendReady();
    // Clean server-side rotation (no error, sawReady was true).
    streams[0]?.end();

    await waitFor(() => {
      expect(streams).toHaveLength(2);
    });

    streams[1]?.sendReady();

    expect(onReconnect).not.toHaveBeenCalled();
    expect(invalidateSpy).not.toHaveBeenCalledWith({
      queryKey: projectKeys.perProject,
    });

    // Now simulate a genuine stream failure -> reconnect must refetch all projects.
    streams[1]?.fail(apiErrorFor(503, null));

    await waitFor(
      () => {
        expect(streams).toHaveLength(3);
      },
      { timeout: 3000 },
    );

    streams[2]?.sendReady();

    await waitFor(() => {
      expect(onReconnect).toHaveBeenCalledTimes(1);
    });

    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: projectKeys.perProject,
    });
  });
});
