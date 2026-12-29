import { SettingsNavigation } from "./SettingsNavigation.tsx";
import { useSettingsSections } from "./use-settings-sections.tsx";

import type { Project } from "@/integrations/projects/types.ts";

export function SettingsContent({ project }: { readonly project: Project }) {
  const { editable, sections } = useSettingsSections(project);

  return (
    <div
      key={`${project.id}-${String(editable)}`}
      className="flex flex-col gap-4"
    >
      <SettingsNavigation
        editable={editable}
        project={project}
        sections={sections}
      />
      {sections.map(({ id, panel }) => (
        <div key={id} id={id} className="flex flex-col gap-4">
          {panel}
        </div>
      ))}
    </div>
  );
}
