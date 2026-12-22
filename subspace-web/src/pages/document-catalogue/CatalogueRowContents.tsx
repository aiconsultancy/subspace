export function CatalogueRowContents({
  title,
  details,
  archived,
}: {
  readonly title: string;
  readonly details: string;
  readonly archived: boolean;
}) {
  return (
    <>
      <span className="font-semibold wrap-anywhere text-strong">{title}</span>
      <span className="text-sm text-muted-foreground">
        {details}
        {archived ? " · Archived" : ""}
      </span>
    </>
  );
}
