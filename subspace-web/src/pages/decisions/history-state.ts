/** Navigation state the decisions pages pass between them. */
declare module "@tanstack/react-router" {
  interface HistoryState {
    /** Set by Log a decision: the new decision's page says "Decision logged." */
    readonly decisionLogged?: boolean;
  }
}

/** The state to open a decision with after logging it. */
export const loggedState = { decisionLogged: true } as const;
