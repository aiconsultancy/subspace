"""Identity and installed baseline evidence for a previously selected deployment."""

from fleet_validate import COMMIT_SHA
from git_source import remote_key

NAMES = ("subspace", "stargate")


def recorded_revision(entry, repository):
    key = remote_key(repository)
    return (key is not None and isinstance(entry, dict) and remote_key(entry.get("repository")) == key
            and isinstance(entry.get("commit"), str) and COMMIT_SHA.fullmatch(entry["commit"]))


def history_key(prior):
    """Only complete, canonical evidence can authorise another publication of the same target."""
    base, selected = prior.base, prior.selected
    if not all(isinstance(s, dict) and isinstance(s.get("components"), dict)
               and s["components"].keys() == set(NAMES) for s in (base, selected)):
        return None
    for name in (*NAMES, "deployment"):
        old, new = (s.get(name) if name == "deployment" else s["components"][name] for s in (base, selected))
        repo = old.get("repository") if isinstance(old, dict) else None
        if not recorded_revision(old, repo) or not recorded_revision(new, repo):
            return None
    return remote_key(base["deployment"]["repository"])


def changed_installation(prior, base):
    old_key = history_key(prior) if base else None
    if old_key is None:
        return False
    if base.get("deployment"):
        new_key = remote_key(base["deployment"]["repository"])
        if new_key is None:
            return False
        if old_key != new_key:
            return True
    if any(prior.base.get(key) != base.get(key) for key in ("settingsDigest", "forks")):
        return True
    old = prior.base["components"]
    if old.keys() != base["components"].keys():
        return True
    for name, entry in base["components"].items():
        if entry == old[name]:
            continue
        applied = prior.selected["components"][name]
        if not recorded_revision(applied, entry["repository"]):
            return True
        if (entry["commit"] == old[name]["commit"] or entry["commit"] != applied["commit"]
                or entry.get("branch") != old[name].get("branch")):
            return True
        if name in base.get("forks", {}) and entry.get("incorporatedUpstream") != prior.target.get(name, {}).get("commit"):
            return True
    return False


def proved_new_release(previous, target):
    """Compare complete release pairs from the same upstream sources."""
    if not all(isinstance(pair, dict) and pair.keys() == set(NAMES) for pair in (previous, target)):
        return False
    for name in NAMES:
        entry = previous[name]
        repo = entry.get("repository") if isinstance(entry, dict) else None
        if not recorded_revision(entry, repo) or not recorded_revision(target[name], repo):
            return False
    return any(target[name]["commit"] != previous[name]["commit"] for name in NAMES)
