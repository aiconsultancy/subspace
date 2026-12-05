import { createContext } from "react";

/**
 * Where floating reference cards go: the open modal dialog that holds the
 * tiles (the file viewer), as the page under it is inert and covered, or
 * `<body>` when null.
 */
export const RefCardHostContext = createContext<Element | null>(null);
