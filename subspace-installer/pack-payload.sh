#!/bin/sh
# pack-payload.sh OUT PATH...: write the installer payload as OUT/payload.tgz and its source record as
# OUT/source.json, from the current directory. Both host installers run it: install.sh directly, install.ps1 through
# Git's own sh. POSIX sh, Git and tar only.
#
# In a Git checkout the payload is a snapshot of exactly the files Git selects (tracked, plus untracked files that
# are not ignored), hashed from disk without filters into a scratch repository, and archived from the tree written
# there; the record's localChanges compares that tree with HEAD's. The checkout's own index and objects are never
# written. Each file is read once by Git, after it was checked: the checkout belongs to the operator running the
# installer, so a change between the check and the read is theirs, not a boundary. Elsewhere, as in a release
# archive, the paths are archived as they are, and the record is all null.
set -eu

out=$1
shift
die() { printf 'subspace-fleet: %s\n' "$*" >&2; exit 1; }
json() { printf '"%s"' "$(printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g')"; }
unset GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR GIT_INDEX_FILE GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES
export LC_ALL=C
repo=null commit=null dirty=null

# The first declared origin, judged on its bytes: no control character or DEL anywhere (a line break becomes \001
# here), and only visible ASCII before any query or fragment, which are dropped with any user information.
origin() {
    url=$(git config --null --get-all remote.origin.url 2>/dev/null | tr '\000\012' '\012\001' | head -n 1)
    [ -n "$url" ] && ! printf '%s\n' "$url" | grep -q '[[:cntrl:]]' || return 1
    url=$(printf '%s\n' "$url" | sed 's/[?#].*//')
    printf '%s\n' "$url" | grep -Eq '^[!-~]+$' || return 1
    printf '%s\n' "$url" |
        grep -Eq '^https://([^/]*@)?(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9._-]+)(:[0-9]+)?/[!-~]*$' || return 1
    printf '%s\n' "$url" | sed -E 's#^https://([^/]*@)?#https://#'
}

if [ -e .git ]; then
    [ "$(git rev-parse --is-inside-work-tree 2>/dev/null)" = true ] || die 'Could not read the installer Git checkout.'
    snap() { git --git-dir="$out/git" "$@"; }
    format=$(git rev-parse --show-object-format 2>/dev/null) || format=sha1
    case $format in sha1|--show-object-format) option= ;; *) option=--object-format=$format ;; esac
    git init -q --bare --template= ${option:+"$option"} "$out/git" || die 'Could not start the snapshot.'
    # Archive the bytes as hashed: no attribute converts, filters or leaves out a file.
    mkdir -p "$out/git/info"
    echo '* -text -crlf -filter -ident -working-tree-encoding -export-ignore -export-subst' > "$out/git/info/attributes"
    git ls-files -z --cached --others --exclude-standard -- "$@" > "$out/listed" ||
        die 'Could not list the installer payload.'
    [ "$(tr -cd '\012' < "$out/listed" | wc -c)" -eq 0 ] || die 'An installer payload file name contains a line break.'
    tr '\000' '\012' < "$out/listed" > "$out/paths"
    : > "$out/modes"; : > "$out/files"; : > "$out/links"
    while IFS= read -r path; do
        if [ -L "$path" ]; then
            hash=$(printf '%s' "$(readlink -- "$path")" | snap hash-object -w --no-filters --stdin) ||
                die "Could not read the installer payload link: $path"
            printf '120000 %s\t%s\000' "$hash" "$path" >> "$out/links"
        elif [ -d "$path" ]; then
            continue  # A tracked file replaced by a directory: Git lists the files in it too.
        elif [ -f "$path" ]; then
            if [ -x "$path" ]; then echo 100755; else echo 100644; fi >> "$out/modes"
            printf '%s\n' "$path" >> "$out/files"
        elif [ -e "$path" ]; then
            die "Unsupported installer payload entry: $path"
        fi  # A tracked deletion is absent from the snapshot.
    done < "$out/paths"
    [ -s "$out/files" ] || [ -s "$out/links" ] || die 'The installer payload is empty.'
    if [ "$(git config --type=bool core.fileMode 2>/dev/null || echo true)" = false ]; then
        # Windows keeps no executable bits, and may check symbolic links out as files: take each mode from the
        # index, and for a new file, from the list of files the VM runs directly.
        git ls-files -s -z -- "$@" | tr '\000' '\012' > "$out/staged"
        awk -F '\t' -v staged="$out/staged" -v listed=subspace-installer/vm/executables '
            FILENAME == staged { split($1, entry, " "); mode[$2] = entry[1]; next }
            FILENAME == listed { exe[$0] = 1; next }
            { print ($0 in mode) ? mode[$0] : ($0 in exe) ? "100755" : "100644" }' \
            "$out/staged" subspace-installer/vm/executables "$out/files" > "$out/modes"
    else
        tr '\012' '\000' < "$out/files" | xargs -0 sh -c 'find "$@" -prune ! -perm -004 -print' sh > "$out/private" ||
            die 'Could not check the installer payload modes.'
        [ ! -s "$out/private" ] || die "Installer payload file is not world-readable: $(head -n 1 "$out/private")"
    fi
    snap hash-object -w --no-filters --stdin-paths < "$out/files" > "$out/hashes" ||
        die 'Could not read the installer payload.'
    { paste -d ' \t' "$out/modes" "$out/hashes" "$out/files" | tr '\012' '\000'; cat "$out/links"; } |
        GIT_INDEX_FILE="$out/index" snap update-index -z --index-info || die 'Could not stage the installer payload.'
    tree=$(GIT_INDEX_FILE="$out/index" snap write-tree) || die 'Could not snapshot the installer payload.'
    snap archive --format=tar.gz -o "$out/payload.tgz" "$tree" || die 'Could not package the installer.'
    if head=$(git rev-parse --verify -q 'HEAD^{commit}'); then
        commit=$(json "$head")
        if url=$(origin); then repo=$(json "$url"); fi
        previous=$(git ls-tree "$head" -- "$@") || die 'Could not read the committed payload tree.'
        current=$(snap ls-tree "$tree" -- "$@") || die 'Could not read the snapshot tree.'
        if [ "$previous" = "$current" ]; then dirty=false; else dirty=true; fi
    fi
else
    set -- --exclude node_modules --exclude .data --exclude .env --exclude subspace-web/dist "$@"
    if tar --help 2>&1 | grep -q -- '--no-xattrs'; then set -- --no-xattrs "$@"; fi
    if tar --help 2>&1 | grep -q -- '--no-mac-metadata'; then set -- --no-mac-metadata "$@"; fi
    COPYFILE_DISABLE=1 tar -czf "$out/payload.tgz" "$@" || die 'Could not package the installer.'
fi
printf '{"repo":%s,"commit":%s,"localChanges":%s}\n' "$repo" "$commit" "$dirty" > "$out/source.json"
