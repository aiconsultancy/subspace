import { RefText } from "@/components/content/RefText.tsx";

/** The briefing headline or a placeholder when no briefing is available. */
export function StatusHeadline({
  text,
  initial = false,
}: {
  readonly text?: string | undefined;
  readonly initial?: boolean;
}) {
  const fallback = initial
    ? "Waiting for the first briefing"
    : "No briefing available";

  return (
    <h3 className="text-[21px] leading-[27px] font-semibold text-balance break-words text-strong md:text-[24px] md:leading-[30px]">
      <RefText text={text ?? fallback} />
    </h3>
  );
}
