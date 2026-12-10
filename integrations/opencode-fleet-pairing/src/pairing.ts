import { Schema } from "effect";

const uuid = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
const path = new RegExp(`^/api/v1/fleets/(${uuid})/opencode-pairings/redeem$`, "u");
const code = /^[A-Za-z0-9_-]{43}$/u;
const password = /^sp1\.[a-f0-9]{32}\.[A-Za-z0-9_-]{43}$/u;

const Server = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(/^officer-code-[a-z0-9][a-z0-9-]{0,62}$/u)),
  name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100)),
  origin: Schema.String,
  password: Schema.String.check(Schema.isPattern(password)),
  crew: Schema.optional(
    Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100)))
      .check(Schema.isMaxLength(64)),
  ),
});

export const PairedFleet = Schema.Struct({
  pairingId: Schema.String.check(Schema.isPattern(new RegExp(`^${uuid}$`, "u"))),
  expiresAt: Schema.String,
  servers: Schema.Array(Server).check(Schema.isMinLength(1), Schema.isMaxLength(32)),
});
export type PairedFleet = typeof PairedFleet.Type;

export function pairingLink(value: string) {
  const url = URL.parse(value.trim());
  if (!url || url.protocol !== "https:" || url.username || url.password || url.search)
    return undefined;
  const match = path.exec(url.pathname);
  const secret = url.hash.slice(1);
  if (!match?.[1] || !code.test(secret)) return undefined;
  url.hash = "";
  return { endpoint: url.href, origin: url.origin, fleetId: match[1], code: secret };
}

export function validateFleet(value: unknown, now = Date.now()) {
  const fleet = Schema.decodeUnknownOption(PairedFleet)(value);
  if (fleet._tag !== "Some") return undefined;
  const expiry = Date.parse(fleet.value.expiresAt);
  if (!Number.isFinite(expiry) || expiry <= now || expiry > now + 31 * 86400_000) return undefined;
  const { servers, pairingId } = fleet.value;
  const scope = pairingId.replaceAll("-", "");
  const unique = (items: readonly string[]) => new Set(items).size === servers.length;
  if (
    !unique(servers.map((server) => server.id))
    || !unique(servers.map((server) => server.origin))
    || !unique(servers.map((server) => server.password))
    || servers.some((server) => {
      const url = URL.parse(server.origin);
      return !url || url.protocol !== "https:" || url.origin !== server.origin || url.port
        || !server.password.startsWith(`sp1.${scope}.`);
    })
  ) return undefined;
  return fleet.value;
}

export async function redeemFleet(
  link: string,
  send: (url: string, init: RequestInit) => Promise<Response> = fetch,
) {
  const parsed = pairingLink(link);
  if (!parsed) throw new Error("Paste a fleet pairing link from OpenCode in Subspace.");
  let response: Response;
  try {
    response = await send(parsed.endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Accept": "application/json" },
      body: JSON.stringify({ code: parsed.code }),
      credentials: "omit",
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw new Error("Could not reach the Subspace API. Check your fleet network connection.");
  }
  if (response.status === 404) throw new Error("This link has expired or been used. Copy a new one in OpenCode in Subspace.");
  if (!response.ok) throw new Error("Subspace could not pair this fleet.");
  const result = validateFleet(await response.json().catch(() => undefined));
  if (!result) throw new Error("Subspace returned invalid fleet connection details.");
  return { ...result, key: `${parsed.origin}/${parsed.fleetId}` };
}
