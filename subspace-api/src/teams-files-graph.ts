import { Schema } from "effect";

type GraphInstallation = {
  tenantId: string;
  audience: string;
  clientSecret: string;
  chatId: string;
};
export type Fetcher = (url: string, options: RequestInit) => Promise<Response>;
const tokenResult = Schema.decodeUnknownSync(
  Schema.Struct({
    access_token: Schema.NonEmptyString,
    expires_in: Schema.Int.check(Schema.isGreaterThan(0)),
  }),
);
const chatResult = Schema.decodeUnknownSync(
  Schema.Struct({ id: Schema.String, tenantId: Schema.String, chatType: Schema.String }),
);
const membersResult = Schema.decodeUnknownSync(
  Schema.Struct({
    value: Schema.Array(
      Schema.Struct({
        "@odata.type": Schema.String,
        userId: Schema.optional(Schema.NullOr(Schema.String)),
        tenantId: Schema.optional(Schema.NullOr(Schema.String)),
      }),
    ),
    "@odata.nextLink": Schema.optional(Schema.String),
  }),
);

type AppToken = { value: string; refreshAt: number };

// A cancelled web request must not abort an app token refresh needed by another caller.
async function waitForToken(refresh: Promise<AppToken>, signal: AbortSignal) {
  const cancelled = Promise.withResolvers<never>();
  const cancel = () => cancelled.reject(signal.reason);
  signal.addEventListener("abort", cancel, { once: true });
  if (signal.aborted) cancel();
  try {
    return await Promise.race([refresh, cancelled.promise]);
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

/** Use the installation's app-only credentials exclusively for Graph. Never exchange a tab token. */
export function graphMembership(
  { tenantId, audience, clientSecret, chatId }: GraphInstallation,
  request: Fetcher,
  now = () => performance.now(),
) {
  const tokenUrl = `https://login.microsoftonline.com/${tenantId}/oauth2/v2.0/token`;
  const chatUrl = `https://graph.microsoft.com/v1.0/chats/${encodeURIComponent(chatId)}`;
  const membersUrl = new URL(chatUrl + "/members");
  let cached: AppToken | undefined;
  let refreshing: Promise<AppToken> | undefined;
  const refresh = async () => {
    const started = now();
    const response = await request(tokenUrl, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(5000),
      body: new URLSearchParams({
        client_id: audience,
        client_secret: clientSecret,
        grant_type: "client_credentials",
        scope: "https://graph.microsoft.com/.default",
      }),
    });
    if (response.status !== 200) throw new Error("Teams application sign-in unavailable.");
    const { access_token, expires_in } = tokenResult(await response.json());
    // Renew one minute early and keep even long-lived app credentials for at most ten minutes.
    const ttl = Math.max(0, Math.min(expires_in - 60, 600)) * 1000;
    const token = { value: access_token, refreshAt: started + ttl };
    if (token.refreshAt > now()) cached = token;
    return token;
  };
  const credential = (signal: AbortSignal) => {
    signal.throwIfAborted();
    if (cached && cached.refreshAt > now()) return cached;
    cached = undefined;
    refreshing ??= refresh().finally(() => {
      refreshing = undefined;
    });
    return waitForToken(refreshing, signal);
  };
  return async (objectId: string, signal: AbortSignal) => {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(10000)]);
    const token = await credential(deadline);
    const headers = { Authorization: "Bearer " + token.value };
    const read = async (url: string) => {
      deadline.throwIfAborted();
      const result = await request(url, { headers, signal: deadline, redirect: "error" });
      if (result.status === 401 && cached === token) cached = undefined;
      if (result.status !== 200) throw new Error("Teams membership unavailable.");
      return result.json();
    };
    const chat = chatResult(await read(chatUrl));
    if (chat.chatType !== "group" || chat.id !== chatId || chat.tenantId.toLowerCase() !== tenantId)
      return false;
    let page = membersUrl;
    for (let i = 0; i < 20; i++) {
      const data = membersResult(await read(page.href));
      if (
        data.value.some(
          (person) =>
            person["@odata.type"] === "#microsoft.graph.aadUserConversationMember" &&
            person.userId?.toLowerCase() === objectId &&
            person.tenantId?.toLowerCase() === tenantId,
        )
      )
        return true;
      const next = data["@odata.nextLink"];
      if (!next) return false;
      page = new URL(next);
      // A paging URL must address this same collection before it receives a bearer.
      if (
        page.origin !== membersUrl.origin ||
        decodeURIComponent(page.pathname) !== decodeURIComponent(membersUrl.pathname) ||
        page.username ||
        page.password ||
        page.hash
      )
        break;
    }
    throw new Error("Unexpected Teams membership page.");
  };
}
