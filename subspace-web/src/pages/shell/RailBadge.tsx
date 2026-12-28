/** A count, up to 99, with words for screen readers. */
export function RailBadge({
  label,
  children,
}: {
  readonly label: string;
  readonly children: number | string;
}) {
  return (
    <span className="ml-auto rounded-full bg-primary px-1.5 text-xs leading-5 font-semibold text-primary-foreground">
      {typeof children === "number" && children > 99 ? "99+" : children}
      <span className="sr-only"> {label}</span>
    </span>
  );
}
