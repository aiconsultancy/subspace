import { useServices } from "@/app/services-context.ts";
import { adminKeys } from "@/integrations/admin/keys.ts";
import { identityKeys } from "@/integrations/identity/keys.ts";
import { useSessionMutation } from "@/integrations/issues/session-mutation.ts";
import { projectKeys } from "@/integrations/projects/keys.ts";
import { isApiError } from "@/lib/api/errors.ts";

import { initiativeKeys } from "./keys.ts";

import type { QueryClient } from "@tanstack/react-query";
import type { ApiClient } from "@/lib/api/client.ts";
import type {
  ChannelUpdate,
  InitiativeDetail,
  InitiativeUpdate,
} from "./types.ts";

export type SettingsChange =
  | { kind: "details"; body: InitiativeUpdate }
  | { kind: "channels"; body: Pick<ChannelUpdate, "channels" | "version"> }
  | { kind: "archive" | "unarchive"; version: number };

async function writeSettings(
  api: ApiClient,
  id: string,
  change: SettingsChange,
) {
  const params = { path: { id } };

  switch (change.kind) {
    case "details": {
      return api.unwrap(
        api.client.PATCH("/api/v1/initiatives/{id}", {
          params,
          body: change.body,
        }),
      );
    }

    case "channels": {
      return api.unwrap(
        api.client.PATCH("/api/v1/initiatives/{id}/channel-configuration", {
          params,
          body: change.body,
        }),
      );
    }

    case "archive": {
      return api.unwrap(
        api.client.POST("/api/v1/initiatives/{id}/archive", {
          params,
          body: { version: change.version },
        }),
      );
    }

    case "unarchive": {
      return api.unwrap(
        api.client.POST("/api/v1/initiatives/{id}/unarchive", {
          params,
          body: { version: change.version },
        }),
      );
    }
  }
}

/** Each settings surface shares the initiative's version with channels and membership. */
export async function refreshInitiativeSettings(
  queryClient: QueryClient,
  id: string,
  repositoryChanged = false,
) {
  const affected = [
    initiativeKeys.all,
    adminKeys.roster(id),
    identityKeys.all,
    projectKeys.directory,
    ...(repositoryChanged ? [projectKeys.perProject] : []),
  ];

  await Promise.all(
    affected.map(async (queryKey) =>
      queryClient.invalidateQueries({ queryKey }),
    ),
  );
}

export function useCreateInitiative() {
  const { api, sessionResets, queryClient } = useServices();

  return useSessionMutation(sessionResets, {
    mutationFn: async (body: {
      name: string;
      ownerId: string;
      parentId: string | null;
    }) => api.unwrap(api.client.POST("/api/v1/initiatives", { body })),
    onSuccess: async (saved) => {
      queryClient.setQueryData(initiativeKeys.detail(saved.id), saved);
      await refreshInitiativeSettings(queryClient, saved.id);
    },
  });
}

export function useInitiativeSettingsChange(id: string) {
  const { api, sessionResets, queryClient } = useServices();

  return useSessionMutation(sessionResets, {
    mutationFn: async (change: SettingsChange) =>
      writeSettings(api, id, change),
    onSuccess: async (saved) => {
      queryClient.setQueryData<InitiativeDetail>(
        initiativeKeys.detail(id),
        (current) => {
          if (!current || current.version > saved.version) return current;

          return "name" in saved
            ? saved
            : { ...current, channels: saved.channels, version: saved.version };
        },
      );
      await refreshInitiativeSettings(queryClient, id);
    },
    onError: async (error) => {
      if (
        isApiError(error, "versionConflict") ||
        isApiError(error, "forbidden") ||
        isApiError(error, "notFound")
      )
        await refreshInitiativeSettings(queryClient, id);
    },
  });
}
