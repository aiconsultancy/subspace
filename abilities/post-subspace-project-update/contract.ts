import { Schema } from "effect";
import { Ability } from "suco";
import {
  SUBSPACE_ERRORS,
  SUBSPACE_SECRETS,
  SubspaceAgent,
  SubspaceHealth,
  SubspaceReference,
  SubspaceText,
} from "../_subspace/schemas.ts";

export class PostSubspaceProjectUpdate extends Ability("post-subspace-project-update", {
  description:
    "Tell the people of a Subspace project how it goes. `body` is Markdown: what is done, what is next, and what is in the way. `health` becomes the health of the project. `agent` is your exact model and version. After `SubspaceUnavailable` the update can exist, so ask the user before you try again.",
  effect: "writes",
  input: {
    project: SubspaceReference,
    health: SubspaceHealth,
    body: SubspaceText,
    agent: Schema.optionalKey(SubspaceAgent),
  },
  output: { id: Schema.String, createdAt: Schema.String },
  errors: SUBSPACE_ERRORS,
  secrets: SUBSPACE_SECRETS,
}) {}
