import { HttpResponse, http } from "msw";
import { readableInitiatives } from "@/mocks/handlers/admin.ts";
import { server } from "@/test/msw-server.ts";
import { trainingFleet } from "@/mocks/fixtures/fleets.ts";
import { initiativeIds } from "@/mocks/fixtures/people.ts";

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
