import { useDocumentTypes } from "@/integrations/projects/document-types.ts";
import { typeLabel } from "@/pages/projects/document-types/type-label.ts";

/** Names a type by its ID; undefined for none, and until the types are read. */
export function useTypeLabel() {
  const types = useDocumentTypes().data?.items;

  return (id: string | null) => {
    const type = types?.find((item) => item.id === id);

    return type && typeLabel(type);
  };
}
