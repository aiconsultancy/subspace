#!/bin/sh
# pack-payload.sh OUT DIR: write the installer payload, the directories DIR/subspace-installer/host-payload/roots
# lists, as OUT/payload.tgz, its source record as OUT/source.json and its receiver as OUT/receiver.sh. Both host
# installers run it: install.sh directly, install.ps1 through Git's own sh. POSIX sh and its utilities (awk, find,
# grep, head, iconv, mktemp, sed, tr, uname, xargs), Git and tar.
#
# Snapshot like git add -A, without writing the operator's Git index or objects. Only a tree without .git is a release.
set -eu

receiver=subspace-installer/vm/receive-payload.sh
die() { printf 'subspace-fleet: %s\n' "$*" >&2; exit 1; }
# OUT as the shell names it once entered, before changing into the checkout: relative or absolute, a drive-qualified
# Windows path (C:/...) under Git's sh included, which no leading-slash test recognises.
out=$(cd -- "$1" && pwd) || die "Could not enter the payload output directory $1."
refuse() {
    die "$1 Fix that, install full Git (on Windows, Git for Windows, which includes sh), or install from a clean" \
        'release archive.'
}
work=$(mktemp -d) || die 'Could not create payload scratch space.'
trap 'rm -rf -- "$work"' EXIT
trap 'exit 1' HUP INT TERM
platform=$(uname -s)
case $platform in MINGW*|MSYS*|CYGWIN*) windows=true ;; *) windows=false ;; esac
# Capture Git's diagnostic once; a checkout read failure also explains the supported alternatives.
checked_git() {
    on_failure=$1 reason=$2
    shift 2
    "$@" 2> "$work/git-error" || "$on_failure" "$reason: $(cat "$work/git-error")"
}
json() { printf '"%s"' "$(printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g')"; }
unset GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR GIT_INDEX_FILE GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES
# Each root is a literal path, never a pattern.
export LC_ALL=C GIT_LITERAL_PATHSPECS=1
cd -- "$2" || die "Could not enter the installer tree $2."
# The scratch repository, and Git run in the checkout on the scratch index and objects, never splitting that index
# into a shared one in the checkout's Git directory.
snap() { git --git-dir="$work/git" "$@"; }
scratch() { GIT_INDEX_FILE="$work/index" GIT_OBJECT_DIRECTORY="$work/git/objects" git -c core.splitIndex=false "$@"; }

# Check each command before the filtered list can be used.
listed() {
    # Some awks ignore NUL bytes. Map them to SOH, which the grammar always rejects, even in comments.
    tr '\000' '\001' < "subspace-installer/host-payload/$1" > "$work/raw" ||
        die "Could not read the payload $1 list."
    # GNU iconv's UTF-8-to-UTF-8 conversion accepts code points outside Unicode; UTF-16 does not.
    iconv -f UTF-8 -t UTF-16LE < "$work/raw" > /dev/null ||
        die "Could not read the payload $1 list as UTF-8."
    awk -f subspace-installer/host-payload/lines.awk \
        "$work/raw" > "$work/$1" || die "Invalid encoding or control character in the payload $1 list."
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

start_snapshot() {
    prefix=$(checked_git refuse 'Git cannot read this checkout' git rev-parse --show-prefix)
    [ -z "$prefix" ] || refuse 'The .git here is not a checkout Git can use.'
    # Git before 2.29 rejects --object-format even for SHA-1.
    format=$(git rev-parse --show-object-format 2>/dev/null) || format=sha1
    [ "$format" != sha256 ] || set -- --object-format=sha256
    checked_git die 'Could not start the snapshot' git init -q --bare --template= "$@" "$work/git"
    objects=$(checked_git die "Git cannot find this checkout's objects" git rev-parse --git-path objects)
    objects=$(cd "$objects" && if "$windows"; then pwd -W 2>/dev/null || pwd -P; else pwd -P; fi) ||
        refuse "Git cannot find this checkout's objects."
    mkdir -p "$work/git/objects/info" "$work/git/info"
    printf '%s\n' "$objects" > "$work/git/objects/info/alternates"
    echo '* -text -crlf -filter -ident -working-tree-encoding -export-ignore -export-subst' \
        > "$work/git/info/attributes"
}

# Both modes check each entry (and every parent) without following directory symlinks.
cat > "$work/check-modes" <<'SH'
kind=$1
shift
[ "$#" -gt 0 ] || exit 0
for path do
    while [ "${path%/*}" != "$path" ]; do
        path=${path%/*}
        set -- "$@" "$path"
    done
done
case $kind in
    checkout) find "$@" -prune \( -type f ! -perm -004 -o -type d ! -perm -005 \) -print ;;
    release) find "$@" -prune \( ! -type d -o ! -perm -005 \) -print ;;
esac
SH

require_public() {
    [ ! -s "$work/private" ] || die "Installer payload entry is not world-readable or is not a real directory: $(head -n 1 "$work/private")"
}

# The snapshot's tree, staged in the checkout as `git add -A` would, from every entry of its own index.
stage_snapshot() {
    checked_git refuse "Git cannot read this checkout's index" git ls-files -s -z -- "$@" > "$work/staged"
    checked_git die 'Could not seed the payload snapshot' scratch update-index -z --index-info < "$work/staged"
    checked_git die 'Git could not snapshot the installer payload' scratch add -A -- "$@"
    if ! "$windows"; then
        checked_git die 'Could not list the installer payload' scratch ls-files -z -- "$@" > "$work/files"
        # Git archive widens modes to 0644/0755.
        xargs -0 -n 128 sh "$work/check-modes" checkout < "$work/files" > "$work/private" ||
            die 'Could not check the installer payload modes.'
        require_public
    fi
    checked_git die 'Could not snapshot the installer payload' scratch write-tree
}

record_checkout() (
    head=$1 tree=$2
    shift 2
    commit=$(json "$head")
    repo=null
    if url=$(origin); then repo=$(json "$url"); fi
    previous=$(checked_git die 'Could not read the committed payload tree' git ls-tree "$head" -- "$@")
    current=$(checked_git die 'Could not read the snapshot tree' snap ls-tree "$tree" -- "$@")
    if [ "$previous" = "$current" ]; then dirty=false; else dirty=true; fi
    printf '{"repo":%s,"commit":%s,"localChanges":%s}\n' "$repo" "$commit" "$dirty" > "$work/source.json"
)

pack_checkout() (
    command -v git >/dev/null || refuse 'This is a Git checkout, and Git is not installed.'
    start_snapshot
    head=$(checked_git refuse "Git cannot read this checkout's HEAD" git rev-parse --verify 'HEAD^{commit}')
    tree=$(stage_snapshot "$@")
    record_checkout "$head" "$tree" "$@"
    entry=$(checked_git die 'Could not list the snapshot receiver' snap ls-tree "$tree" -- "$receiver")
    case $entry in '100644 blob '*|'100755 blob '*) ;; *) die 'The snapshot payload receiver is not a regular file.' ;; esac
    checked_git die 'Could not copy the snapshot receiver' snap cat-file blob "$tree:$receiver" > "$work/receiver.sh"
    checked_git die 'Could not package the installer' \
        snap -c tar.umask=0022 archive --format=tar.gz -o "$work/payload.tgz" "$tree"
)

pack_release() (
    sh "$work/check-modes" release "$@" > "$work/private" || die 'Could not inspect the release payload roots.'
    require_public
    sh "$work/check-modes" release "${receiver%/*}" > "$work/private" || die 'Could not inspect the release receiver.'
    require_public
    [ -f "$receiver" ] && [ ! -L "$receiver" ] || die 'The release payload receiver is not a regular file.'
    cp -- "$receiver" "$work/receiver.sh" || die 'Could not copy the release receiver.'
    while IFS= read -r pattern || [ -n "$pattern" ]; do set -- --exclude "$pattern" "$@"; done < "$work/excludes"
    tar --help > "$work/tar-help" 2>&1 || die 'Could not read tar options.'
    if grep -q -- '--no-xattrs' "$work/tar-help"; then set -- --no-xattrs "$@"; fi
    if grep -q -- '--no-mac-metadata' "$work/tar-help"; then set -- --no-mac-metadata "$@"; fi
    COPYFILE_DISABLE=1 tar -czf "$work/payload.tgz" "$@" || die 'Could not package the installer.'
    tar -tvzf "$work/payload.tgz" > "$work/modes" || die 'Could not check the release payload modes.'
    awk '/^[-d]/ && (substr($1, 8, 1) != "r" || ($1 ~ /^d/ && substr($1, 10, 1) !~ /^[xt]$/)) {
            print; exit }' "$work/modes" > "$work/private" || die 'Could not check the release payload modes.'
    require_public
    printf '{"repo":null,"commit":null,"localChanges":null}\n' > "$work/source.json"
)

listed roots
set --
while IFS= read -r root || [ -n "$root" ]; do
    # As in install.ps1: relative slash-separated parts, no dot, dot-dot, empty or option-like part.
    case /$root/ in *//*|*/./*|*/../*|*/-*|*\\*|*:*) die "Invalid payload root: $root" ;; esac
    set -- "$@" "$root"
done < "$work/roots"
[ "$#" -gt 0 ] || die 'The payload roots list names no directory.'
listed excludes
git_entry=$(find . ! -name . -prune -name .git -print) || die 'Could not check whether the installer tree has .git.'
if [ -n "$git_entry" ]; then
    pack_checkout "$@"
else
    pack_release "$@"
fi
mv -- "$work/payload.tgz" "$work/source.json" "$work/receiver.sh" "$out/"
