/** Open the thread without moving either the page or the channel. */
export const openThread = (thread: string) => ({
  to: "." as const,
  search: <Search extends object>(previous: Search) => ({
    ...previous,
    details: "thread" as const,
    thread,
    message: undefined,
  }),
  resetScroll: false,
});

/** The address with the panel beside the channel closed. */
export const withoutDetails = <Search extends object>(search: Search) => ({
  ...search,
  details: undefined,
  thread: undefined,
});
