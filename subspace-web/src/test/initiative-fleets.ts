import { HttpResponse, http } from "msw";
import { readableInitiatives } from "@/mocks/handlers/admin.ts";
import { send } from "@/test/mock-requests.ts";
import { server } from "@/test/msw-server.ts";
import { trainingFleet } from "@/mocks/fixtures/fleets.ts";
import { initiativeIds, people } from "@/mocks/fixtures/people.ts";

/** Allows the contributor to read a crew roster on the training fleet. */
export async function observeTrainingFleet() {
  const grant = await send(
    "PUT",
    `/fleets/${trainingFleet.id}/access/${people.rui.id}`,
    { version: 0, role: "observer", pairing: false, providers: false },
  );

  if (!grant.ok)
    throw new Error("Could not grant Training fleet observer access.");

  server.use(
    http.get(`*/api/v1/fleets/${trainingFleet.id}/ships/skiff/checkouts`, () =>
      HttpResponse.json({ items: [], partial: false }),
    ),
  );
}

export function addArchivedGrandchild() {
  server.use(
    http.get("*/api/v1/initiatives", ({ request }) => {
      const items = readableInitiatives();
      const payments = items.find(({ id }) => id === initiativeIds.payments);

      const includeArchived =
        new URL(request.url).searchParams.get("includeArchived") === "true";

      if (!includeArchived || !payments)
        return HttpResponse.json({ items, nextCursor: null });

      const archived = {
        ...payments,
        id: "00000000-0000-4000-8000-000000000105",
        name: "Payment reporting",
        parentId: payments.id,
        archived: true,
        path: [
          ...payments.path,
          { id: payments.id, name: payments.name, archived: false },
        ],
        effectiveFleetIds: [trainingFleet.id],
      };

      return HttpResponse.json({
        items: [...items, archived],
        nextCursor: null,
      });
    }),
  );
}
