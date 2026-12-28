import { foldName } from "@/lib/irc/names.ts";

/** A fleet's channel, by which this browser files what it keeps of a chat. */
export interface ChatPlace {
  readonly fleet: { readonly id: string };
  readonly channel: { readonly name: string };
}

/** The same key however the channel's name is written. */
export const placeKey = ({ fleet, channel }: ChatPlace) =>
  `${fleet.id} ${foldName(channel.name)}`;
