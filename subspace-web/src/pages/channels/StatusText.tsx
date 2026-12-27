import { RefText } from "@/components/content/RefText.tsx";

/** One part of a status, with its keys as tiles; nothing for an empty part. */
export function StatusText({ text }: { readonly text: string }) {
  return text === "" ? null : (
    <p className="max-w-[68ch] text-[15px] leading-[1.6] break-words whitespace-pre-line">
      <RefText text={text} />
    </p>
  );
}
