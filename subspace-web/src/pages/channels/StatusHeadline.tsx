import { RefText } from "@/components/content/RefText.tsx";

/** The briefing headline or a placeholder when no briefing is available. */
export function StatusHeadline({ text }: { readonly text: string }) {
  return (
    <h3 className="text-[21px] leading-[27px] font-semibold text-balance break-words text-strong md:text-[24px] md:leading-[30px]">
      <RefText text={text} />
    </h3>
  );
}
