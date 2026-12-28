/** Navigation state from creating a document to its page. */
declare module "@tanstack/react-router" {
  interface HistoryState {
    /** Set by New document: the new document's page opens its editor. */
    readonly documentCreated?: boolean;
  }
}

/** The state to open a document with after creating it. */
export const createdState = { documentCreated: true } as const;
