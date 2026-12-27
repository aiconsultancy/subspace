import { createContext } from "react";

/**
 * The `tabIndex` of the links in a text; -1 in a list where Tab stops at one
 * row only, for the text of every other row.
 */
export const LinkTabIndexContext = createContext<-1 | 0 | undefined>(undefined);
