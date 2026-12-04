export interface OutcomeDetailProps {
  readonly heading: string;
  readonly text: string;
}

/** A note under the outcome, as plain text with its line breaks. */
export function OutcomeDetail({ heading, text }: OutcomeDetailProps) {
  return (
    <>
      <h4 className="mt-4 mb-1 text-[13px] font-semibold text-strong">
        {heading}
      </h4>
      <p className="whitespace-pre-wrap wrap-anywhere">{text}</p>
    </>
  );
}
