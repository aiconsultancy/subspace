import { cn } from "cn";

import { MatchedText } from "@/components/patterns/MatchedText.tsx";
import { useDocumentHome } from "@/pages/documents/use-document-home.ts";
import { checkboxClass } from "@/pages/issues/components/fields.ts";

import type { DocumentSearchItem } from "@/integrations/documents/types.ts";

interface DocumentChoiceProps {
  readonly document: DocumentSearchItem;
  /** What was searched for. */
  readonly term: string;
  /** On the issue already: ticked, and not to be changed here. */
  readonly linked: boolean;
  readonly ticked: boolean;
  readonly disabled: boolean;
  readonly onTick: (id: string, ticked: boolean) => void;
}

/** One document of the picker, with its type and where it lives. */
export function DocumentChoice({
  document: { id, title, home, documentType, snippet },
  term,
  linked,
  ticked,
  disabled,
  onTick,
}: DocumentChoiceProps) {
  const { label } = useDocumentHome(home);
  const details = [documentType?.name, label].flatMap((part) => part ?? []);

  return (
    <li>
      <label
        className={cn(
          "grid grid-cols-[16px_minmax(0,1fr)] gap-x-2.5 px-3 py-2.5",
          ticked && !linked && "bg-accent",
        )}
      >
        <input
          type="checkbox"
          checked={linked || ticked}
          disabled={linked || disabled}
          onChange={(event) => {
            onTick(id, event.target.checked);
          }}
          className={cn(checkboxClass, "mt-0.5")}
        />
        <span
          className={cn(
            "font-semibold wrap-anywhere",
            linked ? "text-muted-foreground" : "text-strong",
          )}
        >
          {title}
        </span>
        <span className="col-start-2 text-[13px] wrap-anywhere text-muted-foreground">
          {linked ? "Already linked" : details.join(", ")}
        </span>
        {linked || !snippet ? null : (
          <span className="col-start-2 text-[13px] wrap-anywhere text-muted-foreground">
            “<MatchedText text={snippet} term={term} />”
          </span>
        )}
      </label>
    </li>
  );
}
