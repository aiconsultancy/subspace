import { HttpResponse, http } from "msw";

import { isRecord } from "@/lib/is-record.ts";
import { everyone } from "@/mocks/fixtures/people.ts";
import { mockRoute, problem } from "@/mocks/http.ts";
import { accessMode, signedInPerson } from "@/mocks/scope.ts";

import { mockInitiativeDetail, setMockStakeholders } from "./admin.ts";
import { archivedBranch } from "./initiative-settings.ts";

import type { Stakeholder } from "@/integrations/initiatives/types.ts";

const collection = "*/api/v1/initiatives/:id/stakeholders";
const item = `${collection}/:stakeholderId`;
const notFound = () => problem(404, "Stakeholder not found.");

interface Params {
  id: string;
  stakeholderId: string;
}

type CollectionParams = Pick<Params, "id">;

type ItemParams = Pick<Params, "id" | "stakeholderId">;

function writable(id: string) {
  const detail = mockInitiativeDetail(id);
  const person = signedInPerson();

  if (!detail) return problem(404, "Initiative not found.");

  if (accessMode() === "scoped" && (!person.isAdmin || person.kind !== "human"))
    return problem(
      403,
      "This operation requires a human organisation administrator.",
    );

  if (
    person.kind !== "human" ||
    (!person.isAdmin && detail.ownerId !== person.id)
  )
    return problem(
      403,
      "Stakeholder changes require the initiative owner or an organisation administrator.",
    );

  return archivedBranch(detail)
    ? problem(
        409,
        "Unarchive the initiative branch before changing stakeholders.",
      )
    : detail.stakeholders;
}

function validLine(value: unknown, length: number): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= length &&
    value.trim() === value &&
    !/\p{Cc}/u.test(value)
  );
}

function stakeholder(body: unknown, original?: Stakeholder) {
  if (!isRecord(body) || Object.keys(body).length === 0)
    return problem(400, "Supply a stakeholder field to update.");

  const fields: Readonly<Record<string, unknown>> = { ...original, ...body };

  const {
    name,
    role,
    slackHandle = null,
    teamsHandle = null,
    userId = null,
  } = fields;

  if (!validLine(name, 120) || !validLine(role, 120))
    return problem(400, "Supply a name and a role.");

  if (
    (slackHandle !== null && !validLine(slackHandle, 255)) ||
    (teamsHandle !== null && !validLine(teamsHandle, 255))
  )
    return problem(400, "Supply valid Slack and Teams handles.");

  if (slackHandle === null && teamsHandle === null)
    return problem(400, "Supply at least one Slack or Teams handle.");

  // An edit may retain an existing link to a person who has since left.
  if (
    userId !== null &&
    (typeof userId !== "string" ||
      (body["userId"] !== undefined &&
        !everyone.some(({ id, kind }) => id === userId && kind === "human")))
  )
    return problem(400, "Choose an active human in this organisation.");

  return {
    id: original?.id ?? crypto.randomUUID(),
    name,
    role,
    slackHandle,
    teamsHandle,
    userId,
  };
}

export const handlers = [
  http.get<CollectionParams>(
    collection,
    mockRoute(({ params }) => {
      const detail = mockInitiativeDetail(params.id);

      return detail
        ? HttpResponse.json({ items: detail.stakeholders })
        : problem(404, "Initiative not found.");
    }),
  ),
  http.get<ItemParams>(
    item,
    mockRoute(({ params }) => {
      const found = mockInitiativeDetail(params.id)?.stakeholders.find(
        ({ id }) => id === params.stakeholderId,
      );

      return found ? HttpResponse.json(found) : notFound();
    }),
  ),
  http.post<CollectionParams>(
    collection,
    mockRoute(async ({ params, request }) => {
      const current = writable(params.id);

      if (current instanceof Response) return current;

      const saved = stakeholder(await request.json());

      if (saved instanceof Response) return saved;
      setMockStakeholders(params.id, [...current, saved]);

      return HttpResponse.json(saved, { status: 201 });
    }),
  ),
  http.patch<ItemParams>(
    item,
    mockRoute(async ({ params, request }) => {
      const current = writable(params.id);

      if (current instanceof Response) return current;

      const original = current.find(({ id }) => id === params.stakeholderId);

      if (!original) return notFound();

      const saved = stakeholder(await request.json(), original);

      if (saved instanceof Response) return saved;
      setMockStakeholders(
        params.id,
        current.map((entry) => (entry.id === original.id ? saved : entry)),
      );

      return HttpResponse.json(saved);
    }),
  ),
  http.delete<ItemParams>(
    item,
    mockRoute(({ params }) => {
      const current = writable(params.id);

      if (current instanceof Response) return current;

      const next = current.filter(({ id }) => id !== params.stakeholderId);

      if (next.length === current.length) return notFound();
      setMockStakeholders(params.id, next);

      return new HttpResponse(null, { status: 204 });
    }),
  ),
];
