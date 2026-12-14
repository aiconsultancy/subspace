import { Schema } from "effect";

export const openCodeOfficer = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  origin: Schema.String,
  crew: Schema.optional(Schema.Array(Schema.String).check(Schema.isMaxLength(64))),
});
export type OpenCodeOfficer = typeof openCodeOfficer.Type;

export function validateOpenCodeRoster(roster: readonly OpenCodeOfficer[]) {
  const ids = new Set<string>();
  const origins = new Set<string>();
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
}
