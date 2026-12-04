import { Callout } from "./Callout.tsx";

export interface ReadOnlyNoticeProps {
  /** The initiative's name, when known. */
  readonly initiative?: string | null;
}

/** Tells a viewer what they can and cannot do in an initiative. */
export function ReadOnlyNotice({ initiative }: ReadOnlyNoticeProps) {
  return (
    <Callout tone="info" className="mb-4">
      <strong className="font-semibold">
        {initiative
          ? `You can view ${initiative}.`
          : "You can view this initiative."}
      </strong>{" "}
      You can follow issues and choose your notifications. Ask an administrator
      for contributor access to change issues, comment or answer decisions.
    </Callout>
  );
}
