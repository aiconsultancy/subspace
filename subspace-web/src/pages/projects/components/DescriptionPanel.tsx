import { Markdown } from "@/components/content/index.ts";
import { Panel } from "@/components/patterns/Panel.tsx";

export interface DescriptionPanelProps {
  readonly description: string;
}

/** The project's description, when it has one. */
export function DescriptionPanel({ description }: DescriptionPanelProps) {
  if (description === "") return null;

  return (
    <Panel label="Description" className="mb-4">
      <Markdown source={description} />
    </Panel>
  );
}
