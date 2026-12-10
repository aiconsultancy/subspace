# Specification

- Settings shows Application, Subspace and Spaces. A signed-in Subspace API
  account sees Fleets and Initiatives, plus Headscale when the build uses
  device pairing. Sign-in remains in Account and device enrolment still starts
  at launch. A NETT account sees the Subspace settings its backend supports. The GitHub-only build keeps
  Application and Spaces, including its GitHub account and favourites.
- List the initiatives that the signed-in person can access and show their
  effective fleets. The list supports name search. Open an initiative to see
  its fleets and linked repositories.
- A human organisation administrator can create a top-level initiative, with
  their account as its owner and a member. They can choose several direct
  fleets, nominate a primary fleet and save the assignment. Inherited fleets
  are displayed as such.
- An administrator can add or remove a repository by GitHub name. A new link
  starts with fleet checkout disabled. When a project still uses a repository,
  the editor explains the refusal.
- Each change applies through its own button and uses the version returned by
  the API. A stale record or unconfirmed write offers a reload. Saving refreshes
  affected Spaces while preserving the active initiative.
