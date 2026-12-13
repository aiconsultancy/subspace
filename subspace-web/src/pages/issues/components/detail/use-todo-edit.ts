import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

import { issueKeys } from "@/integrations/issues/keys.ts";
import { useUpdateTodo } from "@/integrations/issues/mutations.ts";
import { toApiError } from "@/lib/api/errors.ts";
import { splitFieldErrors, writeProblem } from "@/lib/api/messages.ts";

import type { IssueTodo } from "@/integrations/issues/types.ts";

/** Keeps the version being edited separate from newer versions from the server. */
export function useTodoEdit(
  identifier: string,
  issueKey: string,
  originalVersion: number,
  current: IssueTodo | undefined,
  onClose: () => void,
) {
  const [staleVersion, setStaleVersion] = useState<number>();
  const [problem, setProblem] = useState<string | null>(null);
  const [fieldProblem, setFieldProblem] = useState<string | null>(null);
  const save = useUpdateTodo(identifier, issueKey);
  const queryClient = useQueryClient();

  const changed = current !== undefined && current.version !== originalVersion;

  const awaitingRefresh =
    staleVersion !== undefined &&
    (current === undefined || current.version <= staleVersion);

  const handleRefresh = () => {
    void queryClient.invalidateQueries({
      queryKey: issueKeys.detail(issueKey),
    });
  };

  const submit = async (text: string) => {
    if (!current || awaitingRefresh || save.isPending) return false;

    setProblem(null);

    try {
      await save.mutateAsync({ todo: current, change: { text } });
      onClose();

      return true;
    } catch (error_) {
      const error = toApiError(error_);

      if (error.kind === "versionConflict") {
        setStaleVersion(current.version);
      } else {
        const { fields, others } = splitFieldErrors(error, { text: "text" });

        setFieldProblem(fields.text ?? null);

        if (others.length > 0) setProblem(others.join(" "));
        else if (!fields.text) setProblem(writeProblem(error, "to-do"));
      }

      return false;
    }
  };

  return {
    changed,
    awaitingRefresh,
    fieldProblem,
    problem,
    saving: save.isPending,
    submit,
    handleRefresh,
    clearFieldProblem: () => {
      setFieldProblem(null);
    },
  };
}
