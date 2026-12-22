/** Shared initiative cache keys used by lazy pages and the shell. */
export const initiativeReads = ["initiatives"] as const;

export const initiativeDetailKey = (id: string) =>
  [...initiativeReads, "detail", id] as const;
