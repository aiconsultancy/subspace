/** A decorative glyph: a list with an indented line, for sub-issues. */
export function IndentGlyph({ size = 14 }: { readonly size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      aria-hidden="true"
      className="shrink-0"
    >
      <path d="M4 6h16M9 12h11M9 18h11M4 11v4a2 2 0 002 2h1" />
    </svg>
  );
}
