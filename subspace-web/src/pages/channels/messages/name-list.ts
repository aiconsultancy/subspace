/** More names than this read worse than their number. */
const most = 8;

const list = new Intl.ListFormat("en-GB");

/** `Rowan, Moss and Juno`: each name once, and after eight how many others. */
export function nameList(names: readonly string[]) {
  const people = [...new Set(names)];
  const others = people.length - most;

  return list.format(
    others > 0
      ? [
          ...people.slice(0, most),
          `${others} ${others === 1 ? "other" : "others"}`,
        ]
      : people,
  );
}
