import { toApiError } from "@/lib/api/errors.ts";
import { writeProblem } from "@/lib/api/messages.ts";

import type { ApiClient } from "@/lib/api/client.ts";
import type { Credential } from "@/lib/irc/sign-in.ts";

/**
 * Issues a password for the person's account on an IRC server. It works for
 * ten minutes. Never keep it: every connection asks for its own. The message
 * of a failure is a sentence for the person.
 */
export async function issueChatCredential(
  api: ApiClient,
  server: { readonly host: string; readonly port: number },
): Promise<Credential> {
  try {
    const { account, password } = await api.unwrap(
      api.client.POST("/api/v1/me/irc-credential", { body: server }),
    );

    return { account, password };
  } catch (error) {
    throw new Error(writeProblem(toApiError(error), "chat"), { cause: error });
  }
}
