import type { Database } from "./db";
import type { Member } from "./identity";
import { issueActivity } from "./schema";

type Db = (typeof Database)["Service"];

export const addActivity = (
  db: Db,
  member: Pick<Member, "organisationId" | "source" | "relayedCrew"> & { id: string | null },
  issueId: string,
  kind: string,
  data: Record<string, unknown> = {},
) =>
  db.insert(issueActivity).values({
    organisationId: member.organisationId,
    issueId,
    actorId: member.id,
    source: member.id ? (member.source ?? "rest") : "github",
    kind,
    data: member.relayedCrew ? { ...data, relayedCrew: member.relayedCrew } : data,
  });
