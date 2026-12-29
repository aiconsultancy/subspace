const initiativeReads = ["initiatives"] as const;

/** The shell needs only the detail key and access reset prefix. */
export const initiativeKeys = {
  all: initiativeReads,
  detail: (id: string) => [...initiativeReads, "detail", id] as const,
};
