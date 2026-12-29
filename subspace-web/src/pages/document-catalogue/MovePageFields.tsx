import { Callout } from "@/components/patterns/Callout.tsx";
import { FormField } from "@/components/patterns/FormField.tsx";
import { describedBy, invalidWith } from "@/components/patterns/field-aria.ts";
import { NativeSelect } from "@/components/ui/input.tsx";

import { notMoved } from "./page-tree.ts";
import { topChoice } from "./use-move-page.ts";

import type { MovePage } from "./use-move-page.ts";

interface MovePageFieldsProps {
  readonly formId: string;
  readonly move: MovePage;
}

const parentId = "move-page-parent";
const problemId = "move-page-problem";

function movesAlong(count: number) {
  if (count === 0) return null;

  return count === 1
    ? "The page below it moves with it."
    : `The ${String(count)} pages below it move with it.`;
}

/** Every place in the tree, why the chosen one does not fit, and what moves along. */
export function MovePageFields({ formId, move }: MovePageFieldsProps) {
  const { problem, along } = move;

  return (
    <form
      id={formId}
      noValidate
      className="flex flex-col gap-4"
      onSubmit={(event) => {
        event.preventDefault();

        if (move.ready) move.handleMove();
      }}
    >
      {move.error ? (
        <Callout tone="warning">
          {notMoved(move.page.title, move.error)}
        </Callout>
      ) : null}
      <FormField id={parentId} label="Put it under" help={movesAlong(along)}>
        <NativeSelect
          id={parentId}
          value={move.choice}
          disabled={move.moving}
          aria-invalid={invalidWith(problem)}
          aria-describedby={describedBy(
            problem !== null && problemId,
            along > 0 && `${parentId}-help`,
          )}
          onChange={(event) => {
            move.handleChoose(event.target.value);
          }}
        >
          <option value="">Choose a page</option>
          <option value={topChoice}>No page, the top level</option>
          {move.places.map(({ page, level }) => (
            <option key={page.id} value={page.id}>
              {"\u00A0\u00A0\u00A0".repeat(level - 1)}
              {page.title}
            </option>
          ))}
        </NativeSelect>
      </FormField>
      {problem === null ? null : (
        <div id={problemId}>
          <Callout tone="error">{problem}</Callout>
        </div>
      )}
    </form>
  );
}
