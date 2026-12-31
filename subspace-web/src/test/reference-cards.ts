import { HttpResponse, http } from "msw";

import { resolve } from "@/mocks/handlers/resolve.ts";

import { call } from "./mock-requests.ts";
import { server } from "./msw-server.ts";

import type { PathParams } from "msw";
import type { DecisionDetail } from "@/integrations/decisions/types.ts";
import type { Me } from "@/integrations/identity/types.ts";

/** The mock API as it was before `POST /resolve` answered issues, decisions and documents. */
export async function withoutReferenceCards() {
  const { body } = await call<Me>("/me");

  server.use(
    http.get("*/api/v1/me", () =>
      HttpResponse.json({
        ...body,
        features: body.features.filter((name) => name !== "referenceCards"),
      }),
    ),
    http.post<PathParams, { references: string[] }>(
      "*/api/v1/resolve",
      async ({ request }) => {
        const { references } = await request.json();

        return HttpResponse.json({
          items: references.map((reference) => ({
            reference,
            kind: "chatUpload",
            status: "missing",
            upload: null,
          })),
        });
      },
    ),
  );
}

/** A decision in full, by its path. */
export async function readDecision(path: string) {
  const { body } = await call<DecisionDetail>(path);

  return body;
}

/** Answers one decision's card with another status, or as missing. */
export function answerDecisionCard(
  id: string,
  status: DecisionDetail["status"] | null,
  answered = async () => {},
) {
  return http.post<PathParams, { references: string[] }>(
    "*/api/v1/resolve",
    async ({ request }) => {
      const { references } = await request.json();

      if (!references.includes(id)) return undefined;
      await answered();

      return HttpResponse.json({
        items: references.map((reference) => {
          const card = resolve(reference);

          return reference === id && card.kind === "decision"
            ? { ...card, decision: status && { ...card.decision, status } }
            : card;
        }),
      });
    },
  );
}
