import { Effect, Schema } from "effect";
import type { SelectedDatabase } from "./db/selected";
import type { GithubIntegration } from "./github";
import type { Member } from "./identity";
import type { ViewVisibility } from "./mcp-apps";
import { handleDb } from "./middleware";
import { type endpointErrors, problem } from "./problems";
import type { Storage } from "./storage";

type ToolProblem = (typeof endpointErrors)[number]["Type"];
/** The marker a person's local agent starts its text with, as the subspace-tracker skill defines it. */
export const onBehalfMarker = "**On behalf of <Name> (<Model and version>):**";

type ToolServices =
  | SelectedDatabase
  | import("./stores/fleet-reads/queries").FleetReads
  | GithubIntegration
  | Storage
  | import("./stores/audit/contract").AuditReader
  | import("./stores/notifications/contract").Notifications;

type ToolOptions = {
  /** The schema `tools/list` advertises instead of the one that decodes calls. */
  readonly advertisedSchema?: Schema.Decoder<unknown>;
  /** For a tool of the MCP Apps view: who may call it, the model, the view or both. */
  readonly view?: ViewVisibility;
  /** Select the fields the caller needs after a successful write. */
  readonly receipt?: Schema.Decoder<unknown>;
};

export function tool<S extends Schema.Decoder<unknown>, A, E>(
  description: string,
  readOnly: boolean,
  schema: S,
  run: (member: Member, args: S["Type"]) => Effect.Effect<A, E, ToolServices>,
  { advertisedSchema = schema, receipt, view }: ToolOptions = {},
) {
  const document = Schema.toJsonSchemaDocument(advertisedSchema, { onExcessProperty: "error" });
  const output = receipt && Schema.toJsonSchemaDocument(receipt, { onExcessProperty: "error" });
  const toReceipt = receipt && Schema.decodeUnknownSync(receipt);
  return {
    description: receipt ? `${description} Returns a write receipt.` : description,
    inputSchema: { ...document.schema, type: "object", $defs: document.definitions },
    outputSchema: output && { ...output.schema, type: "object", $defs: output.definitions },
    annotations: { readOnlyHint: readOnly, openWorldHint: false },
    view,
    call: (member: Member, input: unknown): Effect.Effect<unknown, ToolProblem, ToolServices> =>
      Effect.flatMap(
        Schema.decodeUnknownEffect(schema, { onExcessProperty: "error" })(input).pipe(
          Effect.mapError(() => problem(400, "Check the tool argument fields and types.")),
        ),
        (args) => {
          const result = handleDb(run(member, args));
          return toReceipt ? Effect.map(result, toReceipt) : result;
        },
      ),
  };
}
