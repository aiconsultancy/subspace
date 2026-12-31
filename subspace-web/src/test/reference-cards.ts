import { HttpResponse, http } from "msw";

import { resolve } from "@/mocks/handlers/resolve.ts";

import { call } from "./mock-requests.ts";
import { server } from "./msw-server.ts";

import type { PathParams } from "msw";
import type { DecisionDetail } from "@/integrations/decisions/types.ts";
import type { Me } from "@/integrations/identity/types.ts";

/**
 * `POST /resolve` as it was before it answered issues, decisions and documents,
 * for all the references or only for some of them.
 */
export function answerWithoutCards(some?: readonly string[]) {
  server.use(
    http.post<PathParams, { references: string[] }>(
      "*/api/v1/resolve",
      async ({ request }) => {
        const { references } = await request.json();

        return HttpResponse.json({
          items: references.map((reference) =>
            some?.includes(reference) === false
              ? resolve(reference)
              : {
                  reference,
                  kind: "chatUpload",
                  status: "missing",
                  upload: null,
                },
          ),
        });
      },
    ),
  );
}

/** The mock API as it was then: `/me` does not offer cards either. */
export async function withoutReferenceCards() {
  const { body } = await call<Me>("/me");

  answerWithoutCards();
  server.use(
    http.get("*/api/v1/me", () =>
      HttpResponse.json({
        ...body,
        features: body.features.filter((name) => name !== "referenceCards"),
      }),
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
      const { references } = await request.clone().json();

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

/** One answer to a call for cards: every record under this title, or missing. */
interface Answer {
  readonly title: string | null;
  readonly status?: number;
  readonly held?: Promise<void>;
}

function titled(reference: string, title: string | null) {
  const card = resolve(reference);

  if (card.kind === "issue")
    return { ...card, issue: title && { ...card.issue, title } };

  if (card.kind === "decision")
    return { ...card, decision: title && { ...card.decision, title } };

  return card;
}

/** Answers the calls for cards in turn. Any further call gets the last answer. */
export function answerCalls(...answers: readonly Answer[]) {
  const calls: string[][] = [];
  let answered = 0;

  server.use(
    http.post<PathParams, { references: string[] }>(
      "*/api/v1/resolve",
      async ({ request }) => {
        const { references } = await request.json();
        const answer = answers[Math.min(calls.length, answers.length - 1)];

        calls.push(references);
        await answer?.held;
        answered += 1;

        return HttpResponse.json(
          {
            items: references.map((reference) =>
              titled(reference, answer?.title ?? null),
            ),
          },
          { status: answer?.status ?? 200 },
        );
      },
    ),
  );

  return { calls, answered: () => answered };
}
