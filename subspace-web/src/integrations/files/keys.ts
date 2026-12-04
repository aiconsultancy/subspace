/** Query keys for file bytes and documents shown in the viewer. */
export const contentKeys = {
  all: ["content"] as const,
  file: (url: string) => ["content", "file", url] as const,
  projectDocument: (projectKey: string, documentId: string) =>
    ["content", "projectDocument", projectKey, documentId] as const,
};
