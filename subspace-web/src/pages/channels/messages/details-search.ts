/** The address with the panel beside the channel closed. */
export const withoutDetails = <Search extends object>(search: Search) => ({
  ...search,
  details: undefined,
  thread: undefined,
});
