/** The direct link to My issues, also the default when project landing does not apply. */
export const homePath = "/issues/mine";

/* Pages that must never be a destination after sign-in. */
const excluded = /^\/(?:sign-in|auth|awaiting-access|problem)(?:[/?#]|$)/u;

function hasControlCharacter(value: string) {
  return Array.from(value).some((character) => {
    const code = character.codePointAt(0) ?? 0;

    // C0 controls and DEL.
    return code < 32 || code === 127;
  });
}

/**
 * A return address is kept only when it is a path in this app: it starts
 * with one `/` (not `//` or `/\`), has no control characters, and is not a
 * sign-in, callback or status page. Anything else becomes `/`.
 */
export function safeReturnUrl(value: unknown) {
  if (typeof value !== "string") return "/";

  if (!value.startsWith("/") || value.startsWith("//")) return "/";

  if (value.startsWith("/\\") || hasControlCharacter(value)) return "/";

  if (excluded.test(value)) return "/";

  return value;
}
