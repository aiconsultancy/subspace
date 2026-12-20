#!/bin/sh
# pack-payload.sh OUT PATH...: write the installer payload as OUT/payload.tgz and its source record as
# OUT/source.json, from the current directory. Both host installers run it: install.sh directly, install.ps1 through
# Git's own sh. POSIX sh, Git and tar only.
#
# In a Git checkout the payload is a snapshot of exactly the entries Git selects (tracked, plus untracked files that
# are not ignored), as they are on disk. Each file is hashed as `git add` would hash it, with the checkout's own
# line-ending conversion (core.autocrlf, .gitattributes), into a scratch repository, and the archive is written from
# the tree staged there with no output conversion: the VM gets the committed bytes, and a pristine checkout,
# Windows' CRLF one included, records localChanges false, as `git status` would. Normalising every file to LF
# instead would misreport files committed with CRLF and text Git takes for binary. The checkout's own index and
# objects are never written. Each file is read once by Git, after it was checked: the checkout belongs to the
# operator running the installer, so a change between the check and the read is theirs, not a boundary. Without a
# checkout, as in a release archive, the paths are archived as they are, and the record is all null.
set -eu

out=$1
shift
die() { printf 'subspace-fleet: %s\n' "$*" >&2; exit 1; }
json() { printf '"%s"' "$(printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g')"; }
unset GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR GIT_INDEX_FILE GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES
export LC_ALL=C
nl='
'
cr=$(printf '\r')
snap() { git --git-dir="$out/git" "$@"; }
# Git run in the checkout, with its config and attributes, writing objects only into the scratch repository.
into_snapshot() { GIT_OBJECT_DIRECTORY="$out/git/objects" git "$@"; }
# The paths in file $1 that `find PATH -prune EXPRESSION` prints, for the expression in $2, in batches.
matching() { [ ! -s "$1" ] || tr '\012' '\000' < "$1" | xargs -0 sh -c "find \"\$@\" -prune $2 -print" sh; }
config_is() { [ "$(git config --type=bool "$1" 2>/dev/null || echo true)" = "$2" ]; }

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

# OUT/paths: the entries Git selects that are on disk, one per line. A symbolic link is a leaf: tracked entries
# under a directory that is now a link are deletions, never followed.
select_entries() {
    git ls-files -z --cached --others --exclude-standard -- "$@" > "$out/listed" ||
        die 'Could not list the installer payload.'
    [ "$(tr -cd '\012' < "$out/listed" | wc -c)" -eq 0 ] || die 'An installer payload file name contains a line break.'
    tr '\000' '\012' < "$out/listed" > "$out/all"
    ! grep -q -e "$cr" -e '^"' "$out/all" ||
        die 'An installer payload file name contains a carriage return or starts with a quote; rename it.'
    awk -F / '{ p = ""
               for (i = 1; i < NF; i++) { p = (i > 1 ? p "/" : "") $i; if (!(p in seen)) { seen[p]; print p } } }' \
        "$out/all" | present > "$out/parents"
    matching "$out/parents" '-type l' > "$out/linked" || die 'Could not inspect the installer payload.'
    awk -v linked="$out/linked" 'FILENAME == linked { link[$0]; next }
        { p = ""; n = split($0, part, "/")
          for (i = 1; i < n; i++) { p = (i > 1 ? p "/" : "") part[i]; if (p in link) next }
          print }' "$out/linked" "$out/all" | present > "$out/paths"
}
present() { while IFS= read -r path; do if [ -e "$path" ] || [ -L "$path" ]; then printf '%s\n' "$path"; fi; done; }

# OUT/links, OUT/files and OUT/executable from OUT/paths; a tracked file replaced by a directory is left out (Git lists
# the files in it too), and anything else is refused. On POSIX every file must be world-readable.
classify() {
    for kind in 'l links' 'f files' 'd dirs' 'f -perm -u+x executable'; do
        matching "$out/paths" "-type ${kind% *}" > "$out/${kind##* }" || die 'Could not inspect the installer payload.'
    done
    other=$(cat "$out/links" "$out/files" "$out/dirs" |
        awk 'NR == FNR { known[$0]; next } !($0 in known)' - "$out/paths")
    [ -z "$other" ] || die "Unsupported installer payload entry: ${other%%"$nl"*}"
    [ -s "$out/files" ] || [ -s "$out/links" ] || die 'The installer payload is empty.'
    case $(uname -s) in MINGW*|MSYS*|CYGWIN*) return ;; esac
    matching "$out/files" '-type f ! -perm -004' > "$out/private" || die 'Could not check the installer payload modes.'
    [ ! -s "$out/private" ] || die "Installer payload file is not world-readable: $(head -n 1 "$out/private")"
}

# OUT/modes, one per OUT/files line. Without executable bits on disk (core.fileMode false), a tracked file keeps its
# index mode and a new one is executable only if vm/executables lists it; without symbolic links on disk
# (core.symlinks false), a tracked link checked out as a file keeps mode 120000. OUT/raw marks the lines whose
# bytes are a link target, hashed without conversion.
modes() {
    git ls-files -s -z -- "$@" | tr '\000' '\012' > "$out/staged"
    filemode=1 symlinks=1
    if config_is core.fileMode false; then filemode=0; fi
    if config_is core.symlinks false; then symlinks=0; fi
    awk -F '\t' -v staged="$out/staged" -v listed=subspace-installer/vm/executables -v exe="$out/executable" \
        -v filemode="$filemode" -v symlinks="$symlinks" '
        FILENAME == staged { split($1, entry, " "); mode[$2] = entry[1]; next }
        FILENAME == listed { sub(/\r$/, ""); listed_exe[$0]; next }
        FILENAME == exe { on_disk[$0]; next }
        { m = ($0 in on_disk) ? "100755" : "100644"
          if (!filemode) m = ($0 in mode) ? mode[$0] : ($0 in listed_exe) ? "100755" : "100644"
          if (mode[$0] == "120000" && !symlinks) m = "120000"
          else if (m == "120000") m = "100644"
          print m }' "$out/staged" subspace-installer/vm/executables "$out/executable" "$out/files" > "$out/modes"
}

# The scratch index, from OUT/modes, OUT/files and OUT/links; prints the tree written from it.
stage() {
    : > "$out/hashes"
    paste -d '\t' "$out/modes" "$out/files" | while IFS='	' read -r mode path; do
        if [ "$mode" = 120000 ]; then into_snapshot hash-object -w --no-filters -- "$path"
        else printf '%s\n' "$path" >&3; echo -; fi
    done 3> "$out/converted" > "$out/raw" || die 'Could not read the installer payload.'
    into_snapshot hash-object -w --stdin-paths < "$out/converted" > "$out/hashes" ||
        die 'Could not read the installer payload.'
    # OUT/raw holds a hash for each link checked out as a file and - for each other file, in OUT/files' order: fill
    # the dashes from OUT/hashes, the converted files' hashes in the same order.
    awk -v hashes="$out/hashes" '$0 == "-" { getline $0 < hashes } { print }' "$out/raw" > "$out/blobs"
    {
        # The modes, blobs and paths files hold one entry per line, in the same order: paste joins them into
        # update-index records.
        paste -d ' \t' "$out/modes" "$out/blobs" "$out/files" | tr '\012' '\000'
        while IFS= read -r path; do
            # The link's target, byte for byte: readlink's own status is checked, and the x keeps a trailing newline.
            target=$(readlink -- "$path" && echo x) || die "Could not read the installer payload link: $path"
            target=${target%x}
            hash=$(printf '%s' "${target%"$nl"}" | into_snapshot hash-object -w --no-filters --stdin) ||
                die "Could not read the installer payload link: $path"
            printf '120000 %s\t%s\000' "$hash" "$path"
        done < "$out/links"
    } | GIT_INDEX_FILE="$out/index" snap update-index -z --index-info || die 'Could not stage the installer payload.'
    GIT_INDEX_FILE="$out/index" snap write-tree || die 'Could not snapshot the installer payload.'
}

record_checkout() {
    head=$(git rev-parse --verify -q 'HEAD^{commit}') || return 0
    commit=$(json "$head")
    if url=$(origin); then repo=$(json "$url"); fi
    previous=$(git ls-tree "$head" -- "$@") || die 'Could not read the committed payload tree.'
    current=$(snap ls-tree "$tree" -- "$@") || die 'Could not read the snapshot tree.'
    if [ "$previous" = "$current" ]; then dirty=false; else dirty=true; fi
}

pack_checkout() {
    [ "$(git rev-parse --is-inside-work-tree 2>/dev/null)" = true ] || die 'Could not read the installer Git checkout.'
    # The object format of the checkout, passed explicitly; a Git too old to name it knows only SHA-1.
    format=$(git rev-parse --show-object-format 2>/dev/null) || format=--show-object-format
    if [ "$format" = --show-object-format ]; then
        git init -q --bare --template= "$out/git"
    else
        git init -q --bare --template= --object-format="$format" "$out/git"
    fi || die 'Could not start the snapshot.'
    # The archive holds the staged blobs as they are: no attribute converts, filters or leaves out a file.
    mkdir -p "$out/git/info"
    echo '* -text -crlf -filter -ident -working-tree-encoding -export-ignore -export-subst' > "$out/git/info/attributes"
    select_entries "$@"
    classify
    modes "$@"
    tree=$(stage)
    snap archive --format=tar.gz -o "$out/payload.tgz" "$tree" || die 'Could not package the installer.'
    record_checkout "$@"
}

pack_release() {
    # The exclusions are data, shared with install.ps1's release path.
    excludes=$(sed 's/\r$//; /^#/d; /^$/d' subspace-installer/payload-excludes)
    for pattern in $excludes; do set -- --exclude "$pattern" "$@"; done
    if tar --help 2>&1 | grep -q -- '--no-xattrs'; then set -- --no-xattrs "$@"; fi
    if tar --help 2>&1 | grep -q -- '--no-mac-metadata'; then set -- --no-mac-metadata "$@"; fi
    COPYFILE_DISABLE=1 tar -czf "$out/payload.tgz" "$@" || die 'Could not package the installer.'
}

repo=null commit=null dirty=null
if [ -e .git ] && command -v git >/dev/null; then
    pack_checkout "$@"
else
    if [ -e .git ]; then
        echo 'subspace-fleet: Git is not installed, so the checkout is sent as a release, with an unknown source.' >&2
    fi
    pack_release "$@"
fi
printf '{"repo":%s,"commit":%s,"localChanges":%s}\n' "$repo" "$commit" "$dirty" > "$out/source.json"
