/**
 * The chat servers this page may not connect to. Its security policy names
 * the addresses that were known when it loaded, so the browser refuses one
 * that was added since until the page is loaded again.
 */
const blocked = new Set<string>();

const hostOf = (address: string) =>
  URL.canParse(address) ? new URL(address).host : "";

document.addEventListener(
  "securitypolicyviolation",
  ({ blockedURI, disposition, effectiveDirective }) => {
    if (disposition === "enforce" && effectiveDirective === "connect-src")
      blocked.add(hostOf(blockedURI));
  },
);

export const isBlocked = (address: string) => blocked.has(hostOf(address));
