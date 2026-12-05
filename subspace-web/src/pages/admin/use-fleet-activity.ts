import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { useServices } from "@/app/services-context.ts";
import {
  fleetActivityQuery,
  fleetDirectoryQuery,
} from "@/integrations/fleets/queries.ts";
import type { ActivityQuery } from "@/integrations/fleets/queries.ts";

export const outcomes = {
  ready: "Ready",
  waiting: "Waiting",
  failed: "Failed",
  info: "Information",
};

export function useFleetActivity() {
  const { api } = useServices();
  const fleets = useQuery(fleetDirectoryQuery(api));
  const [selected, setSelected] = useState<string>();
  const [outcome, setOutcome] = useState<keyof typeof outcomes | "">("");
  const [kind, setKind] = useState("");
  const [subjectInput, setSubjectInput] = useState("");
  const [subject, setSubject] = useState("");
  const fleetId = selected ?? fleets.data?.[0]?.id ?? "";

  const filters: ActivityQuery = {};

  if (outcome) filters.outcome = outcome;

  if (kind) filters.kind = kind;

  if (subject) filters.subject = subject;
  const activity = useInfiniteQuery(fleetActivityQuery(api, fleetId, filters));

  const rows = activity.data?.pages.flatMap(({ items }) => items) ?? [];

  const directoryProblem = fleets.data === undefined ? fleets.error : null;
  const activityProblem = activity.data === undefined ? activity.error : null;
  const problem = directoryProblem ?? activityProblem;

  function refresh() {
    if (fleets.data === undefined) void fleets.refetch();
    else void activity.refetch();
  }

  return {
    fleets,
    fleetId,
    setSelected,
    activity,
    outcome,
    setOutcome,
    kind,
    setKind,
    subjectInput,
    setSubjectInput,
    setSubject,
    rows,
    problem,
    refresh,
  };
}
