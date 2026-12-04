import { Link } from "@tanstack/react-router";

export interface ProjectKeyProps {
  /** The project key, such as "PLAT". */
  readonly projectKey: string;
  /** The project name, printed after the key when given. */
  readonly name?: string;
  /** Link to the project's page. */
  readonly linked?: boolean;
}

const keyClass =
  "inline-block rounded-sm border border-line bg-background px-1.5 font-mono text-xs leading-[18px] font-semibold tracking-wide text-strong";

/**
 * A project key in a small box, optionally followed by the name and
 * optionally linked to the project.
 */
export function ProjectKey({
  projectKey,
  name,
  linked = false,
}: ProjectKeyProps) {
  const content = (
    <>
      <span className={keyClass}>{projectKey}</span>
      {name === undefined ? null : (
        <span className="truncate group-hover:underline">{name}</span>
      )}
    </>
  );

  if (!linked)
    return (
      <span className="inline-flex min-w-0 items-center gap-2" title={name}>
        {content}
      </span>
    );

  return (
    <Link
      to="/projects/$projectKey"
      params={{ projectKey }}
      aria-label={
        name === undefined
          ? `Project ${projectKey}`
          : `Project ${projectKey}, ${name}`
      }
      className="group inline-flex min-w-0 items-center gap-2 rounded-sm no-underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-solid focus-visible:outline-ring"
    >
      {content}
    </Link>
  );
}
