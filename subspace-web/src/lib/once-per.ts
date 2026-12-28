/** Makes something for each owner once, and gives the same one back after that. */
export function oncePer<Owner extends WeakKey, Made>(
  make: (owner: Owner) => Made,
) {
  const made = new WeakMap<Owner, Made>();

  return (owner: Owner) => {
    const existing = made.get(owner);

    if (existing !== undefined) return existing;

    const fresh = make(owner);

    made.set(owner, fresh);

    return fresh;
  };
}
