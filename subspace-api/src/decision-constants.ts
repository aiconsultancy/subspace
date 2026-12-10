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

/** Where a decision's answer came from. The server derives it; a client cannot claim one. */
export const answerChannels = ["decisions", "slack", "irc", "mcpApp", "mcpAgent"] as const;
export type AnswerChannel = (typeof answerChannels)[number];
