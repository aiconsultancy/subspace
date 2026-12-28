/** Hosts a plain `http` or `ws` address may name: only this machine. */
export const loopbackHosts = new Set(["localhost", "127.0.0.1", "[::1]"]);
export const fleetApiUrlShape = /^[Hh][Tt][Tt][Pp][Ss]?:\/\/[^\s/?#@\\]+(?:\/[^\s?#\\]*)?$/u;
export const fleetApiUrlLimit = 2048;
/**
 * Returns a Fleet API address in its stored form, or undefined when it is not
 * one. An address is an absolute `https` URL on any host, or `http` only on
 * loopback, with no credentials, query or fragment. The stored form has a
 * lower-case scheme and host and no trailing slash.
 */
export function normaliseFleetApiUrl(value: string): string | undefined {
  if (!fleetApiUrlShape.test(value)) return undefined;
  if (Array.from(value).some((c) => c.charCodeAt(0) < 33 || c.charCodeAt(0) === 127))
    return undefined;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  if (url.username || url.password || url.search || url.hash || !url.hostname) return undefined;
  const plainLoopback = url.protocol === "http:" && loopbackHosts.has(url.hostname);
  if (url.protocol !== "https:" && !plainLoopback) return undefined;
  const normalised = `${url.origin}${url.pathname}`.replace(/\/+$/u, "");
  return normalised.length <= fleetApiUrlLimit ? normalised : undefined;
}
