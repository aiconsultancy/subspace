/**
 * Microsoft's four squares, decorative, on a small tile of the page
 * colour so they show on any button colour.
 */
export function MicrosoftLogo() {
  return (
    <span
      aria-hidden="true"
      className="inline-flex shrink-0 rounded-[3px] bg-background p-0.5"
    >
      <svg width="16" height="16" viewBox="0 0 21 21">
        <rect x="1" y="1" width="9" height="9" className="fill-tone-red" />
        <rect x="11" y="1" width="9" height="9" className="fill-tone-green" />
        <rect x="1" y="11" width="9" height="9" className="fill-tone-blue" />
        <rect x="11" y="11" width="9" height="9" className="fill-tone-yellow" />
      </svg>
    </span>
  );
}
