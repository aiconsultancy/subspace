import { Schema } from "effect";
import { memberKind, type Member } from "../identity";
import { Uuid } from "../validation";

/** Tells a client to reload a document's comments, or the document after a new revision. */
export const DocumentChangeEvent = Schema.Struct({
  documentId: Uuid,
  commentId: Schema.NullOr(Uuid),
  action: Schema.Literals([
    "comment.created",
    "comment.edited",
    "comment.deleted",
    "comment.resolved",
    "revision.created",
  ]),
  actorType: Schema.Literals(["human", "agent"]),
});
export const DocumentChangeNotice = Schema.Struct({
  organisationId: Uuid,
  ...DocumentChangeEvent.fields,
});

export const documentChangePayload = (
  actor: Member,
  change: Omit<typeof DocumentChangeEvent.Type, "actorType">,
) =>
  JSON.stringify({
    organisationId: actor.organisationId,
    ...change,
    actorType: memberKind(actor),
  } satisfies typeof DocumentChangeNotice.Type);
