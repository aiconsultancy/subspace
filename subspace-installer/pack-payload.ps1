# The Windows host's payload packager. See host-payload/README.md for the list grammar.
function Read-PayloadList([string]$Root, [string]$Name) {
    $file = Join-Path $Root "subspace-installer/host-payload/$Name"
    $text = [Text.UTF8Encoding]::new($false, $true).GetString([IO.File]::ReadAllBytes($file))
    if ($text.StartsWith([string][char]0xfeff, [StringComparison]::Ordinal)) { throw "Byte-order mark in payload list: $Name" }
    foreach ($line in $text.Split("`n")) {
        $entry = $line -creplace '\r\z', ''
        if ($entry -match '\p{Cc}') { throw "Control character in payload list: $Name" }
        if ($entry -and -not $entry.StartsWith('#')) { $entry }
    }
}

function Get-PlainPayloadPath([string]$Root, [string]$Entry, [switch]$Optional) {
    $parent = $Root
    $parts = $Entry.Split('/')
    for ($i = 0; $i -lt $parts.Count; $i++) {
        $part = $parts[$i]
        if ($part -in @('', '.', '..') -or $part.Contains('\') -or $part.Contains(':') -or $part.StartsWith('-')) {
            throw "Invalid payload path: $Entry"
        }
        $parent = Join-Path $parent $part
        try { $item = Get-Item -LiteralPath $parent -Force -ErrorAction Stop }
        catch [Management.Automation.ItemNotFoundException] {
            if ($Optional) { return }
            throw
        }
        if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
            throw "Installer payload path contains a symbolic link or reparse point: $parent"
        }
        if ($i -lt $parts.Count - 1 -and -not $item.PSIsContainer) {
            throw "Installer payload root must use real directories: $parent"
        }
    }
    return $item
}

function Assert-PayloadRoot([string]$Root, [string]$Entry) {
    if (-not (Get-PlainPayloadPath $Root $Entry).PSIsContainer) {
        throw "Installer payload root must use real directories: $Entry"
    }
}

function Get-PayloadExecutable([string]$Root, [string]$Entry) {
    if ($Entry -cnotmatch '\A([A-Za-z0-9._/-]+)( optional)?\z') { throw "Invalid executable payload path: $Entry" }
    $path = $Matches[1]
    $item = Get-PlainPayloadPath $Root $path -Optional:($Matches.ContainsKey(2))
    if ($null -eq $item) { return }
    if ($item -isnot [IO.FileInfo]) { throw "Installer payload executable is not a regular file: $path" }
    return $path
}

function New-ReleasePayload([string]$Root, [string]$Scratch) {
    $excludes = @(Read-PayloadList $Root 'excludes' | ForEach-Object { '--exclude'; $_ })
    $roots = @(Read-PayloadList $Root 'roots')
    if (-not $roots.Count) { throw 'The payload roots list names no directory.' }
    foreach ($entry in $roots) { Assert-PayloadRoot $Root $entry }
    $receiver = Get-PlainPayloadPath $Root 'subspace-installer/vm/receive-payload.sh'
    if ($receiver -isnot [IO.FileInfo]) { throw 'The installer payload receiver is not a regular file.' }
    [IO.File]::Copy($receiver.FullName, (Join-Path $Scratch 'receiver.sh'))
    # Windows release tar does not preserve execute bits. Add these entries again with their mtree modes.
    $manifest = Join-Path $Scratch 'executables.mtree'
    $lines = @('#mtree') + @(Read-PayloadList $Root 'executables' | ForEach-Object { Get-PayloadExecutable $Root $_ } |
        ForEach-Object { "$_ type=file mode=0755 uid=0 gid=0 contents=$_" })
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
    & git -C $Root -c 'alias.subspace-pack=!sh' subspace-pack $packer ($Scratch -replace '\\', '/') ($Root -replace '\\', '/')
    if ($LASTEXITCODE -ne 0) { throw 'Could not package the installer.' }
}
