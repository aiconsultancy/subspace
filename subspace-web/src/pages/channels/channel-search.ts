import { readString } from "@/lib/search-params.ts";

/** What the address of a channel says to show. */
export interface ChannelSearch {
  readonly tab?: string | undefined;
  /** What is open beside the channel. */
  readonly details?: "people" | "thread" | undefined;
  /** The ID of a message in the thread that is open, or was last. */
  readonly thread?: string | undefined;
  /** The ID of a message to go to. */
  readonly message?: string | undefined;
}

const readDetails = (details: unknown) =>
  details === "people" || details === "thread" ? details : undefined;

/** Reads the search of a channel's address, and leaves out what is no part of it. */
export const readChannelSearch = (
  search: Readonly<Record<string, unknown>>,
): ChannelSearch => ({
  tab: readString(search["tab"]),
  details: readDetails(search["details"]),
  thread: readString(search["thread"]),
  message: readString(search["message"]),
});
