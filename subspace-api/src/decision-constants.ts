/**
 * Decision constants that the API's decision modules, its database schema and the MCP Apps view
 * share. Plain TypeScript with no imports, so the view bundle can load it too.
 */

/** The option IDs of a design or document approval. */
export const approveDesign = "approve-design";
export const approveDocument = "approve-document";
export const requestDesignChanges = "request-changes";

/** The longest notes an answer takes, in UTF-16 code units. */
export const notesLimit = 2000;

/**
 * Where a decision's answer came from. It follows from the endpoint or tool called, so a client
 * cannot claim `slack`, `mcpApp` or `mcpAgent` through another route; through REST, citing an IRC
 * message picks `irc` over `decisions`. A host offered the card's tool can let its model call it,
 * so `mcpApp` is as the host reported it.
 */
export const answerChannels = ["decisions", "slack", "teams", "irc", "mcpApp", "mcpAgent"] as const;
export type AnswerChannel = (typeof answerChannels)[number];

/** Whether a channel is one of these, rather than one a later API added. */
export function isAnswerChannel(channel: string): channel is AnswerChannel {
  return (answerChannels as readonly string[]).includes(channel);
}
