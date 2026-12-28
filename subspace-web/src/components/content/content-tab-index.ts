import { createContext } from "react";

/**
 * The `tabIndex` of what a text or a message holds: its links and buttons. It
 * is -1 in a list where Tab stops at one row only, for all the other rows.
 */
export const ContentTabIndexContext = createContext<-1 | 0 | undefined>(
  undefined,
);
