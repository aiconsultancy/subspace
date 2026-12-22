/** A session label is an observation, never authority to enable service identities. */
export const commitRevision = /^[a-f0-9]{40}$/u;
const prefix = "subspace-api/";

export const apiApplicationName = (revision: string) => prefix + revision;

export const isApiApplicationName = (value: unknown): value is string =>
  typeof value === "string" &&
  value.startsWith(prefix) &&
  commitRevision.test(value.slice(prefix.length));
