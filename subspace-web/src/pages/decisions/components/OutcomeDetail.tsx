export interface OutcomeDetailProps {
  readonly heading: string;
  readonly text: string;
  readonly compact?: boolean;
}

/** A note under the outcome, as plain text with its line breaks. */
export function OutcomeDetail({
  heading,
  text,
  compact = false,
}: OutcomeDetailProps) {
  if (compact)
    return (
      <p>
        <span className="block text-xs text-muted-foreground">{heading}</span>
        {text}
      </p>
    );

  return (
    <>
      <h4 className="mt-4 mb-1 text-[13px] font-semibold text-strong">
        {heading}
      </h4>
      <p className="whitespace-pre-wrap wrap-anywhere">{text}</p>
    </>
  );
}
