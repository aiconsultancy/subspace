import { useServices } from "@/app/services-context.ts";
import { documentReads } from "@/integrations/documents/read-keys.ts";
import { issueKeys } from "@/integrations/issues/keys.ts";
import { useSessionMutation } from "@/integrations/issues/session-mutation.ts";
import { isApiError } from "@/lib/api/errors.ts";

import { projectKeys } from "./keys.ts";

import type { QueryClient } from "@tanstack/react-query";
import type { ApiClient } from "@/lib/api/client.ts";
import type {
  DeleteState,
  Project,
  ProjectUpdate,
  WorkflowUpdate,
} from "./types.ts";

type Change =
  | { kind: "details" | "approvals"; body: ProjectUpdate & { version: number } }
  | { kind: "archive" | "unarchive"; version: number }
  | { kind: "workflow"; body: WorkflowUpdate }
  | { kind: "remove"; stateId: string; query: DeleteState };

async function writeSettings(
  api: ApiClient,
  reference: string,
  change: Change,
) {
  const params = { path: { reference } };

  switch (change.kind) {
    case "approvals":
    case "details": {
      return api.unwrap(
        api.client.PUT("/api/v1/projects/{reference}", {
          params,
          body: change.body,
        }),
      );
    }

    case "workflow": {
      return api.unwrap(
        api.client.PUT("/api/v1/projects/{reference}/workflow-states", {
          params,
          body: change.body,
        }),
      );
    }

    case "remove": {
      return api.unwrap(
        api.client.DELETE(
          "/api/v1/projects/{reference}/workflow-states/{stateId}",
          {
            params: {
              path: { reference, stateId: change.stateId },
              query: change.query,
            },
          },
        ),
      );
    }

    case "archive": {
      return api.unwrap(
        api.client.POST("/api/v1/projects/{reference}/archive", {
          params,
          body: { version: change.version },
        }),
      );
    }

    case "unarchive": {
      return api.unwrap(
        api.client.POST("/api/v1/projects/{reference}/unarchive", {
          params,
          body: { version: change.version },
        }),
      );
    }
  }
}

async function refreshSettings(client: QueryClient, projectKey: string) {
  await Promise.all(
    [projectKeys.directory, projectKeys.project(projectKey), issueKeys.all].map(
      async (queryKey) => client.invalidateQueries({ queryKey }),
    ),
  );
}

/** Refresh both the project and any issues moved by changes to workflow or estimates. */
export function settingsCallbacks(
  queryClient: QueryClient,
  projectKey: string,
) {
  return {
    onSuccess: async (saved: Project) => {
      queryClient.setQueryData<Project>(
        projectKeys.detail(projectKey),
        (current) =>
          current && current.version > saved.version ? current : saved,
      );
      await refreshSettings(queryClient, projectKey);
    },
    onError: async (error: Error) => {
      if (
        isApiError(error, "versionConflict") ||
        isApiError(error, "forbidden") ||
        isApiError(error, "notFound")
      )
        await refreshSettings(queryClient, projectKey);
    },
  };
}

export function useSettingsChange(projectKey: string) {
  const { api, sessionResets, queryClient } = useServices();

  const callbacks = settingsCallbacks(queryClient, projectKey);

  return useSessionMutation(sessionResets, {
    mutationFn: async (change: Change) =>
      writeSettings(api, projectKey, change),
    onError: callbacks.onError,
    onSuccess: async (saved, change) => {
      await callbacks.onSuccess(saved);

      if (change.kind === "approvals")
        await queryClient.invalidateQueries({ queryKey: documentReads });
    },
  });
}
