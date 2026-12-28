"""What the fictional GitHub of github_test_server.py is made of."""

from typing import NamedTuple


class Story(NamedTuple):
    """Everything the fixture says that names somebody or something: acme's in the server's own module, or the
    web app's team Marsh in github_sample_data.py. The texts and files that name nobody serve every story."""
    viewer: str
    work_viewer: str
    sign_in: str  # who signs in through the browser or with a device code
    user_code: str  # that device code
    people: dict  # names by login
    repos: dict  # database ids by full name
    prs: list
    issues: list
    pr_bodies: dict  # by head branch; without one, the server's default text
    diffs: dict  # files by head branch; without one, the server's default files
    teams: dict  # the teams each repository also asks to review
    comments: list
    tasks: list
    runs: list
    reruns: set
    environments: list
    releases: dict
    searchable_repos: list
    job_log: tuple
