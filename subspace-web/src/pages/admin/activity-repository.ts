export const repositoryLimit = 160;

export function activityRepository(value: string | undefined) {
  const repository = value?.trim().toLowerCase();

  if (
    repository &&
    repository.length <= repositoryLimit &&
    !/\p{Cc}/u.test(repository)
  )
    return repository;

  return;
}
