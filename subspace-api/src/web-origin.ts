/**
 * The web app's origin when `value` is exactly an HTTPS origin: scheme and lower-case host with an
 * optional port, without credentials, a path or a trailing slash. Null for anything else. Plain
 * TypeScript with no imports, so the API's configuration and the MCP Apps view both load it.
 */
export function webOrigin(value: unknown): string | null {
  if (typeof value !== "string") return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  return url.protocol === "https:" && url.origin === value ? value : null;
}
