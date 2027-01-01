import { HttpResponse, http } from "msw";

import { resolve } from "@/mocks/handlers/resolve.ts";

import { call } from "./mock-requests.ts";
import { server } from "./msw-server.ts";

import type { PathParams } from "msw";
import type { DecisionDetail } from "@/integrations/decisions/types.ts";
import type { Me } from "@/integrations/identity/types.ts";

/**
 * `POST /resolve` as it was when pull requests were its only cards, for all the
 * references or only for some of them.
 */
export function answerWithoutCards(some?: readonly string[]) {
  server.use(
    http.post<PathParams, { references: string[] }>(
      "*/api/v1/resolve",
      async ({ request }) => {
        const { references } = await request.json();

        return HttpResponse.json({
          items: references.map((reference) => {
            const card = resolve(reference);

            return card.kind === "pullRequest" ||
              some?.includes(reference) === false
              ? card
              : {
                  reference,
                  kind: "chatUpload",
                  status: "missing",
                  upload: null,
                };
          }),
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

/**
 * The same from an older replica, which has no cards for issues and decisions.
 * Each is read in full, and the reads of any one of them get the answers in turn.
 */
export function answerDetails(...answers: readonly Answer[]) {
  const calls: string[][] = [];
  let answered = 0;

  answerWithoutCards();
  server.use(
    ...["issues", "decisions"].map((records) =>
      http.get<{ reference: string }>(
        `*/api/v1/${records}/:reference`,
        async ({ params: { reference } }) => {
          const earlier = calls.flat().filter((key) => key === reference);
          const answer = answers[Math.min(earlier.length, answers.length - 1)];

          calls.push([reference]);
          await answer?.held;
          answered += 1;

          const { issue, decision } = {
            issue: null,
            decision: null,
            ...titled(reference, answer?.title ?? null),
          };

          return HttpResponse.json(issue ?? decision);
        },
      ),
    ),
  );

  return { calls, answered: () => answered };
}
