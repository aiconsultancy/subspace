#!/bin/sh
# pack-payload.sh OUT: write the installer payload, the directories subspace-installer/host-payload/roots lists, as
# OUT/payload.tgz and its source record as OUT/source.json, from the current directory. Both host installers run it:
# install.sh directly, install.ps1 through Git's own sh. POSIX sh and utilities (sed, tr, xargs, find), Git and tar.
#
# A Git checkout is snapshotted by Git itself, as `git add -A` would stage it, in a disposable index seeded from every
# stage of the checkout's own entries (without assume-unchanged or skip-worktree flags), with new objects only in a
# scratch repository that borrows the checkout's objects read-only. Git applies the checkout's own line-ending rules,
# so a pristine checkout, Windows' CRLF one or a legacy CRLF blob included, records localChanges false as
# `git status` would, and the VM gets the committed bytes; the archive is written from that tree with no output
# conversion. The checkout's own index and objects are never written. The checkout belongs to the operator running
# the installer, so a change while Git reads it is theirs, not a boundary. A checkout Git cannot read is refused,
# never sent as a release with its ignored files. Only a tree without .git, as a release archive, is archived as it
# is, with an all-null record.
set -eu

out=$1
die() { printf 'subspace-fleet: %s\n' "$*" >&2; exit 1; }
refuse() {
    die "$1 Fix that, install full Git (on Windows, Git for Windows, which includes sh), or install from a clean" \
        'release archive.'
}
json() { printf '"%s"' "$(printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g')"; }
unset GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR GIT_INDEX_FILE GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES
export LC_ALL=C
# The scratch repository, and Git run in the checkout on the scratch index and objects, never splitting that index
# into a shared one in the checkout's Git directory.
snap() { git --git-dir="$out/git" "$@"; }
scratch() { GIT_INDEX_FILE="$out/index" GIT_OBJECT_DIRECTORY="$out/git/objects" git -c core.splitIndex=false "$@"; }

# OUT/NAME: the lines of subspace-installer/host-payload/NAME, without carriage returns, comments or blank lines.
listed() {
    tr -d '\r' < "subspace-installer/host-payload/$1" | sed '/^#/d; /^$/d' > "$out/$1" ||
        die "Could not read the payload $1 list."
}

# The first declared origin, judged on its bytes: no control character or DEL anywhere (a line break becomes \001
# here), and only visible ASCII before any query or fragment, which are dropped with any user information.
origin() {
    url=$(git config --null --get-all remote.origin.url 2>/dev/null | tr '\000\012' '\012\001' | head -n 1)
    ! printf '%s\n' "$url" | grep -q '[[:cntrl:]]' || return 1
    url=${url%%[?#]*}
    printf '%s\n' "$url" | grep -Eq '^[!-~]+$' &&
        printf '%s\n' "$url" | grep -Eq '^https://([^/]*@)?(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9._-]+)(:[0-9]+)?/' || return 1
    printf '%s\n' "$url" | sed -E 's#^https://([^/]*@)?#https://#'
}

# The scratch repository, borrowing the checkout's objects through an alternate, with an attributes file that stops
# git archive converting, filtering or leaving out anything.
start_snapshot() {
    message=$(git rev-parse --show-prefix 2>&1) || refuse "Git cannot read this checkout: $message."
    [ -z "$message" ] || refuse 'The .git here is not a checkout Git can use.'
    # Git before 2.29 knows only SHA-1, and rejects --object-format even when it names sha1.
    format=$(git rev-parse --show-object-format 2>/dev/null) || format=sha1
    [ "$format" != sha256 ] || set -- --object-format=sha256
    git init -q --bare --template= "$@" "$out/git" || die 'Could not start the snapshot.'
    objects=$(git rev-parse --git-path objects) || refuse "Git cannot find this checkout's objects."
    # Git for Windows' sh prints the Windows path Git itself reads with pwd -W.
    objects=$(cd "$objects" && { pwd -W 2>/dev/null || pwd -P; }) || refuse "Git cannot find this checkout's objects."
    mkdir -p "$out/git/objects/info" "$out/git/info"
    printf '%s\n' "$objects" > "$out/git/objects/info/alternates"
    echo '* -text -crlf -filter -ident -working-tree-encoding -export-ignore -export-subst' > "$out/git/info/attributes"
}

# The snapshot's tree, staged in the checkout as `git add -A` would, from every entry of its own index.
stage_snapshot() {
    git ls-files -s -z -- "$@" > "$out/staged" || refuse "Git cannot read this checkout's index."
    scratch update-index -z --index-info < "$out/staged" || die 'Could not seed the payload snapshot.'
    scratch add -A -- "$@" || die 'Git could not snapshot the installer payload.'
    # git archive gives every file mode 0644 or 0755 whatever its mode on disk, so a private file would arrive
    # world-readable: on POSIX every staged file must already be. (A release archive keeps each file's own mode,
    # which the receiver never widens, so it needs no check.)
    case $(uname -s) in MINGW*|MSYS*|CYGWIN*) ;; *)
        scratch ls-files -z -- "$@" > "$out/files" || die 'Could not list the installer payload.'
        xargs -0 sh -c 'find "$@" -prune -type f ! -perm -004 -print' sh < "$out/files" > "$out/private" ||
            die 'Could not check the installer payload modes.'
        [ ! -s "$out/private" ] || die "Installer payload file is not world-readable: $(head -n 1 "$out/private")"
    esac
    scratch write-tree || die 'Could not snapshot the installer payload.'
}

# The record of a checkout whose snapshot is the tree $1: its HEAD commit, origin and whether the tree differs. An
# unborn branch (HEAD names a branch with no commit yet) has no commit; any other unreadable HEAD is refused.
record_checkout() {
    tree=$1
    shift
    if ! head=$(git rev-parse --verify -q 'HEAD^{commit}'); then
        if branch=$(git symbolic-ref -q HEAD) && ! git show-ref --verify -q "$branch"; then return 0; fi
        refuse "Git cannot read this checkout's HEAD: $(git rev-parse --verify 'HEAD^{commit}' 2>&1)."
    fi
    commit=$(json "$head")
    if url=$(origin); then repo=$(json "$url"); fi
    previous=$(git ls-tree "$head" -- "$@") || die 'Could not read the committed payload tree.'
    current=$(snap ls-tree "$tree" -- "$@") || die 'Could not read the snapshot tree.'
    if [ "$previous" = "$current" ]; then dirty=false; else dirty=true; fi
}

pack_checkout() {
    command -v git >/dev/null || refuse 'This is a Git checkout, and Git is not installed.'
    # Each root is a literal path, never a pattern.
    for root do set -- "$@" ":(literal)$root"; shift; done
    start_snapshot
    tree=$(stage_snapshot "$@")
    # The modes git archive writes are its own (0644 and 0755), whatever umask the operator's tar.umask names.
    snap -c tar.umask=0022 archive --format=tar.gz -o "$out/payload.tgz" "$tree" ||
        die 'Could not package the installer.'
    record_checkout "$tree" "$@"
}

pack_release() {
    listed excludes
    while IFS= read -r pattern; do set -- --exclude "$pattern" "$@"; done < "$out/excludes"
    if tar --help 2>&1 | grep -q -- '--no-xattrs'; then set -- --no-xattrs "$@"; fi
    if tar --help 2>&1 | grep -q -- '--no-mac-metadata'; then set -- --no-mac-metadata "$@"; fi
    COPYFILE_DISABLE=1 tar -czf "$out/payload.tgz" "$@" || die 'Could not package the installer.'
}

listed roots
[ -s "$out/roots" ] || die 'The payload roots list names no directory.'
set --
while IFS= read -r root; do set -- "$@" "$root"; done < "$out/roots"
repo=null commit=null dirty=null
# Only a tree with no .git at all is a release: a dangling .git link is a broken checkout.
if [ -e .git ] || [ -L .git ]; then pack_checkout "$@"; else pack_release "$@"; fi
printf '{"repo":%s,"commit":%s,"localChanges":%s}\n' "$repo" "$commit" "$dirty" > "$out/source.json"
