import { foldName } from "@/lib/irc/names.ts";

import type { ChatLine } from "@/lib/irc/model.ts";
import type { Officer, Rank } from "@/pages/channels/channels.ts";

/** Who wrote a message, as the fleet's record has them. */
export interface Sender {
  readonly name: string;
  readonly kind: "agent" | "human";
  readonly rank: Rank | null;
}

/** The officer with this nick; undefined for anyone else. */
export function findOfficer(officers: readonly Officer[], nick: string | null) {
  const folded = foldName(nick ?? "");

  return officers.find((officer) => foldName(officer.nick) === folded);
}

/** An officer by name, and anyone else by nick. */
export const nameOf = (officers: readonly Officer[], nick: string) =>
  findOfficer(officers, nick)?.name ?? nick;

/**
 * Who sent a line. A name and a rank come only from the fleet's record, and
 * only when the server says the line is from that officer's account.
 */
export function readSender(
  officers: readonly Officer[],
  { from, account }: Pick<ChatLine, "account" | "from">,
): Sender {
  const officer = findOfficer(officers, account);

  return officer !== undefined && findOfficer([officer], from) === officer
    ? { name: officer.name, kind: "agent", rank: officer.rank }
    : { name: from ?? "", kind: "human", rank: null };
}
