interface EvidenceRemovalProblemProps {
  readonly message: string | null;
}

/** Why the last try failed. It is not read out here: a toast does that. */
export function EvidenceRemovalProblem({
  message,
}: EvidenceRemovalProblemProps) {
  if (message === null) return null;

  return <p className="text-[13px] font-medium text-danger">{message}</p>;
}
