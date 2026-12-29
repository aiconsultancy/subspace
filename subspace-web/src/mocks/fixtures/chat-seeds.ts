/** What the sample chat is written with: its shapes, and a project's address. */
import { publicPath } from "@/lib/base-path.ts";

export interface SampleMessage {
  /** Names the message, for one that answers it. */
  readonly key?: string;
  readonly nick: string;
  readonly at: string;
  /** A message, unless it sets the channel's topic. */
  readonly command?: "PRIVMSG" | "TOPIC";
  readonly text: string;
  /** The key of the message it answers. */
  readonly answers?: string;
  /** Who reacted with what. */
  readonly reactions?: readonly (readonly [nick: string, reaction: string])[];
  /** What the officer it asks reported about it, and when. */
  readonly progress?: {
    readonly nick: string;
    readonly stages: readonly (readonly [stage: string, at: string])[];
  };
}

export interface SampleChannel {
  readonly channel: string;
  /** How far Ada has read. */
  readonly readUntil: string;
  readonly messages: readonly SampleMessage[];
}

/**
 * A project's page, where its latest update is, on the site that shows the
 * chat. Updates have no key, so agents post the page's address. Node, where
 * the mock API also runs, has no site.
 */
export const projectAddress = (key: string) =>
  new URL(
    publicPath(`/projects/${key}`),
    (globalThis.location as Location | undefined)?.origin ??
      "https://subspace.example.test",
  ).href;
