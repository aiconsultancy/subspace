# The Windows host's payload packager. See host-payload/README.md for the list grammar.
function Read-PayloadList([string]$Root, [string]$Name) {
    $file = Join-Path $Root "subspace-installer/host-payload/$Name"
    $bytes = [IO.File]::ReadAllBytes($file)
    try { $text = [Text.UTF8Encoding]::new($false, $true).GetString($bytes) }
    catch { throw "Invalid UTF-8 in payload list: $Name" }
    if ($text.StartsWith([string][char]0xfeff, [StringComparison]::Ordinal)) { throw "Byte-order mark in payload list: $Name" }
    foreach ($line in $text.Split("`n")) {
        $entry = $line -creplace '\r\z', ''
        if ($entry -match '\p{Cc}') { throw "Control character in payload list: $Name" }
        if ($entry -and -not $entry.StartsWith('#')) { $entry }
    }
}

function Get-PlainPayloadPath([string]$Root, [string]$Entry) {
    $parent = $Root
    $parts = $Entry.Split('/')
    for ($i = 0; $i -lt $parts.Count; $i++) {
        $part = $parts[$i]
        if ($part -in @('', '.', '..') -or $part.Contains('\') -or $part.Contains(':') -or $part.StartsWith('-')) {
            throw "Invalid payload path: $Entry"
        }
        $parent = Join-Path $parent $part
        $item = Get-Item -LiteralPath $parent -Force -ErrorAction Stop
        if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
            throw "Installer payload path contains a symbolic link or reparse point: $parent"
        }
        if ($i -lt $parts.Count - 1 -and -not $item.PSIsContainer) {
            throw "Installer payload root must use real directories: $parent"
        }
    }
    return $item
}

function New-ReleasePayload([string]$Root, [string]$Scratch) {
    $excludes = @(Read-PayloadList $Root 'excludes' | ForEach-Object { '--exclude'; $_ })
    $roots = @(Read-PayloadList $Root 'roots')
    if (-not $roots.Count) { throw 'The payload roots list names no directory.' }
    foreach ($entry in $roots) {
        if (-not (Get-PlainPayloadPath $Root $entry).PSIsContainer) {
            throw "Installer payload root must use real directories: $entry"
        }
    }
    $receiver = Get-PlainPayloadPath $Root 'subspace-installer/vm/receive-payload.sh'
    if ($receiver -isnot [IO.FileInfo]) { throw 'The installer payload receiver is not a regular file.' }
    [IO.File]::Copy($receiver.FullName, (Join-Path $Scratch 'receiver.sh'))
    # Windows release tar does not preserve execute bits. Add these entries again with their mtree modes: what the VM
    # runs by path, the receiver's own list, and the other executables.
    $manifest = Join-Path $Scratch 'executables.mtree'
    $executables = @(Read-PayloadList $Root 'run-by-path') + @(Read-PayloadList $Root 'executables')
    $seen = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
    $lines = @('#mtree') + @($executables | ForEach-Object {
        if (-not $seen.Add($_)) { throw "Duplicate executable payload path: $_" }
        if ($_ -cnotmatch '\A[A-Za-z0-9._/-]+\z') { throw "Invalid executable payload path: $_" }
        if ((Get-PlainPayloadPath $Root $_) -isnot [IO.FileInfo]) { throw "Installer payload executable is not a regular file: $_" }
        "$_ type=file mode=0755 uid=0 gid=0 contents=$_"
    })
    [IO.File]::WriteAllText($manifest, ($lines -join "`n") + "`n")
    Push-Location $Root
    try {
        & tar.exe -czf (Join-Path $Scratch 'payload.tgz') @excludes @roots "@$manifest"
        if ($LASTEXITCODE -ne 0) { throw 'Could not package the installer.' }
    } finally { Pop-Location }
    [IO.File]::WriteAllText((Join-Path $Scratch 'source.json'), "{`"repo`":null,`"commit`":null,`"localChanges`":null}`n")
}

function New-Payload([string]$Root, [string]$Scratch) {
    # Only a confirmed absent .git is a release; a dangling .git link is a broken checkout.
    $checkout = Get-ChildItem -LiteralPath $Root -Force -ErrorAction Stop | Where-Object Name -eq '.git'
    if (-not $checkout) {
        New-ReleasePayload $Root $Scratch
        return
    }
    if (-not (Get-Command git -ErrorAction SilentlyContinue)) {
        throw 'This is a Git checkout, and Git is not installed: install Git for Windows, or use a release.'
    }
    $packer = (Join-Path $Root 'subspace-installer/pack-payload.sh') -replace '\\', '/'
    # A Git shell alias starts Git for Windows' bundled POSIX sh without needing it on the user's PATH.
    & git -C $Root -c 'alias.subspace-pack=!sh' subspace-pack $packer ($Scratch -replace '\\', '/') ($Root -replace '\\', '/')
    if ($LASTEXITCODE -ne 0) { throw 'Could not package the installer.' }
}
