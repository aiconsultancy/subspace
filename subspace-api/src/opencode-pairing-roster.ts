import { Schema } from "effect";
import { isUuid } from "./validation";

export const openCodeOfficer = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  origin: Schema.String,
  crew: Schema.optional(Schema.Array(Schema.String).check(Schema.isMaxLength(64))),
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
      throw new Error("OpenCode pairing requires a configured fleet and up to 32 ships.");
    const ids = new Set<string>();
    for (const { id, name, origin, crew = [] } of roster) {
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
      if (
        crew.some(
          (member) =>
            !member || member.trim() !== member || member.length > 100 || /\p{Cc}/u.test(member),
        ) ||
        new Set(crew.map((member) => member.toLowerCase())).size !== crew.length
      )
        throw new Error("OpenCode pairing requires distinct crew names on each ship.");
      ids.add(id);
      origins.add(origin);
    }
    rosters.set(fleet, roster);
  }
  return rosters;
}
