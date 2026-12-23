import { useServices } from "@/app/services-context.ts";
import { useSessionMutation } from "@/integrations/issues/session-mutation.ts";
import { isApiError } from "@/lib/api/errors.ts";

import { refreshInitiativeSettings } from "./settings.ts";

import type { ApiClient } from "@/lib/api/client.ts";
import type { EditStakeholder, NewStakeholder, Stakeholder } from "./types.ts";

const collection = "/api/v1/initiatives/{id}/stakeholders";
const item = "/api/v1/initiatives/{id}/stakeholders/{stakeholderId}";

export type StakeholderWriteResult = "saved" | "changed";

type StakeholderChange =
  | { kind: "add"; body: NewStakeholder }
  | { kind: "edit"; original: Stakeholder; body: EditStakeholder }
  | { kind: "remove"; original: Stakeholder };

const fields = [
  "name",
  "role",
  "slackHandle",
  "teamsHandle",
  "userId",
] as const;

export function sameStakeholder(before: Stakeholder, current: Stakeholder) {
  return fields.every((field) => before[field] === current[field]);
}

export function stakeholderEdits(
  original: Stakeholder,
  value: NewStakeholder,
): EditStakeholder {
  return Object.fromEntries(
    fields.flatMap((field) =>
      value[field] === original[field] ? [] : [[field, value[field]]],
    ),
  );
}

async function changeStakeholder(
  api: ApiClient,
  id: string,
  change: StakeholderChange,
): Promise<StakeholderWriteResult> {
  if (change.kind === "add") {
    await api.unwrap(
      api.client.POST(collection, {
        params: { path: { id } },
        body: change.body,
      }),
    );

    return "saved";
  }

  const params = { path: { id, stakeholderId: change.original.id } };

  // Reread changes made since the form or confirmation opened. The API has
  // no write precondition, so a change can still land between read and write.
  const current = await api.unwrap(api.client.GET(item, { params }));

  if (!sameStakeholder(change.original, current)) return "changed";

  await (change.kind === "edit"
    ? api.unwrap(api.client.PATCH(item, { params, body: change.body }))
    : api.unwrap(api.client.DELETE(item, { params })));

  return "saved";
}

export function useStakeholderChange(id: string) {
  const { api, queryClient, sessionResets } = useServices();

  return useSessionMutation(sessionResets, {
    mutationFn: async (change: StakeholderChange) =>
      changeStakeholder(api, id, change),
    onSuccess: async () => refreshInitiativeSettings(queryClient, id),
    onError: async (error) => {
      if (
        isApiError(error, "forbidden") ||
        isApiError(error, "notFound") ||
        isApiError(error, "refused")
      )
        await refreshInitiativeSettings(queryClient, id);
    },
  });
}
