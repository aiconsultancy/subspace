import {
  useInfiniteQuery,
  useMutation,
  useQueryClient,
} from "@tanstack/react-query";
import { isApiError } from "@/lib/api/errors.ts";
import { attachFile, listFiles } from "./api.ts";
import type { ApiClient } from "@/lib/api/client.ts";
import type { CheckedFile } from "@/lib/files/attachment-rules.ts";

export interface TabProps {
  readonly api: ApiClient;
  readonly chatId: string;
}

export function useTeamsFiles(api: ApiClient, chatId: string) {
  const client = useQueryClient();
  const queryKey = ["teams-files", chatId] as const;
  const initialPageParam: string | null = null;

  const files = useInfiniteQuery({
    queryKey,
    initialPageParam,
    queryFn: async ({
      pageParam,
      signal,
    }: {
      pageParam: string | null;
      signal: AbortSignal;
    }) => listFiles(api, chatId, pageParam, signal),
    getNextPageParam: (page) => page.nextCursor,
    refetchOnWindowFocus: "always",
  });

  const upload = useMutation({
    mutationFn: async (file: CheckedFile) => attachFile(api, chatId, file),
    onSuccess: async () => client.invalidateQueries({ queryKey }),
    onError: async (error) => {
      // A project viewer can still read their uploads. Recheck that access before showing them.
      if (isApiError(error) && error.kind === "forbidden")
        await client.invalidateQueries({ queryKey });
    },
    retry: false,
  });

  return { files, upload };
}
