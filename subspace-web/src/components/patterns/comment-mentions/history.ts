export interface Selection {
  readonly from: number;
  readonly to: number;
}

export interface Edit extends Selection {
  readonly value: string;
}

export function editHistory() {
  const prior: Edit[] = [];
  const later: Edit[] = [];

  return {
    add(edit: Edit) {
      prior.push(edit);

      if (prior.length > 100) prior.shift();
      later.length = 0;
    },
    move(current: Edit, back: boolean) {
      const from = back ? prior : later;
      const to = back ? later : prior;
      const next = from.pop();

      if (next !== undefined) to.push(current);

      return next;
    },
    clear() {
      prior.length = 0;
      later.length = 0;
    },
  };
}

export function readSelection(input: HTMLTextAreaElement): Selection {
  return { from: input.selectionStart, to: input.selectionEnd };
}
