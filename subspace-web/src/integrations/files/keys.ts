/** Query keys for file bytes shown in the viewer. */
export const contentKeys = {
  all: ["content"] as const,
  file: (url: string) => ["content", "file", url] as const,
};
