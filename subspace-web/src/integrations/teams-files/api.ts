import { collectPages } from "@/lib/api/pages.ts";
import type { ApiClient } from "@/lib/api/client.ts";
import type { CheckedFile } from "@/lib/files/attachment-rules.ts";

const path = "/api/v1/teams/project-files";

export async function listFiles(
  api: ApiClient,
  chatId: string,
  cursor: string | null,
  signal: AbortSignal,
) {
  const { last } = await collectPages(
    async () =>
      api.unwrap(
        api.client.GET(path, {
          params: { query: cursor === null ? { chatId } : { chatId, cursor } },
          signal,
          redirect: "error",
          credentials: "omit",
        }),
      ),
    { maxPages: 1 },
  );

  return last;
}

export async function attachFile(
  api: ApiClient,
  chatId: string,
  { file, type }: CheckedFile,
) {
  const form = new FormData();
  form.append("file", new File([file], file.name, { type }));

  return api.unwrap(
    api.client.POST(path, {
      params: { query: { chatId } },
      // OpenAPI describes the file field as a string. Send the bytes via FormData.
      body: { file: file.name },
      bodySerializer: () => form,
      redirect: "error",
      credentials: "omit",
    }),
  );
}
