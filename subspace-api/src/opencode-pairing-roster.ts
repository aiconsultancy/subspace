import { Schema } from "effect";
import { isUuid } from "./validation";

export const openCodeOfficer = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  origin: Schema.String,
});
export type OpenCodeOfficer = typeof openCodeOfficer.Type;

const rosterSchema = Schema.Record(Schema.String, Schema.Array(openCodeOfficer));

export function openCodePairingRosters(
  setting: string | undefined,
  officerCodeFleets: readonly string[],
) {
  const rosters = new Map<string, readonly OpenCodeOfficer[]>();
  if (!setting) return rosters;

  const decoded = Schema.decodeUnknownSync(rosterSchema)(JSON.parse(setting));
  const origins = new Set<string>();
  for (const [fleet, roster] of Object.entries(decoded)) {
    if (
      !isUuid(fleet) ||
      !officerCodeFleets.includes(fleet) ||
      !roster.length ||
      roster.length > 32
    )
      throw new Error(
        "OpenCode pairing requires a configured OfficerCode fleet and up to 32 officers.",
      );
    const ids = new Set<string>();
    for (const { id, name, origin } of roster) {
      const url = URL.parse(origin);
      if (
        !/^officer-code-[a-z0-9][a-z0-9-]{0,62}$/u.test(id) ||
        ids.has(id) ||
        !name.trim() ||
        name.length > 100 ||
        !url ||
        url.protocol !== "https:" ||
        url.origin !== origin ||
        url.port ||
        origins.has(origin)
      )
        throw new Error(
          "OpenCode pairing requires distinct officer IDs and canonical HTTPS origins.",
        );
      ids.add(id);
      origins.add(origin);
    }
    rosters.set(fleet, roster);
  }
  return rosters;
}
