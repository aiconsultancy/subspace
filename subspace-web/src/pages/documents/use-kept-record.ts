import { useEffect, useState } from "react";

import { useServices } from "@/app/services-context.ts";
import { unlessGone } from "@/lib/api/errors.ts";

/**
 * The record at an address, or the last one there while it is read again, so
 * that an open editor keeps what was typed when the person's access changes.
 * Until the API has answered, none of it may show. A refusal forgets it, and
 * so does the end of the session.
 */
export function useKeptRecord<T>(
  address: string,
  record: T | undefined,
  error: unknown,
) {
  const { sessionResets } = useServices();
  const [last, setLast] = useState({ address, record });
  const before = last.address === address ? last.record : undefined;
  const kept = record ?? unlessGone(before, error);

  if (last.address !== address || last.record !== kept)
    setLast({ address, record: kept });

  useEffect(
    () =>
      sessionResets.register(() => {
        setLast({ address: "", record: undefined });
      }),
    [sessionResets],
  );

  return kept;
}
