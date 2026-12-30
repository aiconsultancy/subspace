<#
Subspace installer for Windows. On macOS and Linux, use install.sh.

A fleet is one private Linux VM: Stargate, the rear admiral and the captains
(one Linux user and tmux session each), CLIProxyAPI, Ergo IRC and the
Subspace API. This script creates the VM with Multipass on Hyper-V (Windows
Pro, Enterprise or Education) or connects to yours over SSH, copies the
installer onto it, runs subspace-setup there, locks the VM down, and
connects the desktop app to it through an SSH tunnel.

Read INSTALL.md first. Run it without changing your execution policy:

  powershell -ExecutionPolicy Bypass -File .\install.ps1 [COMMAND] [OPTIONS] [FLEET OPTIONS]

Commands, options and fleet options are the same as install.sh:
  install (default) | irc-server | tunnel | providers [login P] | skills | desktop | ssh | status | audit | stop | start | destroy
  --local | --remote USER@HOST   --target NAME   --identity FILE   --ssh-port N
  --host-key SHA256:...   --ssh-proxy CMD   --cpus N --memory GIB --disk GIB   --install-deps
  --irc-server NAME   --api-target NAME   --yes   --background   -h | --help
--agentsview / --no-agentsview selects whether to install AgentsView on the fleet VM (default on).
--agentsview-database-url-file FILE supplies the private PostgreSQL writer URL.
--agentsview-reader-url-file FILE supplies the private SELECT-only URL on the same AgentsView database.
--agentsview-url URL (desktop) saves the fleet's AgentsView address.
--agentsview-key-file FILE (desktop) reads its API key from a private file.
--agentsview-clear-key (desktop) removes the saved key.
--api-target NAME installs a further fleet without its own Subspace API and
registers it with the API of the fleet installed as --target NAME; later runs
reuse it. --host-key always checks the VM's key, and repins a rebuilt VM.
--database-url-file FILE runs the VM's Subspace API against an existing
PostgreSQL: FILE holds its postgresql://...?sslmode=verify-full URL and is
copied to the VM as root's (add --migrate to migrate it); --database-ca-file
FILE gives that server's CA certificate (PEM) when the VM does not trust it.
--irc-operator-password-file FILE, with --irc-operator NAME, gives a remote
IRC server's operator password, so setup registers the officers' certificate
accounts itself; it is removed from the VM after the run.
--irc-operator-account-password-file FILE, with --irc-operator-account NAME,
does the same for the IRC account the operator's connection signs in to first,
for a server that admits only signed-in connections (require-sasl).
--api-enrolment-token-file FILE, with --api-url URL (a Subspace API on another
host), gives the fleet's enrolment token; it too is removed from the VM after
the run.
Every other option goes to subspace-setup on the VM, for example
  --name "Example Fleet" --rear-admiral Atlas --captains 'Ouzel,Vireo' --admin admiral --demo
Quote comma-separated lists, such as --toolchains 'node@24,pnpm@9.12.3'.
#>
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 3

$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
. (Join-Path $Root 'subspace-installer/pack-payload.ps1')
$SubspaceHome = if ($env:SUBSPACE_HOME) { $env:SUBSPACE_HOME } else { Join-Path $HOME '.subspace' }

$FleetConsole = 'fleet-console'; $AgentsViewUrl = ''; $AgentsViewKeyFile = ''; $AgentsViewClearKey = $false
$Command = 'install'; $Mode = ''; $Target = ''; $Remote = ''; $Identity = ''; $SshPort = 22; $HostKey = ''; $SshProxy = ''
$Cpus = 4; $Memory = 8; $Disk = 60; $InstallDeps = $false; $IrcTarget = ''; $ApiTarget = ''; $AssumeYes = $false
$Background = $false; $SkillsFailed = $false; $DatabaseUrlFile = ''; $AgentsViewDatabaseUrlFile = $null; $AgentsViewReaderUrlFile = ''; $DatabaseCaFile = ''; $IrcOperatorPasswordFile = ''; $IrcOperatorAccountPasswordFile = ''; $ApiEnrolmentTokenFile = ''; $Passthrough = New-Object System.Collections.Generic.List[string]

function Die([string]$Message) { Write-Host "install: $Message" -ForegroundColor Red; exit 1 }
function Say([string]$Message) { Write-Host "==> $Message" }
function Note([string]$Message) { Write-Host "    $Message" }
# Input and output both a console, as install.sh's interactive requires -t 0 and -t 1: with output in a file or a
# pipe, setup gets no terminal and runs non-interactively, so it never prints the owner's invite into it.
function Test-Interactive {
    -not $AssumeYes -and [Environment]::UserInteractive -and -not [Console]::IsInputRedirected -and
        -not [Console]::IsOutputRedirected
}
function Confirm-Step([string]$Question) {
    if (-not (Test-Interactive)) { return $false }
    $answer = Read-Host "$Question [y/N]"
    return $answer -match '^(y|yes)$'
}

# Arguments ------------------------------------------------------------------

# PowerShell passes an unquoted comma-separated value (--toolchains node@24,pnpm@9.12.3) to a script as an array,
# which [string] would join with spaces; setup on the VM wants the commas back.
$list = @(foreach ($value in $args) { if ($value -is [array]) { ($value | ForEach-Object { [string]$_ }) -join ',' } else { $value } })
$i = 0
if ($list.Count -gt 0 -and $list[0] -in @('install', 'irc-server', 'tunnel', 'providers', 'skills', 'desktop', 'ssh', 'status', 'audit', 'stop', 'start', 'destroy')) {
    $Command = $list[0]; $i = 1
}
function Next-Value { $script:i++; if ($script:i -ge $list.Count) { Die "$($list[$script:i - 1]) needs a value." }; return [string]$list[$script:i] }
for (; $i -lt $list.Count; $i++) {
    $arg = [string]$list[$i]
    if ($Command -eq 'ssh') {
        # The remote command is not the installer's: from '--' or its first word, everything goes to ssh unchanged.
        if ($arg -eq '--' -or -not $arg.StartsWith('-')) { $Passthrough.AddRange([string[]]@($list)[$i..($list.Count - 1)]); break }
        if ($arg -cmatch '^-[BbcDEeFIiJLlmOoPpQRSWw]$') { $Passthrough.Add($arg); $Passthrough.Add([string](Next-Value)); continue }
    }
    switch -CaseSensitive ($arg) {
        '--local' { $Mode = 'local' }
        '--remote' { $Mode = 'remote'; $Remote = Next-Value }
        '--target' { $Target = Next-Value }
        '--identity' { $Identity = Next-Value }
        '--ssh-port' { $SshPort = [int](Next-Value) }
        '--host-key' { $HostKey = Next-Value }
        '--ssh-proxy' { $SshProxy = Next-Value }
        '--cpus' { $Cpus = [int](Next-Value) }
        '--memory' { $Memory = [int](Next-Value) }
        '--disk' { $Disk = [int](Next-Value) }
        '--install-deps' { $InstallDeps = $true }
        '--irc-server' { $IrcTarget = Next-Value }
        '--api-target' { $ApiTarget = Next-Value }
        '--database-url-file' { $DatabaseUrlFile = Next-Value }
        '--database-ca-file' { $DatabaseCaFile = Next-Value }
        '--irc-operator-password-file' { $IrcOperatorPasswordFile = Next-Value }
        '--irc-operator-account-password-file' { $IrcOperatorAccountPasswordFile = Next-Value }
        '--api-enrolment-token-file' { $ApiEnrolmentTokenFile = Next-Value }
        '--fleet-console' { $FleetConsole = Next-Value }
        '--agentsview-database-url-file' { $AgentsViewDatabaseUrlFile = Next-Value }
        '--agentsview-reader-url-file' { $AgentsViewReaderUrlFile = Next-Value }
        '--agentsview-url' { $AgentsViewUrl = Next-Value }
        '--agentsview-key-file' { $AgentsViewKeyFile = Next-Value }
        '--agentsview-clear-key' { $AgentsViewClearKey = $true }
        { $_ -in @('--yes', '-y') } { $AssumeYes = $true }
        '--background' { $Background = $true }
        { $_ -in @('-h', '--help') } {
            $help = @(Get-Content $MyInvocation.MyCommand.Path)
            $help[1..([Array]::IndexOf($help, '#>') - 1)]
            exit 0
        }
        default { $Passthrough.Add($arg) }
    }
}
if ($AgentsViewUrl -or $AgentsViewKeyFile -or $AgentsViewClearKey) {
    if ($Command -ne 'desktop') { Die 'AgentsView options go with the desktop command.' }
    if (-not $AgentsViewUrl) { Die 'AgentsView key options go with --agentsview-url.' }
    if ($AgentsViewKeyFile -and $AgentsViewClearKey) { Die 'Choose either --agentsview-key-file or --agentsview-clear-key.' }
}
$RequestedTarget = $Target
if (-not $Target) { $Target = if ($Command -eq 'irc-server') { 'subspace-irc' } else { 'subspace-fleet' } }
foreach ($name in @($Target, $IrcTarget, $ApiTarget)) {
    if ($name -and $name -cnotmatch '^[a-z0-9][a-z0-9-]*$') { Die 'Target names must be lower-case letters, digits and hyphens.' }
}
if ($HostKey -and $HostKey -cnotmatch '^SHA256:[A-Za-z0-9+/]{43}$') { Die '--host-key needs a fingerprint such as SHA256:AbC... (43 characters after SHA256:).' }
foreach ($value in $Passthrough) { if ($value.Contains('"')) { Die 'Values cannot contain double quotes.' } }
$State = Join-Path (Join-Path $SubspaceHome 'targets') $Target
$StandaloneAgentsView = $AgentsViewUrl -and -not $RequestedTarget

if ($Command -ne 'skills' -and -not $StandaloneAgentsView -and -not (Get-Command ssh.exe -ErrorAction SilentlyContinue)) {
    Die 'The OpenSSH client is missing. Add it in Settings > System > Optional features > OpenSSH Client, then rerun.'
}

# Helpers --------------------------------------------------------------------

function Protect-File([string]$Path) {
    # Owner-only access, as OpenSSH and the desktop expect for keys and passwords: a protected
    # ACL with one entry for the current account's SID ($env:USERNAME is wrong for SYSTEM), which
    # also drops entries that tools such as ssh-keygen add explicitly.
    # A folder's entry is inherited by what is made in it.
    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
    $folder = Test-Path -LiteralPath $Path -PathType Container
    $acl = if ($folder) { New-Object Security.AccessControl.DirectorySecurity } else { New-Object Security.AccessControl.FileSecurity }
    $inherit = if ($folder) { 'ContainerInherit, ObjectInherit' } else { 'None' }
    $acl.SetOwner($sid)
    $acl.SetAccessRuleProtection($true, $false)
    $acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule($sid, 'FullControl', $inherit, 'None', 'Allow')))
    try { Set-Acl -LiteralPath $Path -AclObject $acl } catch { Die "Could not restrict access to ${Path}: $_" }
}

function Write-Private([string]$Path, [string]$Text) {
    # Replace Path whole with Text, owner-only: a temporary file beside it is restricted before anything is written to
    # it, then renamed over Path, and removed again if anything fails.
    $folder = Split-Path -Parent $Path
    New-Item -ItemType Directory -Force -Path $folder | Out-Null
    if (Test-Path -LiteralPath $Path -PathType Container) { Die "Could not save ${Path}: it is a directory." }
    $tmp = Join-Path $folder ".$(Split-Path -Leaf $Path).$([Guid]::NewGuid().ToString('N')).new"
    try {
        [IO.File]::WriteAllText($tmp, '')
        Protect-File $tmp
        [IO.File]::WriteAllText($tmp, $Text, (New-Object Text.UTF8Encoding $false))
        if (Test-Path -LiteralPath $Path) {
            Protect-File $Path
            [IO.File]::Replace($tmp, $Path, [NullString]::Value)
        } else {
            [IO.File]::Move($tmp, $Path)
        }
    } finally {
        if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Force }
    }
}

function Read-Env([string]$Path) {
    $values = @{}
    if (Test-Path $Path) {
        foreach ($line in Get-Content $Path) {
            $key, $value = $line -split '=', 2
            if ($key -match '^[A-Z_]+$') { $values[$key] = $value }
        }
    }
    return $values
}

function Invoke-Quiet([scriptblock]$Command) {
    # Run a native command, returning its standard output and ignoring its stderr. In Windows
    # PowerShell 5.1, redirected native stderr is a terminating error under 'Stop'.
    $previous = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try { return @(& $Command 2>$null) } finally { $ErrorActionPreference = $previous }
}

function Get-HostKeys([string]$HostName, [int]$Port, [string]$Proxy = '',
    [string]$Algorithms = 'ssh-ed25519,ecdsa-sha2-nistp256,rsa-sha2-512') {
    # Read a server's SSH host key with ssh.exe itself: Windows' ssh-keyscan.exe offers a key
    # exchange it cannot complete against current OpenSSH. Authentication 'none' means no key
    # of ours is offered before the host key has been checked. ssh records one key: the first
    # of $Algorithms that the server has.
    $tmp = Join-Path $State 'hostkeys.tmp'
    Remove-Item -Force $tmp -ErrorAction SilentlyContinue
    $sshArgs = @('-o', "UserKnownHostsFile=$(Format-SshPath $tmp)", '-o', 'StrictHostKeyChecking=accept-new',
        '-o', 'BatchMode=yes', '-o', 'PreferredAuthentications=none', '-o', 'PubkeyAuthentication=no',
        '-o', 'ConnectTimeout=20', '-o', "HostKeyAlgorithms=$Algorithms", '-p', "$Port")
    if ($Proxy) { $sshArgs += @('-o', "ProxyCommand=$Proxy") }
    Invoke-Quiet { & ssh.exe @sshArgs "hostkey-check@$HostName" exit } | Out-Null
    $lines = @(if (Test-Path $tmp) { Get-Content $tmp | Where-Object { $_ -and -not $_.StartsWith('#') } })
    Remove-Item -Force $tmp -ErrorAction SilentlyContinue
    return $lines
}

function Get-KeyFingerprint([string]$Line) {
    # The SHA256 fingerprint of a known_hosts line, as ssh-keygen -l prints it; '' for anything else.
    $fields = @($Line.Trim() -split '\s+')
    if ($fields.Count -lt 3 -or $fields[0].StartsWith('#') -or $fields[0].StartsWith('@')) { return '' }
    try { $blob = [Convert]::FromBase64String($fields[2]) } catch { return '' }
    $sha = [Security.Cryptography.SHA256]::Create()
    try { $hash = $sha.ComputeHash($blob) } finally { $sha.Dispose() }
    return 'SHA256:' + [Convert]::ToBase64String($hash).TrimEnd('=')
}

function Select-MatchingKey([string[]]$Lines, [string]$Fingerprint) {
    # The known_hosts lines whose key has this fingerprint (compared case-sensitively, like base64).
    return @($Lines | Where-Object { $_ -and (Get-KeyFingerprint $_) -ceq $Fingerprint })
}

function Quote-Posix([string]$Value) { return "'" + $Value.Replace("'", "'\''") + "'" }

function Format-SshPath([string]$Path) { return '"' + ($Path -replace '\\', '/') + '"' }

function Get-TargetEnv {
    $file = Join-Path $State 'target.env'
    if (-not (Test-Path $file)) { Die "No target '$Target'. Run .\install.ps1 --local or --remote USER@HOST first." }
    return Read-Env $file
}

function Update-SshConfig([string]$Path = (Join-Path $State 'ssh_config')) {
    # Multipass VMs can change address on reboot. Read-only calls render into their own private file.
    $t = Get-TargetEnv
    if ($t.KIND -eq 'multipass') {
        $info = (& multipass info $t.VM --format json | ConvertFrom-Json)
        $ips = @($info.info.($t.VM).ipv4)
        $ip = if ($ips.Count) { $ips[0] } else { '' }
        if (-not $ip) { Die "Multipass VM $($t.VM) has no address. Is it running? (.\install.ps1 start)" }
        $lines = @(
            'Host subspace-target', "  HostName $ip", '  User ubuntu', "  HostKeyAlias subspace-$($t.VM)",
            "  IdentityFile $(Format-SshPath (Join-Path $State 'id_ed25519'))", '  IdentitiesOnly yes'
        )
    } else {
        $user, $hostName = $t.HOST -split '@', 2
        $lines = @('Host subspace-target', "  HostName $hostName", "  User $user", "  Port $($t.PORT)")
        if ($t.IDENTITY) { $lines += @("  IdentityFile $(Format-SshPath $t.IDENTITY)", '  IdentitiesOnly yes') }
        if ($t.PROXY) { $lines += "  ProxyCommand $($t.PROXY)" }
    }
    $lines += @(
        "  UserKnownHostsFile $(Format-SshPath (Join-Path $State 'known_hosts'))", '  GlobalKnownHostsFile none',
        '  StrictHostKeyChecking yes',
        '  ForwardAgent no', '  ForwardX11 no', '  ServerAliveInterval 30', '  ServerAliveCountMax 3'
    )
    Write-Private $Path (($lines -join "`n") + "`n")
}

function Invoke-Vm([string[]]$Rest, [switch]$Tty, [string]$Forward = '', [string]$Config = (Join-Path $State 'ssh_config')) {
    # Run a command on the VM attached to this console (so prompts work) and return its exit code.
    $sshArgs = @('-F', $Config)
    if ($Forward) { $sshArgs += @('-o', 'ExitOnForwardFailure=yes', '-L', "${Forward}:127.0.0.1:$Forward") }
    if ($Tty -and (Test-Interactive)) { $sshArgs += '-t' } else { $sshArgs += @('-o', 'BatchMode=yes') }
    $sshArgs += 'subspace-target'
    $sshArgs += $Rest
    $process = Start-Process -FilePath 'ssh.exe' -ArgumentList (Format-Arguments $sshArgs) -NoNewWindow -Wait -PassThru
    return $process.ExitCode
}

function Format-Arguments([string[]]$Values) {
    # Windows argv quoting for Start-Process: double backslashes before quotes and before the closing quote.
    return $Values | ForEach-Object {
        if ($_ -eq '' -or $_ -match '[\s"]') { '"' + ($_ -replace '(\\*)"', '$1$1\"' -replace '(\\+)$', '$1$1') + '"' }
        else { $_ }
    }
}

function Stop-FreshSsh($Process) {
    if (-not $Process.HasExited) { try { $Process.Kill() } catch { Write-Verbose $_.Exception.Message } }
    $exited = $Process.WaitForExit(2000)
    $treeStopped = $true
    if (Get-Command taskkill.exe -ErrorAction SilentlyContinue) {
        # Windows records the old parent PID even after the SSH leader exits.
        $roots = @($Process.Id)
        if ($exited) {
            # An orphan from a previous use of this PID can still name it as its parent.
            $started = $Process.StartTime
            $roots = @(Get-CimInstance Win32_Process -Filter "ParentProcessId = $($Process.Id)" -OperationTimeoutSec 2 |
                        Where-Object { $_.CreationDate -ge $started } |
                        Select-Object -ExpandProperty ProcessId)
        }
        if ($roots) {
            $killArgs = @('/T', '/F') + @($roots | ForEach-Object { '/PID', "$_" })
            $killer = Start-Process taskkill.exe -ArgumentList $killArgs -NoNewWindow -PassThru
            try {
                if ($killer.WaitForExit(2000)) { $treeStopped = $killer.ExitCode -eq 0 }
                else { $treeStopped = $false; $killer.Kill() }
            } finally { $killer.Dispose() }
        }
    }
    return $Process.HasExited -and $treeStopped
}

function Read-Vm([string[]]$Rest, [switch]$Fresh) {
    # Run a command on the VM and capture its standard output and exit code; stderr stays on the console.
    $sshArgs = @('-F', (Join-Path $State 'ssh_config'), '-o', 'BatchMode=yes')
    if (-not $Fresh) {
        $output = & ssh.exe @sshArgs subspace-target @Rest
        return [pscustomobject]@{ Code = $LASTEXITCODE; Text = (@($output) -join "`n") }
    }
    $sshArgs += @('-o', 'ControlMaster=no', '-o', 'ControlPath=none', '-o', 'ConnectTimeout=10',
               '-o', 'ServerAliveInterval=5', '-o', 'ServerAliveCountMax=2', 'subspace-target') + $Rest
    $output = [IO.Path]::GetTempFileName()
    $cleanOutput = $true
    $process = $null
    try {
        $process = Start-Process ssh.exe -ArgumentList (Format-Arguments $sshArgs) -NoNewWindow -PassThru -RedirectStandardOutput $output
        $null = $process.Handle  # Retain the native handle before a fast exit (Windows PowerShell 5.1).
        $cleanOutput = $false
        # Two 35 s calls fit the VM's 80 s budget (remote receipt 5 s and confirmation 15 s).
        # Leave up to six seconds of each call for terminating the process tree and reaping the leader.
        if (-not $process.WaitForExit(29000)) {
            $cleanOutput = Stop-FreshSsh $process
            return [pscustomobject]@{ Code = 124; Text = '' }
        }
        $process.WaitForExit()
        $cleanOutput = $true
        return [pscustomobject]@{ Code = $process.ExitCode; Text = [IO.File]::ReadAllText($output).TrimEnd([char[]]"`r`n") }
    } catch {
        Write-Verbose $_.Exception.Message
        return [pscustomobject]@{ Code = 255; Text = '' }
    } finally {
        if ($process) { $process.Dispose() }
        if ($cleanOutput) { Remove-Item -LiteralPath $output -Force -ErrorAction SilentlyContinue }
    }
}

function Get-VmOutput([string[]]$Rest) {
    $result = Read-Vm $Rest
    if ($result.Code -ne 0) { Die "Remote command failed: $($Rest -join ' ')" }
    return $result.Text
}

function Send-VmInput([string]$InputFile, [string[]]$Rest) {
    # Run a command on the VM with a local file as its standard input and return its exit code.
    # Start-Process hands ssh.exe the file itself, so binary data arrives intact, and nothing is
    # staged in the VM's /tmp, where other users could read or replace it.
    $sshArgs = @('-F', (Join-Path $State 'ssh_config'), '-o', 'BatchMode=yes', 'subspace-target') + $Rest
    $process = Start-Process -FilePath 'ssh.exe' -ArgumentList (Format-Arguments $sshArgs) `
        -RedirectStandardInput $InputFile -NoNewWindow -Wait -PassThru
    return $process.ExitCode
}

function Invoke-OnTarget([string]$Name, [scriptblock]$Body) {
    # Run $Body against another saved target, such as the shared IRC server, then switch back.
    $saved = $script:State
    $script:State = Join-Path (Join-Path $SubspaceHome 'targets') $Name
    try {
        Update-SshConfig
        & $Body
    } finally { $script:State = $saved }
}

function Save-Private([string]$Path, [string[]]$Rest) {
    Write-Private $Path ((Get-VmOutput $Rest) + "`n")
}

# Local VM (Multipass) -------------------------------------------------------

function Install-Multipass {
    if (Get-Command multipass -ErrorAction SilentlyContinue) { return }
    $default = Join-Path $env:ProgramFiles 'Multipass\bin'
    if (Test-Path (Join-Path $default 'multipass.exe')) { $env:PATH = "$default;$env:PATH"; return }
    Say 'Multipass is not installed. It runs Ubuntu VMs on Hyper-V, which needs Windows Pro, Enterprise or Education.'
    Note 'On Windows Home, use an existing VM with --remote instead.'
    Note 'Project: https://canonical.com/multipass (GPL-3.0, by Canonical).'
    if (-not (Get-Command winget -ErrorAction SilentlyContinue)) {
        Die 'Install Multipass from https://canonical.com/multipass/install, then rerun.'
    }
    if (-not ($InstallDeps -or (Confirm-Step 'Install Multipass with winget (accepts its licence)?'))) {
        Die 'Multipass is required for a local VM. Install it, or rerun with --install-deps.'
    }
    & winget install --id Canonical.Multipass --exact --accept-package-agreements --accept-source-agreements
    $env:PATH = "$default;$env:PATH"
    if (-not (Get-Command multipass -ErrorAction SilentlyContinue)) {
        Die 'Multipass installed. Restart PowerShell (and Windows if it asks you to enable Hyper-V), then rerun.'
    }
}

function Get-MultipassHostKey([string]$Name) {
    # 'multipass exec' waits for stdin to close; without a console it would hang, so give it an
    # empty file and a time limit.
    $empty = Join-Path $State 'empty.in'
    $out = Join-Path $State 'hostkey.out'
    [IO.File]::WriteAllText($empty, '')
    $process = Start-Process -FilePath 'multipass' -NoNewWindow -PassThru -RedirectStandardInput $empty `
        -RedirectStandardOutput $out -ArgumentList @('exec', $Name, '--', 'ssh-keygen', '-lf', '/etc/ssh/ssh_host_ed25519_key.pub')
    if (-not $process.WaitForExit(60000)) { $process.Kill(); Die 'Multipass did not answer within a minute.' }
    $line = (Get-Content $out -ErrorAction SilentlyContinue | Select-Object -First 1)
    Remove-Item -Force $empty, $out -ErrorAction SilentlyContinue
    return $line
}

function New-MultipassVm {
    Install-Multipass
    New-Item -ItemType Directory -Force -Path $State | Out-Null
    $key = Join-Path $State 'id_ed25519'
    if (-not (Test-Path $key)) {
        # Start-Process keeps the empty passphrase argument intact on every PowerShell version.
        $keygen = Start-Process -FilePath 'ssh-keygen.exe' -NoNewWindow -Wait -PassThru `
            -ArgumentList "-q -t ed25519 -N `"`" -C subspace-$Target -f `"$key`""
        if ($keygen.ExitCode -ne 0) { Die 'Could not create an SSH key.' }
        Protect-File $key
    }
    $exists = $true
    $probe = (Invoke-Quiet { & multipass list --format csv }) -join "`n"
    if ($LASTEXITCODE -ne 0) {
        $why = (Invoke-Quiet { & multipass version 2>&1 }) -join ' '
        if ($why -match 'not authenticated') {
            Die ('Multipass does not trust this Windows account yet. Use the account that installed Multipass, or ' +
                'have it run "multipass set local.passphrase", then run "multipass authenticate" here.')
        }
        Die "Multipass is not responding: $why"
    }
    # Multipass VMs on VirtualBox sit behind NAT, so their address cannot be reached from Windows.
    $driver = (@(Invoke-Quiet { & multipass get local.driver }) -join '').Trim()
    if ($driver -eq 'virtualbox') {
        Die ('Multipass is using VirtualBox, whose VMs this installer cannot reach over SSH. Use Hyper-V ' +
            '(Windows Pro, Enterprise or Education) or an existing VM with --remote.')
    }
    if ($probe -notmatch "(?m)^$([regex]::Escape($Target)),") { $exists = $false }
    if (-not $exists) {
        $public = (Get-Content "$key.pub" -Raw).Trim()
        $cloudInit = Join-Path $State 'cloud-init.yaml'
        Write-Private $cloudInit ("#cloud-config`nssh_pwauth: false`nssh_authorized_keys:`n  - $public`n")
        Say "Creating local VM '$Target' (Ubuntu 24.04, $Cpus CPUs, $Memory GiB memory, $Disk GiB disk)."
        Note 'No Windows folders are shared with it.'
        & multipass launch 24.04 --name $Target --cpus $Cpus --memory "${Memory}G" --disk "${Disk}G" --cloud-init $cloudInit
        if ($LASTEXITCODE -ne 0) { Die 'multipass launch failed.' }
    } else {
        & multipass start $Target
    }
    Write-Private (Join-Path $State 'target.env') "KIND=multipass`nVM=$Target`n"
    Update-SshConfig
    Confirm-MultipassHostKey
}

function Confirm-MultipassHostKey {
    # Pin the local VM's host key once, or again when --host-key names a key the saved file lacks.
    $vmName = (Get-TargetEnv).VM
    $known = Join-Path $State 'known_hosts'
    if (Test-Path $known) {
        if (-not $HostKey) { return }
        $matching = @(Select-MatchingKey @(Get-Content $known) $HostKey)
        if ($matching.Count) { Write-Private $known (($matching -join "`n") + "`n"); return }
        Say "The saved host key for '$vmName' is not $HostKey; reading it again."
    }
    # Read the VM's host key through Multipass itself, a channel that does not depend on the network.
    $expected = (Get-MultipassHostKey $vmName) -split ' ' | Select-Object -Index 1
    if (-not $expected) { Die 'Could not read the VM host key through Multipass.' }
    if ($HostKey -and $expected -cne $HostKey) { Die "The VM's host key is $expected, not $HostKey. Do not continue until you know why." }
    $ip = ((Get-Content (Join-Path $State 'ssh_config')) -match 'HostName' -split ' ')[-1]
    $lines = @(Select-MatchingKey @(Get-HostKeys $ip 22 '' 'ssh-ed25519') $expected)
    if (-not $lines.Count) { Die 'The VM host key seen over SSH does not match the one Multipass reports.' }
    Write-Private $known (($lines[0] -replace '^\S+', "subspace-$vmName") + "`n")
}

# Remote VM (SSH) ------------------------------------------------------------

function Connect-Remote {
    if ($Remote -notmatch '^[A-Za-z0-9._-]+@[A-Za-z0-9._:%-]+$') { Die '--remote needs USER@HOST.' }
    if ($Identity -and -not (Test-Path $Identity)) { Die "No SSH key at $Identity." }
    New-Item -ItemType Directory -Force -Path $State | Out-Null
    Write-Private (Join-Path $State 'target.env') "KIND=ssh`nHOST=$Remote`nPORT=$SshPort`nIDENTITY=$Identity`nPROXY=$SshProxy`n"
    Update-SshConfig
    Confirm-RemoteHostKey
    if ((Invoke-Vm @('true')) -ne 0) { Die "SSH to $Remote failed. Check the user, key and that the VM allows your address." }
    if ((Invoke-Vm @('sudo', '-n', 'true')) -ne 0) { Die 'The SSH user needs passwordless sudo on the VM for setup.' }
}

function Confirm-RemoteHostKey {
    # Saved keys are trusted unless --host-key names one they lack: then scan and repin, which is
    # how a rebuilt VM is accepted. Only keys with that fingerprint are ever written.
    $t = Get-TargetEnv
    $hostName = ($t.HOST -split '@', 2)[1]
    $port = [int]$t.PORT
    $known = Join-Path $State 'known_hosts'
    if (Test-Path $known) {
        if (-not $HostKey) { return }
        $matching = @(Select-MatchingKey @(Get-Content $known) $HostKey)
        if ($matching.Count) { Write-Private $known (($matching -join "`n") + "`n"); return }
        Say "The saved host key for $hostName is not $HostKey; checking the VM again."
    }
    Say "Checking $hostName's SSH host key."
    $scan = @(Get-HostKeys $hostName $port $t.PROXY)
    if ($scan.Count -eq 0) { Die "Could not reach SSH on ${hostName}:$port." }
    if ($HostKey) {
        $lines = @(Select-MatchingKey $scan $HostKey)
        # ssh records one key per connection, so look for the other key types too.
        foreach ($algorithm in @('ecdsa-sha2-nistp256', 'rsa-sha2-512,rsa-sha2-256')) {
            if (-not $lines.Count) { $lines = @(Select-MatchingKey @(Get-HostKeys $hostName $port $t.PROXY $algorithm) $HostKey) }
        }
        if (-not $lines.Count) { Die "No host key on $hostName matches $HostKey. Do not continue until you know why." }
    } else {
        foreach ($line in $scan) { Note "$(Get-KeyFingerprint $line) ($(@($line -split '\s+')[1]))" }
        Note "Compare these with the VM's own fingerprints (cloud console boot log, or"
        Note "'ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub' through your cloud's run-command)."
        if (-not (Confirm-Step 'Do they match?')) { Die 'Rerun with --host-key SHA256:... once you have the real fingerprint.' }
        $lines = $scan
    }
    Write-Private $known (($lines -join "`n") + "`n")
}

function Connect-Target {
    # Create or connect the VM for this command, or reuse the saved one.
    switch ($Mode) {
        'local' { New-MultipassVm }
        'remote' { Connect-Remote }
        default {
            Update-SshConfig
            if ((Get-TargetEnv).KIND -eq 'multipass') { Confirm-MultipassHostKey } else { Confirm-RemoteHostKey }
        }
    }
}

# Payload, desktop and tunnel ------------------------------------------------

function New-VmUpload {
    # This run's private upload directory on the VM.
    $path = Get-VmOutput @('sudo', '-n', 'mktemp', '-d', '/root/subspace-setup-run.XXXXXXXX')
    if (-not (Test-Upload $path)) { Die 'Invalid upload directory from the VM.' }
    return $path
}

function Test-Upload([string]$Path) { $Path -cmatch '\A/root/subspace-setup-run\.[A-Za-z0-9]{8}\z' }

function Remove-VmUpload([string]$Upload) {
    # This run's upload on the VM holds its private files, such as the IRC operator's password.
    if (-not (Test-Upload $Upload)) { return }
    if ((Invoke-Vm @('sudo', '-n', 'rm', '-rf', '--', $Upload)) -ne 0) {
        Write-Warning "Remove $Upload on the VM by hand: it holds this run's private files."
    }
}

function Send-UploadInput([string]$Upload, [string]$Option, [string]$File) {
    # Spool a readable file over SSH's standard input to this run's upload as $Upload/$Option, and pass setup
    # --$Option with that copy. Setup imports only the options in UPLOAD_OPTIONS (subspace-installer/vm/host_upload.py).
    try { $path = (Resolve-Path -LiteralPath $File -ErrorAction Stop).Path; [IO.File]::OpenRead($path).Dispose() }
    catch { Die "Cannot read --$Option $File." }
    $spool = "umask 077 && cat > $Upload/$Option"
    if ((Send-VmInput $path @('sudo', '-n', 'sh', '-c', (Quote-Posix $spool))) -ne 0) {
        Die "Could not copy --$Option to the VM."
    }
    $Passthrough.AddRange([string[]]@("--$Option", "$Upload/$Option"))
}

function Invoke-SetupUpload([string]$Upload, [string]$Publication, [string[]]$SetupArgs, [ref]$Uncertain, [scriptblock]$BeforeLaunch) {
    # Spool the payload, its source record and its receiver to the upload without a lock, then run that receiver in
    # one foreground TTY command, which publishes and runs setup (receive-payload.sh).
    Say 'Copying the installer to the VM.'
    $scratch = Join-Path ([IO.Path]::GetTempPath()) "subspace-payload-$([Guid]::NewGuid())"
    [IO.Directory]::CreateDirectory($scratch) | Out-Null
    try {
        try { $null = New-Payload $Root $scratch } catch { Die $_.Exception.Message }
        foreach ($file in @('payload.tgz', 'source.json', 'receiver.sh')) {
            $spool = "umask 077 && cat > $Upload/$file"
            if ((Send-VmInput (Join-Path $scratch $file) @('sudo', '-n', 'sh', '-c', (Quote-Posix $spool))) -ne 0) {
                Die 'Could not spool the installer on the VM.'
            }
        }
        $quoted = ($SetupArgs | ForEach-Object { Quote-Posix $_ }) -join ' '
        if ($BeforeLaunch) { & $BeforeLaunch }
        $Uncertain.Value = $true
        return Invoke-Vm @('sudo', '-n', 'bash', "$Upload/receiver.sh", $Upload, $Publication, '--', $quoted) -Tty
    } finally {
        Remove-Item -LiteralPath $scratch -Recurse -Force -ErrorAction SilentlyContinue
    }
}

function Test-SharingViolation([Exception]$Exception) {
    # Whether opening a file failed only because another process holds it: Windows' sharing or lock violation, or on
    # other systems .NET's emulated FileShare (EWOULDBLOCK).
    $code = $Exception.HResult -band 0xFFFF
    return $code -eq 32 -or $code -eq 33 -or ($code -eq 11 -and [IO.Path]::DirectorySeparatorChar -eq '/')
}

function Lock-Target([string]$Name) {
    # An exclusive lock on this target's lock file (Invoke-Locked), in the locks folder beside the targets, never in
    # the target's own folder, which destroy deletes; taking it creates no target folder. Only another run holding it
    # is waited for; any other failure to open it ends this one.
    $folder = Join-Path $SubspaceHome 'locks'
    New-Item -ItemType Directory -Force -Path $folder | Out-Null
    Protect-File $folder
    $path = Join-Path $folder "$Name.lock"
    $waiting = $false
    while ($true) {
        try { return [IO.File]::Open($path, [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None) }
        catch {
            $failure = $_.Exception
            if ($failure.InnerException) { $failure = $failure.InnerException }
            if (-not ($failure -is [IO.IOException]) -or -not (Test-SharingViolation $failure)) {
                Die "Could not lock target '$Name': $($failure.Message)"
            }
            if (-not $waiting) { Say "Waiting for another installer run against target '$Name' to finish."; $waiting = $true }
            Start-Sleep -Seconds 1
        }
    }
}

function Invoke-Locked([string[]]$Names, [scriptblock]$Body) {
    # Hold the primary and any shared targets in the same name order through cleanup on this workstation.
    $unique = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
    foreach ($name in $Names) {
        if (-not $name) { continue }
        if ($name -cnotmatch '\A[a-z0-9][a-z0-9-]*\z') { Die 'Invalid saved target name.' }
        [void]$unique.Add($name)
    }
    $ordered = [string[]]@($unique)
    [Array]::Sort($ordered, [StringComparer]::Ordinal)
    $locks = [Collections.Generic.List[IDisposable]]::new()
    try {
        foreach ($name in $ordered) { $locks.Add((Lock-Target $name)) }
        & $Body
    } finally { foreach ($lock in $locks) { $lock.Dispose() } }
}

function Invoke-DryRunSetup([scriptblock]$Prepare, [string[]]$SetupArgs) {
    $upload = New-VmUpload
    $keep = $false
    try {
        & $Prepare $upload
        $code = Invoke-SetupUpload $upload 'dry-run' ($SetupArgs + $Passthrough) ([ref]$keep)
        $outcome = Get-SetupOutcome $code "The dry run failed; read subspace-setup's output above." 'dry-run' $null
        $keep = $outcome.Keep
        Complete-UploadOutcome $outcome $upload
    } finally { Finish-VmUpload $upload $keep }
}

function Read-SetupReceipt([string]$Upload) {
    # 5 s remotely, within the 35 s connection cap; the 80 s VM budget also covers confirm-id (15 s remotely). The
    # watchdog writes its marker only once the receipt's writer has exited, so the receipt is read after the marker:
    # an ID written just before the kill is confirmed, never discarded.
    $command = "if test -f $Upload/setup-stopped; then echo watchdog-stopped; fi && cat $Upload/lockdown-confirmation"
    $read = Read-Vm @('sudo', '-n', 'timeout', '-k', '2', '5', 'sh', '-c', (Quote-Posix $command)) -Fresh
    $stopped = $read.Code -eq 0 -and $read.Text -cmatch '\Awatchdog-stopped\r?\n'
    return [pscustomobject]@{ Code = $read.Code; Text = ($read.Text -creplace '\Awatchdog-stopped\r?\n', ''); Stopped = $stopped }
}

function Finish-VmUpload([string]$Upload, [bool]$Keep) {
    if (-not $Upload) { return }
    if ($Keep) { Write-Warning "Kept $Upload on the VM: it holds this run's private inputs. Remove it once the VM is reachable and setup has stopped." }
    else { Remove-VmUpload $Upload }
}

function Get-SetupOutcome([int]$Code, [string]$Failure, [ValidateSet('dry-run', 'install')][string]$Mode, $Read) {
    $unknown = $Code -ge 128 -or $Code -lt 0  # Windows native exit statuses can have the high bit set.
    $result = [pscustomobject]@{ Action = 'fail'; Message = $Failure; Keep = $true; Id = '' }
    if ($Mode -ceq 'dry-run') { # Dry runs have no watchdog or confirmation receipt to inspect.
        $result.Keep = $unknown
        if ($unknown) { $result.Message = "$Failure The setup outcome is unknown." }
        if ($Code -eq 0) { $result.Action = 'done' }
        return $result
    }
    if ($Read.Code -ne 0) {
        $result.Message = "$Failure The lockdown receipt could not be read; the outcome is unknown."
        return $result
    }
    $receipt = $Read.Text
    if ($receipt -cin @('none', 'stopped')) {
        $result.Keep = $receipt -cne 'stopped' -and -not $Read.Stopped -and $unknown
        if ($result.Keep) { $result.Message = "$Failure The setup outcome is unknown; setup may still be starting." }
        if ($Code -eq 0) { $result.Message = 'Setup finished without recording its lockdown.' }
        return $result
    }
    if ($receipt -cin @('running', 'applying')) {
        $result.Keep = -not $Read.Stopped
        $result.Message = if ($Read.Stopped) { "$Failure The setup watchdog stopped the run." }
                          else { "$Failure Setup recorded no outcome ($receipt); the outcome is unknown." }
        return $result
    }
    if ($receipt -cnotmatch '\A(off|[0-9a-f]{16}( [1-9][0-9]{0,11})?)\z') {
        $result.Message = 'Invalid lockdown confirmation receipt from the VM.'
        return $result
    }
    $result.Id = ($receipt -split ' ')[0]
    $confirmed = Confirm-Lockdown $result.Id
    $result.Keep = $unknown -and -not $Read.Stopped
    if ($confirmed -eq 42) { $result.Message = 'The lockdown change rolled back or was replaced on the VM.' }
    elseif ($confirmed -ne 0) { $result.Keep = $true; $result.Message = 'The lockdown confirmation outcome is unknown.' }
    elseif ($Read.Stopped) { $result.Message = "$Failure The setup watchdog stopped the run." }
    elseif ($unknown) { $result.Message = "$Failure The setup outcome is unknown; it may still be finishing." }
    elseif ($Code -eq 0) { $result.Action = 'results' }
    return $result
}

function Complete-UploadOutcome($Outcome, [string]$Upload) {
    switch ($Outcome.Action) {
        'fail' { Die $Outcome.Message }
        'results' { Receive-SetupResults $Upload }
    }
}

function Invoke-SetupRun([scriptblock]$Prepare, [string[]]$SetupArgs, [scriptblock]$Finish, [string]$Failure, [scriptblock]$BeforeLaunch) {
    # Keep the launch guard until the exit and fresh receipt have been classified, including any confirmation.
    $upload = ''
    $keep = $false
    try {
        $upload = New-VmUpload
        & $Prepare $upload
        $code = Invoke-SetupUpload $upload 'install' ($SetupArgs + $Passthrough) ([ref]$keep) $BeforeLaunch
        $outcome = Get-SetupOutcome $code $Failure 'install' (Read-SetupReceipt $upload)
        # If the result stream stalls or exceeds its cap, don't block again in remote cleanup.
        $keep = $outcome.Keep -or $outcome.Action -ceq 'results'
        $encoded = Complete-UploadOutcome $outcome $upload
        $keep = $outcome.Keep
        $id = $outcome.Id
    } finally { Finish-VmUpload $upload $keep }
    $results = Join-Path $State ".setup-results-$([guid]::NewGuid().ToString('N'))"
    try {
        Expand-SetupResults $encoded $results
        $summary = Read-Env (Join-Path $results 'summary.env')
        if (($id -ceq 'off' -and $summary['SUBSPACE_LOCKDOWN'] -ne '0') -or
            ($id -cne 'off' -and ($summary['SUBSPACE_LOCKDOWN'] -ne '1' -or $summary['SUBSPACE_LOCKDOWN_ID'] -cne $id))) {
            Die 'Setup summary disagrees with the lockdown receipt.'
        }
        Require-Private $results
        $errors = Join-Path $results 'artifact-errors.txt'
        if (Test-Path -LiteralPath $errors -PathType Leaf) {
            (Read-SetupResult $results 'artifact-errors.txt') -split "`n" | Where-Object { $_ } | ForEach-Object { Note $_ }
            Die 'Setup finished and the lockdown is confirmed, but it could not gather the files above. Run the installer again.'
        }
        & $Finish $results
    } finally {
        Remove-Item -Recurse -Force -LiteralPath $results -ErrorAction SilentlyContinue
    }
}

function Receive-SetupResults([string]$Upload) {
    # Read raw Base64 bytes, bounded before PowerShell can buffer a line. The cap encodes 32 MiB of archive data.
    $limit = 44739244
    $sshArgs = @('-F', (Join-Path $State 'ssh_config'), '-o', 'BatchMode=yes', '-o', 'ControlMaster=no',
              '-o', 'ControlPath=none', '-o', 'ConnectTimeout=10', 'subspace-target',
              'sudo', '-n', 'base64', '-w0', "$Upload/result.tgz")
    $ssh = (Get-Command ssh.exe -CommandType Application).Path
    $start = [Diagnostics.ProcessStartInfo]::new($ssh, ((Format-Arguments $sshArgs) -join ' '))
    $start.UseShellExecute = $false
    $start.RedirectStandardOutput = $true
    $clock = [Diagnostics.Stopwatch]::StartNew()
    $process = [Diagnostics.Process]::Start($start)
    $response = [IO.MemoryStream]::new()
    $complete = $false
    try {
        $null = $process.Handle
        $stream = $process.StandardOutput.BaseStream
        $buffer = [byte[]]::new(65536)
        while ($true) {
            $remaining = 29000 - $clock.ElapsedMilliseconds  # Leave six seconds for shared fresh SSH teardown.
            if ($remaining -le 0) { Die 'Setup results did not arrive within 35 seconds.' }
            $read = $stream.ReadAsync($buffer, 0, [int][Math]::Min($buffer.Length, $limit + 1 - $response.Length))
            if (-not $read.Wait([int]$remaining)) { Die 'Setup results did not arrive within 35 seconds.' }
            $count = $read.GetAwaiter().GetResult()
            if ($count -eq 0) { break }
            if ($response.Length + $count -gt $limit) { Die 'Setup results exceed the 32 MiB archive limit.' }
            $response.Write($buffer, 0, $count)
        }
        $remaining = [int][Math]::Max(0, 29000 - $clock.ElapsedMilliseconds)
        if (-not $process.WaitForExit($remaining)) { Die 'Setup results did not arrive within 35 seconds.' }
        if ($process.ExitCode -ne 0) { Die 'Could not read the setup results.' }
        # A full final quartet without padding would decode to one byte more than 32 MiB.
        if ($response.Length -eq $limit -and $response.GetBuffer()[$limit - 1] -ne 61) {
            Die 'Setup results exceed the 32 MiB archive limit.'
        }
        $complete = $true
        return [Text.Encoding]::ASCII.GetString($response.GetBuffer(), 0, [int]$response.Length)
    } finally {
        if (-not $complete) { try { $null = Stop-FreshSsh $process } catch { Write-Verbose $_.Exception.Message } }
        $process.Dispose()
        $response.Dispose()
    }
}

function Expand-SetupResults([string]$Encoded, [string]$Results) {
    # Match the allow-list and 4 MiB per-file limit in install.sh. Validate the entire listing before reading data.
    New-Item -ItemType Directory -Path $Results | Out-Null
    Protect-File $Results
    $archive = Join-Path $Results 'result.tgz'
    [IO.File]::WriteAllBytes($archive, [Convert]::FromBase64String($Encoded))
    $listing = @(& tar.exe -tvzf $archive --numeric-owner)
    if ($LASTEXITCODE -ne 0) { Die 'Invalid setup results archive.' }
    $allowed = 'summary.env', 'audit.txt', 'audit.exit', 'artifact-errors.txt', 'ca.pem', 'irc.password',
               'irc-bundle.json', 'stargate-api.token', 'fleet-registration.json', 'local-demo.json'
    $members = @{}
    foreach ($line in $listing) {
        # bsdtar: mode, link count, UID, GID, size, three date fields, name.
        $fields = $line -split '\s+'
        [int]$size = 0
        if ($fields.Count -ne 9 -or $fields[0] -cnotmatch '\A-[rwxstST-]{9}\z' -or
            $fields[8] -cnotin $allowed -or $members.ContainsKey($fields[8]) -or
            $fields[4] -cnotmatch '\A[0-9]+\z' -or -not [int]::TryParse($fields[4], [ref]$size) -or $size -gt 4194304) {
            Die 'Invalid setup results archive.'
        }
        $members.Add($fields[8], $size)
    }
    if (-not $members.ContainsKey('summary.env')) { Die 'Invalid setup results archive.' }
    $tar = (Get-Command tar.exe -CommandType Application).Path
    foreach ($name in $members.Keys) {
        # Keep the native stdout bytes on Windows PowerShell 5.1 too; it cannot redirect them verbatim.
        $start = [Diagnostics.ProcessStartInfo]::new($tar, ((Format-Arguments @('-xOzf', $archive, '--', $name)) -join ' '))
        $start.UseShellExecute = $false
        $start.RedirectStandardOutput = $true
        $process = [Diagnostics.Process]::Start($start)
        try {
            $data = [byte[]]::new($members[$name])
            $stream = $process.StandardOutput.BaseStream
            $offset = 0
            while ($offset -lt $data.Length) {
                $count = $stream.Read($data, $offset, $data.Length - $offset)
                if ($count -eq 0) { Die 'Invalid setup result size.' }
                $offset += $count
            }
            if ($stream.ReadByte() -ne -1) { Die 'Invalid setup result size.' }
            $process.WaitForExit()
            if ($process.ExitCode -ne 0) { Die 'Could not read setup result data.' }
            [IO.File]::WriteAllBytes((Join-Path $Results $name), $data)
        } finally {
            if (-not $process.HasExited) { try { $process.Kill() } catch { Write-Verbose $_.Exception.Message } }
            $process.Dispose()
        }
    }
}

function Read-SetupResult([string]$Results, [string]$Name) {
    $path = Join-Path $Results $Name
    if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { Die "The setup result is missing $Name." }
    return [IO.File]::ReadAllText($path, (New-Object Text.UTF8Encoding $false))
}

function Publish-Summary([string]$Results) {
    # The target's saved summary, which later commands (tunnel, desktop) and other fleets read, replaced whole.
    Write-Private (Join-Path $State 'summary.env') (Read-SetupResult $Results 'summary.env')
}

function Confirm-Lockdown([string]$Expected) {
    if ($Expected -ceq 'off') { return 0 }
    Say 'Confirming the lockdown over a new SSH connection.'
    # 15 s remotely, within the 35 s connection cap; the 80 s VM budget also covers the receipt (5 s remotely).
    $confirmation = Read-Vm @('sudo', '-n', 'timeout', '-k', '2', '15', 'subspace-setup', 'lockdown', 'confirm-id', $Expected) -Fresh
    return $confirmation.Code
}

function Require-Private([string]$Results) {
    $summary = Read-Env (Join-Path $Results 'summary.env')
    if ($summary['SUBSPACE_LOCKDOWN'] -eq '0') {
        Write-Warning 'Setup ran with --no-lockdown, so this VM has no lockdown firewall or SSH hardening.'
        (Read-SetupResult $Results 'audit.txt') -split "`n" | Where-Object { $_ -match '^\s*FAIL' } | ForEach-Object { Write-Warning $_ }
        return
    }
    if ((Read-SetupResult $Results 'audit.exit').Trim() -ne '0') {
        (Read-SetupResult $Results 'audit.txt') -split "`n" | Where-Object { $_ -match '^\s*FAIL' } | ForEach-Object { Write-Warning $_ }
        Die 'Setup finished, but the privacy audit failed. Fix the FAIL lines, then run the installer again.'
    }
    Say 'The lockdown is confirmed and the privacy audit passed.'
}

function Get-DesktopDir {
    if ($env:SUBSPACE_DESKTOP_DIR) { return $env:SUBSPACE_DESKTOP_DIR }
    if (Test-Path (Join-Path $HOME '.config\subspace\config.json')) { return (Join-Path $HOME '.config\subspace') }
    return (Join-Path $env:APPDATA 'subspace')
}

function Read-AgentsViewKeyFile([string]$Path) {
    try {
        $source = Get-Item -LiteralPath $Path
        if ($source -isnot [IO.FileInfo] -or $source.Attributes -band [IO.FileAttributes]::ReparsePoint -or $source.Length -gt 4098) {
            Die 'The AgentsView key file must be a small regular file.'
        }
        $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
        $acl = Get-Acl -LiteralPath $source.FullName
        $owner = $acl.GetOwner([Security.Principal.SecurityIdentifier])
        # New files in a Windows profile normally inherit access for SYSTEM and local Administrators.
        $trusted = @($sid.Value, 'S-1-5-18', 'S-1-5-32-544')
        $other = $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]) |
            Where-Object { $_.AccessControlType -eq 'Allow' -and $_.IdentityReference.Value -notin $trusted }
        if ($owner -ne $sid -or $other) {
            Die 'You must own the AgentsView key file and limit access to yourself, SYSTEM and local Administrators.'
        }
        $key = [IO.File]::ReadAllText($source.FullName).Trim()
    } catch { Die 'Could not read the AgentsView key file.' }
    if ($key -cnotmatch '^[!-~]{1,4096}$') { Die 'The AgentsView key file must contain one API key without spaces.' }
    return $key
}

function Write-AgentsViewConfig {
    $address = $AgentsViewUrl.Trim()
    $url = $null
    if ($address -match '[?#%\\\s\x00-\x1F]' -or
        -not [Uri]::TryCreate($address, [UriKind]::Absolute, [ref]$url) -or
        -not $url.Host -or $url.UserInfo -or $url.Authority -match '@' -or
        $url.AbsolutePath -cnotmatch '^[a-zA-Z0-9._~/-]*$') {
        Die 'Enter an AgentsView address without credentials, a query or a fragment.'
    }
    $ip = $null
    $loopback = $url.IdnHost -eq 'localhost' -or
        ([Net.IPAddress]::TryParse($url.IdnHost, [ref]$ip) -and [Net.IPAddress]::IsLoopback($ip))
    if ($url.Scheme -ne 'https' -and ($url.Scheme -ne 'http' -or -not $loopback)) {
        Die 'Use an HTTPS AgentsView address or an HTTP address on this computer.'
    }
    $key = ''
    $file = Join-Path (Get-DesktopDir) 'agentsview/config.json'
    if ($AgentsViewKeyFile) {
        $key = Read-AgentsViewKeyFile $AgentsViewKeyFile
    } elseif (-not $AgentsViewClearKey -and (Test-Path -LiteralPath $file)) {
        try {
            $json = [IO.File]::ReadAllText($file)
            if (-not $json.TrimStart().StartsWith('{')) { throw 'Expected a JSON object.' }
            $saved = ConvertFrom-Json -InputObject $json
            $storedKey = $saved.PSObject.Properties['apiKey']
            if ($storedKey -and $storedKey.Value) {
                $storedAddress = ([string]$saved.address).TrimEnd('/')
                if ($storedAddress -cne $address.TrimEnd('/')) {
                    Die 'To change this AgentsView address, pass a new key file or --agentsview-clear-key.'
                }
                Say 'Kept the saved AgentsView connection.'
                return
            }
        } catch { Die 'Could not read the saved AgentsView connection. Pass a new key file or --agentsview-clear-key.' }
    }
    try { Write-Private $file ((@{ address = $address; apiKey = $key } | ConvertTo-Json) + "`n") }
    catch { Die 'Could not save the AgentsView connection.' }
    Say 'Saved the AgentsView connection. Reopen Subspace to load it.'
}

function Write-AgentsViewVisibility($Summary) {
    $choice = $Summary['SUBSPACE_AGENTSVIEW']
    if ($choice -notin @('0', '1')) { return }
    $enabled = $choice -eq '1'
    $marker = 'agentsViewDisabledByInstaller'
    $file = Join-Path (Get-DesktopDir) 'config.json'
    try {
        $before = if (Test-Path -LiteralPath $file) { [IO.File]::ReadAllText($file) } else { $null }
        $config = if ($null -ne $before) { ConvertFrom-Json -InputObject $before } else { [pscustomobject]@{} }
        if ($config -isnot [pscustomobject]) { throw 'Expected a JSON object.' }
        if (-not $config.PSObject.Properties['boards']) { $config | Add-Member boards ([pscustomobject]@{}) }
        if ($config.boards -isnot [pscustomobject]) { throw 'Expected a boards object.' }
        $saved = $config.boards.PSObject.Properties['agentsview']
        $hidden = $saved -and $saved.Value -is [bool] -and -not $saved.Value
        if ($enabled) {
            $managed = $config.PSObject.Properties[$marker]
            if (-not ($managed -and $managed.Value -is [bool] -and $managed.Value)) { return }
            $config.PSObject.Properties.Remove($marker)
            if ($hidden) { $config.boards | Add-Member agentsview $true -Force }
        } else {
            if ($hidden) { return }
            $config.boards | Add-Member agentsview $false -Force
            $config | Add-Member $marker $true -Force
        }
        $current = if (Test-Path -LiteralPath $file) { [IO.File]::ReadAllText($file) } else { $null }
        if ($current -cne $before) { Die 'The desktop config changed while saving. Close Subspace and run the desktop command again.' }
        Write-Private $file (($config | ConvertTo-Json -Depth 100) + "`n")
    } catch { Die 'Could not save AgentsView visibility for the next desktop launch. Check that config.json contains a JSON object and a boards object.' }
}

function Read-SavedRoute([string]$Name) {
    # The target an earlier run saved as a name only (api-target), or ''.
    $file = Join-Path $State $Name
    if (-not (Test-Path -LiteralPath $file)) { return '' }
    try { return ([IO.File]::ReadAllText($file)).Trim() } catch { Die "Could not read ${file}: $($_.Exception.Message)" }
}

function Assert-IrcServerReady([string]$Name) {
    # Under Name's lock, stop unless the shared IRC server Name has a published summary. Its publishing marker means
    # its last setup did not finish (Invoke-IrcServer), never that the server moved.
    $folder = Join-Path (Join-Path $SubspaceHome 'targets') $Name
    if (Test-Path -LiteralPath (Join-Path $folder 'publishing')) {
        Die "The shared IRC server '$Name' did not finish its last setup. Run .\install.ps1 irc-server --target $Name again."
    }
    if (-not (Test-Path -LiteralPath (Join-Path $folder 'summary.env') -PathType Leaf)) {
        Die "No shared IRC server '$Name'. Run .\install.ps1 irc-server first."
    }
}

function Get-IrcEndpoint([string]$HostName, [string]$Port) {
    # The endpoint as setup accepts it (fleet_setup.py): the DNS name in lower case, the port as an integer (06697 is
    # 6697); $null for a spelling setup would refuse. install.sh's irc_endpoint.
    $name = $HostName.ToLowerInvariant()
    if ($name -cnotmatch '\A[a-z0-9]([a-z0-9.-]*[a-z0-9])?\z' -or -not $name.Contains('.') -or $Port -cnotmatch '\A[0-9]+\z') {
        return $null
    }
    $digits = $Port.TrimStart('0')
    if (-not $digits -or $digits.Length -gt 5 -or [int]$digits -gt 65535) { return $null }
    return [pscustomobject]@{ HostName = $name; Port = $digits }
}

function Get-SummaryIrcEndpoint($Summary) {
    if ($Summary['SUBSPACE_IRC_MODE'] -ceq 'remote') {
        Get-IrcEndpoint $Summary['SUBSPACE_IRC_HOST'] $Summary['SUBSPACE_IRC_PORT']
    }
}

function Test-IrcEndpoint($Summary, $Route) {
    # Whether the summary names remote IRC at the route's endpoint, as setup reads both. install.sh's irc_endpoint_in.
    $endpoint = Get-SummaryIrcEndpoint $Summary
    return $null -ne $endpoint -and $endpoint.HostName -ceq $Route.HostName -and $endpoint.Port -ceq $Route.Port
}

function Read-IrcBinding {
    if ($IrcTarget) { return [pscustomobject]@{ Name = $IrcTarget; HostName = ''; Port = ''; Source = 'given'; Legacy = $false } }
    $file = Join-Path $State 'irc-target'
    if (-not (Test-Path -LiteralPath $file)) { return [pscustomobject]@{ Name = ''; HostName = ''; Port = ''; Source = 'saved'; Legacy = $false } }
    $lines = [IO.File]::ReadAllLines($file)
    if ($lines.Count -notin @(1, 3) -or $lines[0] -cnotmatch '\A[a-z0-9][a-z0-9-]*\z') { Die 'Invalid saved IRC binding.' }
    if ($lines.Count -eq 1) { return [pscustomobject]@{ Name = $lines[0]; HostName = ''; Port = ''; Source = 'saved'; Legacy = $true } }
    $endpoint = Get-IrcEndpoint $lines[1] $lines[2]
    if ($null -eq $endpoint) { Die 'Invalid saved IRC binding.' }
    return [pscustomobject]@{ Name = $lines[0]; HostName = $endpoint.HostName; Port = $endpoint.Port; Source = 'saved'; Legacy = $false }
}

function Resolve-IrcRoute($Binding, [bool]$Installing) {
    $route = [pscustomobject]@{ Name = $Binding.Name; HostName = $Binding.HostName; Port = $Binding.Port
        Source = $Binding.Source; Legacy = $Binding.Legacy; Used = $false; Seeds = $false; SelfSigned = $false }
    if (-not $route.Name) { return $route }
    $folder = Join-Path (Join-Path $SubspaceHome 'targets') $route.Name
    if ($route.Source -eq 'saved') {
        if (-not (Test-Path -LiteralPath $folder -PathType Container)) { return $route }
        $fleet = $null
        if ($route.Legacy -or -not $Installing) { $fleet = Read-Env (Join-Path $State 'summary.env') }
        if ($route.Legacy) {
            # Main saved only the target's name. Recover its old endpoint from this fleet, not the named server.
            $saved = Get-SummaryIrcEndpoint $fleet
            if ($null -eq $saved) { return $route }
            $route.HostName = $saved.HostName
            $route.Port = $saved.Port
        }
        if ($Installing) { if (-not (Test-UsesSavedIrc $route)) { return $route } }
        elseif (-not (Test-IrcEndpoint $fleet $route)) { return $route }
    }
    Assert-IrcServerReady $route.Name
    $server = Read-Env (Join-Path $folder 'summary.env')
    $endpoint = Get-IrcEndpoint $server['SUBSPACE_IRC_HOST'] $server['SUBSPACE_IRC_PORT']
    if ($null -eq $endpoint) { Die 'The shared IRC summary has no valid endpoint.' }
    if ($route.Source -eq 'saved' -and ($route.HostName -cne $endpoint.HostName -or
                                      $route.Port -cne $endpoint.Port)) {
        if ($route.Legacy) { Die 'The legacy IRC server has moved; run install with --irc-server to select it explicitly.' }
        return $route
    }
    $route.HostName = $endpoint.HostName
    $route.Port = $endpoint.Port
    if ($route.Source -eq 'given' -and -not $Installing -and
        -not (Test-IrcEndpoint (Read-Env (Join-Path $State 'summary.env')) $route)) { return $route }
    $route.Seeds = $server['SUBSPACE_IRC_CERTIFICATE_SEEDS'] -ceq '1'
    $route.SelfSigned = $server['SUBSPACE_IRC_SELF_SIGNED'] -ceq '1'
    $route.Used = $true
    return $route
}

function Assert-IrcRoute($Route, $Summary) {
    # Right after Publish-Summary, before the shared server, the bundle or the API registration: the endpoint setup
    # published (Summary) must be the route's. A given server's mismatch stops; a saved binding it no longer uses is
    # superseded. install.sh's check_irc_route.
    if ($Route.Used -and -not (Test-IrcEndpoint $Summary $Route)) {
        if ($Route.Source -eq 'given') { Die 'The setup used a different IRC endpoint from the given server.' }
        $Route.Used = $false
    }
}

function Commit-IrcRoute($Route, [ValidateSet('install', 'desktop')][string]$Mode) {
    # Save or forget the resolved IRC binding (Assert-IrcRoute).
    $path = Join-Path $State 'irc-target'
    if ($Route.Used) {
        if ($Mode -ceq 'install' -or $Route.Legacy) { Save-IrcBinding $Route.Name $Route.HostName $Route.Port }
    } elseif ($Mode -ceq 'install' -or $Route.Source -eq 'saved') { [IO.File]::Delete($path) }
}

function Save-IrcBinding($Name, $HostName, $Port) {
    Write-Private (Join-Path $State 'irc-target') "$Name`n$HostName`n$Port`n"
}

function Freeze-LegacyIrcBinding {
    # Keep the old meaning while follow-up work can still fail, as install.sh's freeze_legacy_irc_binding does.
    $path = Join-Path $State 'irc-target'
    if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { return }
    $lines = [IO.File]::ReadAllLines($path)
    if ($lines.Count -ne 1 -or $lines[0] -cnotmatch '\A[a-z0-9][a-z0-9-]*\z') { return }
    $saved = Get-SummaryIrcEndpoint (Read-Env (Join-Path $State 'summary.env'))
    if ($null -ne $saved) { Save-IrcBinding $lines[0] $saved.HostName $saved.Port }
    else { [IO.File]::Delete($path) }
}

function Write-DesktopConfig($Route) {
    $s = Read-Env (Join-Path $State 'summary.env')
    $IrcName = if ($Route.Used -and $s.SUBSPACE_IRC_MODE -ceq 'remote') { $Route.Name } else { '' }
    if (-not $s.SUBSPACE_FLEET_SLUG) { Die 'No fleet summary yet; run the install first.' }
    $universe = $s['SUBSPACE_FLEET_UNIVERSE']
    if ($universe -cnotin @('movies', 'business')) { $universe = 'space' }
    Write-Private (Join-Path (Get-DesktopDir) 'fleet-universe') "$universe`n"
    Write-AgentsViewVisibility $s
    if ($s.SUBSPACE_IRC_MODE -eq 'remote' -and -not $IrcName) {
        # Shared IRC that this installer does not manage (--irc remote --irc-host): no saved password or CA.
        $port = if ($s.SUBSPACE_IRC_PORT) { $s.SUBSPACE_IRC_PORT } else { '6697' }
        Say "This fleet uses the IRC server $($s.SUBSPACE_IRC_HOST), which this installer does not manage."
        Note "Add it in the desktop under Settings > Channels: server $($s.SUBSPACE_IRC_HOST), port $port, TLS on,"
        Note "and your IRC account and the password from that server's operator."
    } else {
        Write-IrcNetwork $s $IrcName
    }
    Write-FleetConsole $s
}

function Write-IrcNetwork($s, [string]$IrcName) {
    $channels = @($s.SUBSPACE_CHANNELS -split ' ' | Where-Object { $_ })
    if ($s.SUBSPACE_IRC_MODE -eq 'remote') {
        $ircState = Join-Path (Join-Path $SubspaceHome 'targets') $IrcName
        $entry = [ordered]@{ id = $IrcName; name = "Shared IRC ($($s.SUBSPACE_IRC_HOST))"; host = $s.SUBSPACE_IRC_HOST
            port = [int]$s.SUBSPACE_IRC_PORT; tls = $true }
        $ca = Join-Path $ircState 'ca.pem'
        if (Test-Path $ca) { $entry.caCert = $ca }
        $password = Join-Path $ircState "$($s.SUBSPACE_ADMIN_ACCOUNT).password"
        if (Test-Path (Join-Path $ircState "hq-$($s.SUBSPACE_ADMIN_ACCOUNT)")) { $channels += '#org-hq' }
    } else {
        $entry = [ordered]@{ id = $s.SUBSPACE_FLEET_SLUG; name = "$($s.SUBSPACE_FLEET_NAME) (fleet VM)"; host = '127.0.0.1'
            port = 6667; tls = $false }
        if ($s['SUBSPACE_IRC_ADVERTISE_HOST']) {
            # A paired fleet's record names its private name, with TLS: Channels needs the same.
            if ($s['SUBSPACE_IRC_ADVERTISE_PORT'] -notmatch '^[0-9]+$') {
                Die 'Invalid SUBSPACE_IRC_ADVERTISE_PORT in the fleet summary.'
            }
            $entry.host = $s['SUBSPACE_IRC_ADVERTISE_HOST']
            $entry.port = [int]$s['SUBSPACE_IRC_ADVERTISE_PORT']
            $entry.tls = $true
        }
        $password = Join-Path $State 'irc.password'
    }
    $entry.nickname = $s.SUBSPACE_ADMIN_ACCOUNT
    $entry.sasl = [ordered]@{ username = $s.SUBSPACE_ADMIN_ACCOUNT; passwordFile = $password }
    $entry.channels = $channels
    $entry.autoConnect = $true
    $dir = Join-Path (Get-DesktopDir) 'irc'
    $file = Join-Path $dir 'config.json'
    New-Item -ItemType Directory -Force -Path $dir | Out-Null
    $config = if (Test-Path $file) { Get-Content $file -Raw | ConvertFrom-Json } else { [pscustomobject]@{ networks = @() } }
    if (-not ($config.PSObject.Properties.Name -contains 'networks')) { $config | Add-Member networks @() }
    $config.networks = @(@($config.networks | Where-Object { $_.id -ne $entry.id }) + [pscustomobject]$entry)
    Write-Private $file ($config | ConvertTo-Json -Depth 8)
    Say "Wrote the desktop's IRC connection to $file."
}

function Write-FleetConsole($s) {
    # Point the Fleet Console web Space at this fleet's Stargate API through the tunnel.
    $tokenFile = Join-Path $State 'stargate-api.token'
    if ($s.SUBSPACE_STARGATE_API -ne '1' -or -not (Test-Path $tokenFile)) { return }
    $port = if ($s.SUBSPACE_STARGATE_API_PORT) { $s.SUBSPACE_STARGATE_API_PORT } else { '8484' }
    $endpoint = "http://127.0.0.1:$port"
    $file = Join-Path (Get-DesktopDir) 'config.json'
    $config = if (Test-Path $file) { Get-Content $file -Raw | ConvertFrom-Json } else { $null }
    $board = $null
    if ($config -and ($config.PSObject.Properties.Name -contains 'webBoards') -and
        ($config.webBoards.PSObject.Properties.Name -contains $FleetConsole)) { $board = $config.webBoards.$FleetConsole }
    if (-not $board) {
        Say "Fleet Console: install its web Space with Board ID '$FleetConsole' (Settings > Application > Web Spaces),"
        Note "quit the app and run '.\install.ps1 desktop' again; or enter the address $endpoint and the token"
        Note "from $tokenFile in Settings > Spaces > Fleet Console."
        return
    }
    foreach ($key in @('settings', 'secrets')) {
        if (-not ($board.PSObject.Properties.Name -contains $key)) { $board | Add-Member $key ([pscustomobject]@{}) }
    }
    $board.settings | Add-Member -Force endpoint $endpoint
    $board.secrets | Add-Member -Force token ((Get-Content $tokenFile -Raw).Trim())
    Write-Private $file ($config | ConvertTo-Json -Depth 12)
    Say "Set the Fleet Console's Stargate API address ($endpoint) and token in $file."
}

function Start-Tunnel([string]$Config) {
    $s = Read-Env (Join-Path $State 'summary.env')
    $forwards = @()
    $busy = @()
    $ports = @($s.SUBSPACE_PORTS -split ' ' | Where-Object { $_ })
    if (-not $ports.Count) { Die 'No fleet ports are recorded. Run setup again.' }
    foreach ($port in $ports) {
        $client = New-Object Net.Sockets.TcpClient
        try { $client.Connect('127.0.0.1', [int]$port); $busy += $port }
        catch { Write-Verbose "Port $port is free." }
        finally { $client.Dispose() }
        $forwards += @('-L', "127.0.0.1:${port}:127.0.0.1:$port")
    }
    if ($busy.Count) { Die "Ports already in use here: $($busy -join ' '). Stop whatever uses them first." }
    $sshArgs = @('-N', '-o', 'ExitOnForwardFailure=yes', '-o', 'ServerAliveInterval=30', '-F', $Config) + $forwards + @('subspace-target')
    Say "Forwarding 127.0.0.1 ports $($s.SUBSPACE_PORTS) to the fleet VM."
    Note 'API and web app http://127.0.0.1:3000  IRC 127.0.0.1:6667  dashboard http://127.0.0.1:8070'
    if ($s['SUBSPACE_AGENTSVIEW'] -ne '0') {
        $viewPort = if ($s['SUBSPACE_AGENTSVIEW_PORT']) { $s['SUBSPACE_AGENTSVIEW_PORT'] } else { '8080' }
        Note "AgentsView http://127.0.0.1:$viewPort"
    }
    if ($Background) {
        $process = Start-Process ssh.exe -ArgumentList (Format-Arguments $sshArgs) -WindowStyle Hidden -PassThru
        # Keep the private config until SSH has read it and opened its listeners.
        $clock = [Diagnostics.Stopwatch]::StartNew()
        try {
            do {
                if ($process.HasExited) { throw 'SSH stopped before opening the tunnel.' }
                $listeners = [Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners()
                $bound = @($listeners | Where-Object { $_.Address -eq [Net.IPAddress]::Loopback } | ForEach-Object Port)
                if (-not @($ports | Where-Object { [int]$_ -notin $bound }).Count) { break }
                if ($clock.Elapsed.TotalSeconds -ge 20) { throw 'SSH timed out opening the tunnel.' }
                Start-Sleep -Milliseconds 100
            } while ($true)
            Write-Private (Join-Path $State 'tunnel.pid') "$($process.Id)`n"
        } catch {
            if (-not $process.HasExited) { $process.Kill() }
            Die $_.Exception.Message
        }
        Note "Tunnel running as process $($process.Id). Stop it with: Stop-Process -Id $($process.Id)"
    } else {
        & ssh.exe @sshArgs
    }
}

# Commands -------------------------------------------------------------------

function Test-UsesSavedIrc($Route) {
    $explicit = @{}
    for ($i = 0; $i -lt $Passthrough.Count; $i++) {
        $word = $Passthrough[$i]
        if ($word -cmatch '^--(irc|irc-host|irc-port)=(.*)$') { $explicit[$Matches[1]] = $Matches[2] }
        elseif ($word -cmatch '^--(irc|irc-host|irc-port)$' -and $i + 1 -lt $Passthrough.Count) {
            $i++
            $explicit[$Matches[1]] = $Passthrough[$i]
        }
    }
    if ($explicit['irc'] -ceq 'local') { return $false }
    # Compare as setup reads them; a spelling setup would refuse is refused here first.
    $hostName = if ($explicit['irc-host']) { $explicit['irc-host'] } else { $Route.HostName }
    $port = if ($explicit['irc-port']) { $explicit['irc-port'] } else { $Route.Port }
    $endpoint = Get-IrcEndpoint $hostName $port
    if ($null -eq $endpoint) { Die 'Invalid --irc-host or --irc-port.' }
    return $endpoint.HostName -ceq $Route.HostName -and $endpoint.Port -ceq $Route.Port
}

function Invoke-RoutedLocked([bool]$Installing, [bool]$UseSavedApi, [scriptblock]$OnRoute) {
    $held = [pscustomobject]@{ Irc = $IrcTarget; Api = $ApiTarget; Retry = $false }
    do {
        $held.Retry = $false
        Invoke-Locked -Names @($Target, $held.Irc, $held.Api) -Body {
            $binding = Read-IrcBinding
            $api = if ($UseSavedApi -and -not $ApiTarget) { Read-SavedRoute 'api-target' } else { $ApiTarget }
            if ($binding.Name -cne $held.Irc -or $api -cne $held.Api) {
                $held.Irc = $binding.Name; $held.Api = $api; $held.Retry = $true; return
            }
            & $OnRoute (Resolve-IrcRoute $binding $Installing) $api
        }
    } while ($held.Retry)
}

function Invoke-Install {
    # The checks of this command's own arguments come first: they read nothing of the target.
    $hosted = [bool]($Passthrough | Where-Object { $_ -ceq '--api-url' -or $_ -clike '--api-url=*' })
    # subspace-setup --dry-run changes nothing on the VM: the files it is given go to this run's upload, which is
    # removed afterwards, never over the inputs (such as the database URL) that the next real run uses.
    $dryRun = (Get-SetupPublicationMode) -ceq 'dry-run'
    # A Subspace API on another host (--api-url, passed to setup) excludes another fleet's API and a database here.
    if ($hosted) {
        if ($ApiTarget) { Die "--api-url names the fleet's API, so --api-target does not apply." }
        if ($DatabaseUrlFile) { Die '--api-url uses an API on another host, which keeps its own database: leave out --database-url-file.' }
    } elseif ($ApiEnrolmentTokenFile) { Die '--api-enrolment-token-file goes with --api-url.' }
    Invoke-RoutedLocked $true (-not $hosted) {
        param($Route, $ApiName)
        Install-Locked -Hosted $hosted -DryRun $dryRun -ApiName $ApiName -Route $Route
    }
}

function Install-Locked([bool]$Hosted, [bool]$DryRun, [string]$ApiName, $Route) {
    # A further fleet shares the first fleet's Subspace API instead of running its own. A Subspace API on another
    # host replaces another fleet's API, so a saved --api-target from an earlier run is set aside, and forgotten once
    # a real run succeeds.
    $apiFile = Join-Path $State 'api-target'
    if ($Hosted -and (Test-Path $apiFile)) {
        Write-Host "    Leaving out the saved --api-target $((Get-Content $apiFile -Raw).Trim()): --api-url names this fleet's API now."
    }
    if ($ApiName) {
        if ($DatabaseUrlFile) { Die "--database-url-file runs this VM's own Subspace API, which --api-target (given, or saved by an earlier run) leaves out." }
        if ($ApiName -ceq $Target) { Die '--api-target must name another fleet, the one whose Subspace API this fleet shares.' }
        $api = Read-Env (Join-Path (Join-Path (Join-Path $SubspaceHome 'targets') $ApiName) 'summary.env')
        if ($api['SUBSPACE_API'] -ne '1') { Die "No fleet '$ApiName' with a Subspace API. Install that fleet first, without --no-api." }
        Invoke-OnTarget $ApiName {
            if ((Invoke-Vm @('sudo', '-n', 'subspace-setup', 'register-fleet', '--check')) -ne 0) {
                Die "The Subspace API on '$ApiName' cannot register this fleet; nothing was changed."
            }
        }
        $Passthrough.Add('--shared-api-target')
    }
    if (-not $Mode) {
        if (Test-Path (Join-Path $State 'target.env')) {
            $script:Mode = if ((Get-TargetEnv).KIND -eq 'multipass') { 'local' } else { 'reuse' }
        } elseif (Test-Interactive) {
            Write-Host "Where should the fleet run?`n  1) a new local VM on this PC`n  2) an existing VM over SSH (for example in the cloud)"
            switch (Read-Host 'Choose 1 or 2') {
                '1' { $script:Mode = 'local' }
                '2' { $script:Mode = 'remote'; $script:Remote = Read-Host 'SSH login (USER@HOST)' }
                default { Die 'Choose 1 or 2.' }
            }
        } else { Die 'Choose --local or --remote USER@HOST.' }
    }
    Connect-Target
    if ((Invoke-Vm @('true')) -ne 0) { Die 'Cannot reach the VM over SSH.' }
    # The fleet's record in the Subspace API names the VM by the host this computer reaches it at.
    $targetEnv = Get-TargetEnv
    if ($targetEnv.KIND -eq 'ssh') { $Passthrough.AddRange([string[]]@('--vm-host', ($targetEnv.HOST -split '@', 2)[-1])) }

    # This run's own copies on the VM (a dry run's files, the IRC operator's passwords) go in its upload.
    $prepare = {
        param($Upload)
        if ($Route.Used -and $Route.Source -eq 'given') {
            $Passthrough.AddRange([string[]]@('--irc', 'remote', '--irc-host', $Route.HostName, '--irc-port', $Route.Port))
            if ($Route.Seeds) {
                $Passthrough.Add('--managed-shared-irc')
            } else {
                $Passthrough.AddRange([string[]]@('--irc-auth', 'password'))
            }
            if ($Route.SelfSigned) {
                $ircState = Join-Path (Join-Path $SubspaceHome 'targets') $Route.Name
                Send-UploadInput $Upload 'irc-ca' (Join-Path $ircState 'ca.pem')
            } else {
                $Passthrough.Add('--irc-ca=')
            }
        }

        # Each file travels over SSH on standard input, never in a command line: the database URL holds its password.
        if ($DatabaseUrlFile) { Send-UploadInput $Upload 'database-url-file' $DatabaseUrlFile }
        if ($null -ne $AgentsViewDatabaseUrlFile -and $AgentsViewDatabaseUrlFile -eq '') {
            $Passthrough.Add('--agentsview-database-url-file=')
        }
        if ($AgentsViewDatabaseUrlFile) {
            Send-UploadInput $Upload 'agentsview-database-url-file' $AgentsViewDatabaseUrlFile
        }
        if ($AgentsViewReaderUrlFile) { Send-UploadInput $Upload 'agentsview-reader-url-file' $AgentsViewReaderUrlFile }
        if ($DatabaseCaFile) { Send-UploadInput $Upload 'database-ca-file' $DatabaseCaFile }
        # Run-only credentials go to this upload and are not kept with the fleet's inputs.
        if ($IrcOperatorPasswordFile) { Send-UploadInput $Upload 'irc-operator-password-file' $IrcOperatorPasswordFile }
        if ($IrcOperatorAccountPasswordFile) {
            Send-UploadInput $Upload 'irc-operator-account-password-file' $IrcOperatorAccountPasswordFile
        }
        if ($ApiEnrolmentTokenFile) { Send-UploadInput $Upload 'api-enrolment-token-file' $ApiEnrolmentTokenFile }

    }
    $setupArgs = @('setup')
    if (-not (Test-Interactive)) { $setupArgs += '--non-interactive' }
    if ($DryRun) {
        Say 'Running subspace-setup --dry-run on the VM from a private upload, which is removed afterwards.'
        Invoke-DryRunSetup $prepare $setupArgs
        Say 'Dry run complete. Run the same command without --dry-run to install.'
        return
    }
    Say 'Running subspace-setup on the VM. This takes a while the first time.'
    $finish = {
        param($Results)
        Complete-Install -Results $Results -Hosted $Hosted -ApiName $ApiName -Route $Route
    }
    Invoke-SetupRun $prepare $setupArgs $finish 'subspace-setup failed on the VM; read its output above.'
}

function Complete-Install {
    param([string]$Results, [bool]$Hosted, [string]$ApiName, $Route)
    Freeze-LegacyIrcBinding
    Publish-Summary $Results
    $s = Read-Env (Join-Path $State 'summary.env')
    Assert-IrcRoute $Route $s
    $apiFile = Join-Path $State 'api-target'
    if ($s.SUBSPACE_IRC_MODE -eq 'local') {
        Write-Private (Join-Path $State 'irc.password') (Read-SetupResult $Results 'irc.password')
    } elseif ($Route.Used -and $Route.Source -eq 'given') {
        $IrcName = $Route.Name
        # The bundle holds every agent's IRC password: it stays in this run's private results.
        $bundle = Join-Path $Results 'irc-bundle.json'
        if (-not (Test-Path -LiteralPath $bundle -PathType Leaf)) { Die 'The setup result is missing irc-bundle.json.' }
        Say "Adding the fleet's accounts and channels to the shared IRC server '$IrcName'."
        Invoke-OnTarget $IrcName {
            if ((Send-VmInput $bundle @('sudo', '-n', 'subspace-setup', 'irc-server', 'add', '-')) -ne 0) {
                Die 'Could not add the fleet to the shared IRC server.'
            }
            Save-Private (Join-Path $State "$($s.SUBSPACE_ADMIN_ACCOUNT).password") @('sudo', '-n', 'subspace-setup', 'irc-server', 'secret', $s.SUBSPACE_ADMIN_ACCOUNT)
            $hq = Read-Vm @('sudo', '-n', 'subspace-setup', 'irc-server', 'hq', $s.SUBSPACE_ADMIN_ACCOUNT) 2>$null
            if ($hq.Code -eq 0) {
                $hqFile = Join-Path $State "hq-$($s.SUBSPACE_ADMIN_ACCOUNT)"
                if ($hq.Text.Trim() -ceq '#org-hq') { Write-Private $hqFile "#org-hq`n" }
                else { Remove-Item -Force $hqFile -ErrorAction SilentlyContinue }
            }
        }
    }
    if ($s.SUBSPACE_STARGATE_API -eq '1') {
        Write-Private (Join-Path $State 'stargate-api.token') (Read-SetupResult $Results 'stargate-api.token')
    }
    if ($ApiName) {
        # Register this fleet with the shared API; the registration holds no secrets.
        $registration = Join-Path $Results 'fleet-registration.json'
        if (-not (Test-Path -LiteralPath $registration -PathType Leaf)) { Die 'The setup result is missing fleet-registration.json.' }
        Say "Registering the fleet with the Subspace API on '$ApiName'."
        Invoke-OnTarget $ApiName {
            if ((Send-VmInput $registration @('sudo', '-n', 'subspace-setup', 'register-fleet', '-')) -ne 0) {
                Die "Could not register the fleet with the Subspace API on '$ApiName'."
            }
        }
        Write-Private $apiFile "$ApiName`n"
    }
    if ($Hosted) { Remove-Item -Force -ErrorAction SilentlyContinue $apiFile }
    # Only once everything else is in place: a retry keeps the binding it started from.
    Commit-IrcRoute $Route 'install'
    Write-DesktopConfig $Route
    Say "Done. Fleet '$($s.SUBSPACE_FLEET_NAME)' is running on a private VM."
    Note "1. Sign in to the fleet's shared CLIProxyAPI for the models you chose:"
    Note "   Claude: .\install.ps1 providers login claude --target $Target"
    Note "   Codex:  .\install.ps1 providers login codex-device --target $Target"
    Note "   Check existing accounts with .\install.ps1 providers --target $Target."
    Note "2. Start the tunnel:   .\install.ps1 tunnel --target $Target --background"
    if ($s['SUBSPACE_SIGN_IN'] -ceq 'pairing') {
        Note '3. Pair the desktop:   the owner pairs Subspace Desktop over the private network'
        Note "   (--private-network), as docs/private-access.md, 'An existing private network', describes."
    } else {
        Note '3. Run the desktop app (it signs in to 127.0.0.1:3000 as the admin).'
    }
    Note "4. Check privacy:      .\install.ps1 audit --target $Target"
}

function Get-SetupPublicationMode {
    if ($Passthrough | Where-Object { $_ -cne '--dry-run' -and $_ -match '^--d(r(y(-(r(u(n)?)?)?)?)?)?(=|$)' }) {
        Die 'Spell --dry-run in full, without a value.'
    }
    if ($Passthrough -ccontains '--dry-run') { return 'dry-run' }
    return 'install'
}

function Invoke-IrcServer {
    if ((Get-SetupPublicationMode) -ceq 'dry-run') { Die 'The shared IRC server does not support --dry-run.' }
    Invoke-Locked -Names @($Target) -Body {
        Connect-Target
        $setupArgs = @('irc-server', 'setup')
        if (-not (Test-Interactive)) { $setupArgs += '--non-interactive' }
        $before = {
            $summary = Join-Path $State 'summary.env'
            if (Test-Path -LiteralPath $summary -PathType Container) { Die "Could not remove ${summary}: it is a directory." }
            try {
                Write-Private (Join-Path $State 'publishing') ''
                [IO.File]::Delete($summary)
            } catch { Die "Could not mark '$Target' as being set up: $($_.Exception.Message)" }
        }
        $finish = {
            param($Results)
            # The new CA first, then the summary, then the marker goes: the server is ready again.
            Write-Private (Join-Path $State 'ca.pem') (Read-SetupResult $Results 'ca.pem')
            Publish-Summary $Results
            try { Remove-Item -LiteralPath (Join-Path $State 'publishing') -Force -ErrorAction Stop }
            catch { Die "Could not finish publishing '$Target': $($_.Exception.Message)" }
        }
        Invoke-SetupRun {} $setupArgs $finish 'subspace-setup irc-server failed on the VM; read its output above.' $before
    }
    Say "Shared IRC server '$Target' is ready. Add fleets with: .\install.ps1 --irc-server $Target ..."
}

function Update-AgentConfig([string]$Path, [string]$Json) {
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $Path) | Out-Null
    $tmp = "$Path.$([Guid]::NewGuid().ToString('N')).new"
    [IO.File]::Open($tmp, [IO.FileMode]::CreateNew).Dispose()
    try {
        # Restrict the empty copy before it receives any credentials. Replace keeps the original ACL.
        Write-Private $tmp $Json
        if (Test-Path -LiteralPath $Path) {
            [IO.File]::Replace($tmp, $Path, [NullString]::Value)
        } else {
            [IO.File]::Move($tmp, $Path)
        }
    } finally {
        if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Force }
    }
}

function Test-SubspacePlugin([string]$Client) {
    # Whether the subspace plugin is installed and enabled for this user in Claude Code or Codex. Claude Code
    # lists plugins as an array of {id: 'name@marketplace', scope, enabled}, Codex as {installed: [{name, enabled}]}.
    if (-not (Get-Command $Client -ErrorAction SilentlyContinue)) { return $false }
    $listed = @(Invoke-Quiet { & $Client plugin list --json }) -join "`n"
    if ($LASTEXITCODE -ne 0) { return $false }
    try {
        $data = $listed | ConvertFrom-Json
        # Windows PowerShell returns a JSON array as one array; PowerShell 7 enumerates it, as one object for one entry.
        $plugins = if ($data -isnot [array] -and $data -and $data.PSObject.Properties['installed']) { $data.installed } else { $data }
        foreach ($entry in @($plugins | Where-Object { $_ })) {
            $fields = @{}
            foreach ($property in $entry.PSObject.Properties) { $fields[$property.Name] = $property.Value }
            $name = if ($fields['name']) { $fields['name'] } else { ([string]$fields['id']).Split('@')[0] }
            $scope = $fields['scope']
            if ($fields['enabled'] -eq $true -and $name -eq 'subspace' -and (-not $scope -or $scope -eq 'user')) { return $true }
        }
    } catch { }
    return $false
}

function Invoke-Skills {
    # Local agents (Claude Code, Claude Desktop, Codex, OpenCode) on this PC: skills, helpers and MCP.
    $agents = @(); $person = ''; $openCodeMcpApps = $false
    for ($n = 0; $n -lt $Passthrough.Count; $n++) {
        switch ($Passthrough[$n]) {
            '--agents' { $n++; $agents = @($Passthrough[$n] -split ',' | Where-Object { $_ }) }
            '--name' { $n++; $person = $Passthrough[$n] }
            '--opencode-mcp-apps' { $openCodeMcpApps = $true }
            default { Die "Unknown skills option $($Passthrough[$n])." }
        }
    }
    # Claude Desktop is not on PATH: it is found by its settings folder.
    $desktopDir = if ($env:APPDATA) { Join-Path $env:APPDATA 'Claude' } else { '' }
    if (-not $agents.Count) {
        $agents = @('claude', 'codex', 'opencode' | Where-Object { Get-Command $_ -ErrorAction SilentlyContinue })
        if ($desktopDir -and (Test-Path -LiteralPath $desktopDir -PathType Container)) { $agents += 'claude-desktop' }
    }
    if (-not $agents.Count) { Die 'No Claude Code, Claude Desktop, Codex or OpenCode found. Pass --agents to choose.' }
    if ($openCodeMcpApps -and $agents -notcontains 'opencode') { Die '--opencode-mcp-apps goes with the opencode agent.' }
    if ($agents -contains 'claude-desktop' -and -not $desktopDir) { Die 'Claude Desktop needs APPDATA to find its settings.' }
    # The helpers are Node.js modules with no dependencies; they need Node.js 22 or later. Agents get
    # node's full path, as they may start servers without this shell's PATH.
    $node = Get-Command node -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $node) { Die "The skills' helpers need Node.js 22 or later (winget install OpenJS.NodeJS.LTS)." }
    $nodeExe = $node.Source
    $version = (@(Invoke-Quiet { & $nodeExe --version }) -join '').Trim()
    if (-not ($version -match '^v([0-9]+)\.' -and [int]$Matches[1] -ge 22)) {
        Die "The skills' helpers need Node.js 22 or later, and $nodeExe is $(if ($version) { $version } else { 'not working' }) (winget install OpenJS.NodeJS.LTS)."
    }
    $describe = & $nodeExe (Join-Path $Root 'agent-skills\bin\subspace_token.mjs') --describe
    if ($LASTEXITCODE -ne 0) { Die 'Check the local agent configuration.' }
    try { $settings = ($describe -join '') | ConvertFrom-Json } catch { $settings = $null }
    if (-not $settings -or $settings.hosted -isnot [bool] -or -not $settings.mcp_url) {
        Die "The token helper described this computer's settings in a form this installer does not know: $describe"
    }
    $hosted = $settings.hosted
    $mcp = [string]$settings.mcp_url
    if (-not $hosted) {
        Get-TargetEnv | Out-Null
        if (-not (Test-Path (Join-Path $State 'summary.env'))) { Die 'Install the fleet first.' }
    }
    $bin = Join-Path $SubspaceHome 'bin'
    $agentsEnv = Join-Path $SubspaceHome 'agents.env'
    if (-not $person -and (Test-Path $agentsEnv)) { $person = (Read-Env $agentsEnv).SUBSPACE_HUMAN_NAME }
    if (-not $person) { $person = (Read-Env (Join-Path $State 'summary.env')).SUBSPACE_ADMIN_ACCOUNT }
    if ($hosted -and -not $person) { Die 'Pass --name for the person these agents act for.' }
    New-Item -ItemType Directory -Force -Path $bin | Out-Null
    Copy-Item -Force (Join-Path $Root 'agent-skills\bin\*.mjs') $bin
    [IO.File]::WriteAllText($agentsEnv, "SUBSPACE_TARGET=$Target`nSUBSPACE_HUMAN_NAME=$person`n")
    Say "Local agents will sign in as you and mark their messages 'on behalf of $person (<model>)'."
    $token = (Join-Path $bin 'subspace_token.mjs') -replace '\\', '/'
    # Every agent runs the helper as a local MCP server that forwards to the API with a fresh token. The
    # registration pins the MCP URL, so the helper refuses to send a token after agent.json moves to another API.
    $server = @($token, '--mcp-stdio', '--mcp-endpoint', $mcp)
    foreach ($agent in $agents) {
        $dest = switch ($agent) {
            'claude' { Join-Path $HOME '.claude\skills' }
            # Claude Desktop has no skills folder; the MCP server's instructions carry the essential rules.
            'claude-desktop' { '' }
            'codex' { if ($env:CODEX_HOME) { Join-Path $env:CODEX_HOME 'skills' } else { Join-Path $HOME '.codex\skills' } }
            'opencode' { Join-Path $HOME '.config\opencode\skills' }
            default { Die "Unknown agent $agent (use claude, claude-desktop, codex or opencode)." }
        }
        # The plugin brings the same skills, so a copy here would show each of them twice.
        $plugin = $agent -in 'claude', 'codex' -and (Test-SubspacePlugin $agent)
        $registered = $true
        if ($dest) {
            foreach ($skill in 'subspace-irc', 'subspace-evidence', 'subspace-tracker') { Remove-Item -Recurse -Force (Join-Path $dest $skill) -ErrorAction SilentlyContinue }
            if (-not $plugin) {
                New-Item -ItemType Directory -Force -Path $dest | Out-Null
                Copy-Item -Recurse (Join-Path $Root 'agent-skills\skills\subspace-irc') $dest
                Copy-Item -Recurse (Join-Path $Root 'agent-skills\skills\subspace-evidence') $dest
                Copy-Item -Recurse (Join-Path $Root "agent-skills\$agent\subspace-tracker") $dest
            }
        }
        switch ($agent) {
            'claude' {
                if ($plugin) {
                    # The plugin runs its own server, which reads the settings this command saves.
                    Invoke-Quiet { & claude mcp remove --scope user subspace } | Out-Null
                } elseif (Get-Command claude -ErrorAction SilentlyContinue) {
                    $json = [ordered]@{ type = 'stdio'; command = $nodeExe; args = $server } | ConvertTo-Json -Compress
                    # Windows PowerShell 5.1 (and .cmd shims) drop unescaped double quotes from native
                    # arguments, so find the form that works under a scratch name before replacing the
                    # existing entry: as is, or escaped as the Microsoft C runtime expects.
                    $working = $null
                    $escaped = $json -replace '(\\*)"', '$1$1\"'
                    foreach ($form in @($json, $escaped, ('"' + $escaped + '"'))) {
                        Invoke-Quiet { & claude mcp remove --scope user subspace-setup-check } | Out-Null
                        Invoke-Quiet { & claude mcp add-json --scope user subspace-setup-check $form } | Out-Null
                        if ($LASTEXITCODE -eq 0) { $working = $form; break }
                    }
                    Invoke-Quiet { & claude mcp remove --scope user subspace-setup-check } | Out-Null
                    if ($working) {
                        # Removing fails harmlessly when there is no entry yet.
                        Invoke-Quiet { & claude mcp remove --scope user subspace } | Out-Null
                        Invoke-Quiet { & claude mcp add-json --scope user subspace $working } | Out-Null
                    }
                    if (-not $working -or $LASTEXITCODE -ne 0) {
                        Write-Warning 'Could not add the Subspace MCP server to Claude Code; any earlier entry is unchanged. Add it with:'
                        Note "claude mcp add-json --scope user subspace '$json'"
                        $script:SkillsFailed = $true
                    }
                }
            }
            'claude-desktop' {
                # Claude Desktop starts only local servers, so it runs the stdio helper.
                $file = Join-Path $desktopDir 'claude_desktop_config.json'
                try {
                    # ReadAllText reads UTF-8 without a byte order mark, as Claude Desktop writes it.
                    $config = if (Test-Path -LiteralPath $file) { [IO.File]::ReadAllText($file) | ConvertFrom-Json } else { [pscustomobject]@{} }
                    if ($config -isnot [Management.Automation.PSCustomObject]) { throw 'claude_desktop_config.json is not a JSON object.' }
                    if (-not $config.PSObject.Properties['mcpServers']) { $config | Add-Member mcpServers ([pscustomobject]@{}) }
                    if ($config.mcpServers -isnot [Management.Automation.PSCustomObject]) { throw 'mcpServers is not a JSON object.' }
                    $config.mcpServers | Add-Member -Force subspace ([pscustomobject][ordered]@{
                        command = $nodeExe; args = $server })
                    Update-AgentConfig $file ($config | ConvertTo-Json -Depth 32)
                    Say 'Registered Subspace in Claude Desktop. Quit and reopen Claude Desktop to load it.'
                } catch {
                    Note 'Could not edit claude_desktop_config.json. Add mcpServers.subspace by hand; see agent-skills\README.md.'
                }
            }
            'codex' {
                if (Get-Command codex -ErrorAction SilentlyContinue) {
                    # Removing fails harmlessly when there is no entry yet.
                    Invoke-Quiet { & codex mcp remove subspace } | Out-Null
                    Invoke-Quiet { & codex mcp add subspace -- $nodeExe @server } | Out-Null
                    if ($LASTEXITCODE -ne 0) {
                        Write-Warning 'Could not add the Subspace MCP server to Codex. See agent-skills\README.md.'
                        $script:SkillsFailed = $true
                        $registered = $false
                    }
                }
            }
            'opencode' {
                $file = Join-Path $HOME '.config\opencode\opencode.json'
                try {
                    $config = if (Test-Path $file) { Get-Content $file -Raw | ConvertFrom-Json } else { [pscustomobject]@{ '$schema' = 'https://opencode.ai/config.json' } }
                    if (-not ($config.PSObject.Properties.Name -contains 'mcp')) { $config | Add-Member mcp ([pscustomobject]@{}) }
                    $config.mcp | Add-Member -Force subspace ([pscustomobject][ordered]@{
                        type = 'local'; command = @(@($nodeExe) + $server); enabled = $true })
                    # Opt-in only: OpenCode 2.5.0 added experimental.mcp_apps; an older OpenCode may refuse a setting it does not know.
                    $appsNote = ''
                    if ($openCodeMcpApps) {
                        $version = if (Get-Command opencode -ErrorAction SilentlyContinue) { (@(Invoke-Quiet { & opencode --version }) -join ' ') } else { '' }
                        if ($version -match '([0-9]+)\.([0-9]+)\.([0-9]+)' -and [version]$Matches[0] -lt [version]'2.5.0') {
                            $appsNote = "OpenCode $($Matches[0]) has no MCP Apps setting (it needs 2.5.0 or later), so it was left off."
                        } else {
                            if (-not $config.PSObject.Properties['experimental']) { $config | Add-Member experimental ([pscustomobject]@{}) }
                            $config.experimental | Add-Member -Force mcp_apps $true
                            $appsNote = "Turned on OpenCode's experimental MCP Apps views (experimental.mcp_apps) for its desktop app."
                        }
                    }
                    Update-AgentConfig $file ($config | ConvertTo-Json -Depth 12)
                    if ($appsNote) { Note $appsNote }
                } catch { Note "Could not edit opencode.json (comments?). Add mcp.subspace by hand; see agent-skills\README.md." }
            }
        }
        if ($plugin -and $agent -eq 'claude') {
            Say 'Claude Code has the subspace plugin, which brings the Subspace skills and MCP server.'
            Note "The plugin's server uses the plugin's API address when one is set: leave it blank, or set it to $($mcp -replace '/mcp$', '')."
        } elseif ($plugin) {
            Say "Codex has the subspace plugin, which brings the Subspace skills.$(if ($registered) { ' The MCP server is registered with codex mcp, which offers all of its tools.' })"
        } elseif ($dest) { Say "Installed the Subspace skills for $agent in $dest." }
    }
    switch ($settings.sign_in) {
        'pairing' { Note "Complete device pairing in Subspace Desktop, then check: node `"$token`" --me" }
        'workos' { Note "Sign in once: node `"$token`" --login" }
        'entra' { Note "Check your sign-in: node `"$token`" --me (it names the az login command if the Azure CLI needs one)" }
        'dev' {
            if ($hosted) { Note "Check your sign-in: node `"$token`" --me" }
            else { Note "Keep the tunnel running: .\install.ps1 tunnel --target $Target --background" }
        }
    }
    if ($SkillsFailed) { Die 'The skills are installed, but an MCP registration failed (see the warnings above).' }
}

function Invoke-Providers {
    if ($Passthrough.Count -lt 2 -or $Passthrough[0] -ne 'login') {
        Invoke-WithTargetSshConfig { param($Config) Invoke-Vm @('sudo', '-n', 'subspace-setup', 'providers', 'status') -Config $Config } | Out-Null
        return
    }
    $provider = $Passthrough[1]
    if ($provider -notmatch '^[a-z-]+$') { Die 'Unknown provider.' }
    $port = switch ($provider) { 'claude' { '54545' } 'codex' { '1455' } default { '' } }
    if ($port) { Say "Forwarding port $port so the $provider login can finish in your browser." }
    exit (Invoke-WithTargetSshConfig {
        param($Config)
        Invoke-Vm @('sudo', 'subspace-setup', 'providers', 'login', $provider) -Tty -Forward $port -Config $Config
    })
}

function Invoke-WithTargetSshConfig([scriptblock]$Body) {
    $scratch = Join-Path ([IO.Path]::GetTempPath()) "subspace-ssh-$([Guid]::NewGuid().ToString('N'))"
    New-Item -ItemType Directory -Path $scratch | Out-Null
    try {
        Protect-File $scratch
        $config = Join-Path $scratch 'ssh_config'
        Update-SshConfig $config
        & $Body $config
    } finally { Remove-Item -LiteralPath $scratch -Recurse -Force -ErrorAction SilentlyContinue }
}

switch ($Command) {
    'install' { Invoke-Install }
    'providers' { Invoke-Providers }
    'skills' { Invoke-Skills }
    'irc-server' { Invoke-IrcServer }
    'tunnel' {
        $start = { Invoke-WithTargetSshConfig { param($Config) Start-Tunnel $Config } }
        if ($Background) { Invoke-Locked -Names @($Target) -Body $start } else { & $start }
    }
    'desktop' {
        if ($StandaloneAgentsView) { Write-AgentsViewConfig; exit 0 }
        Invoke-RoutedLocked $false $false {
            param($Route)
            Get-TargetEnv | Out-Null
            $summary = Read-Env (Join-Path $State 'summary.env')
            if ($AgentsViewUrl) {
                if (-not $summary.SUBSPACE_FLEET_SLUG) { Die 'No fleet summary yet; run the install first.' }
                Write-AgentsViewConfig
            }
            Update-SshConfig
            if ($summary.SUBSPACE_STARGATE_API -eq '1' -and (Invoke-Vm @('true')) -eq 0) {
                Save-Private (Join-Path $State 'stargate-api.token') @('sudo', '-n', 'subspace-setup', 'stargate-token')
            }
            Commit-IrcRoute $Route 'desktop'
            Write-DesktopConfig $Route
        }
    }
    'ssh' {
        # SSH options go before the host and a command after it: .\install.ps1 ssh uptime. PowerShell drops a
        # '--' typed at its prompt, so the command starts at the first word that is neither an option nor the
        # value of an ssh option that takes one; a '--' that does arrive (pwsh -File) also ends the options.
        $options = New-Object System.Collections.Generic.List[string]
        $command = New-Object System.Collections.Generic.List[string]
        for ($n = 0; $n -lt $Passthrough.Count; $n++) {
            $word = [string]$Passthrough[$n]
            if ($word -eq '--') {
                if ($n + 1 -lt $Passthrough.Count) { $command.AddRange([string[]]@($Passthrough)[($n + 1)..($Passthrough.Count - 1)]) }
                break
            }
            if (-not $word.StartsWith('-')) { $command.AddRange([string[]]@($Passthrough)[$n..($Passthrough.Count - 1)]); break }
            $options.Add($word)
            if ($word -cmatch '^-[BbcDEeFIiJLlmOoPpQRSWw]$' -and $n + 1 -lt $Passthrough.Count) { $n++; $options.Add([string]$Passthrough[$n]) }
        }
        Invoke-WithTargetSshConfig { param($Config) & ssh.exe -F $Config @options subspace-target @command; exit $LASTEXITCODE }
    }
    'audit' { exit (Invoke-WithTargetSshConfig { param($Config) Invoke-Vm @('sudo', '-n', 'subspace-setup', 'audit') -Config $Config }) }
    'status' {
        Get-Content (Join-Path $State 'target.env')
        Invoke-WithTargetSshConfig { param($Config) Invoke-Vm @('sudo', '-n', 'subspace-setup', 'status') -Config $Config } | Out-Null
    }
    { $_ -in @('stop', 'start') } {
        Invoke-Locked -Names @($Target) -Body {
            $t = Get-TargetEnv
            if ($t.KIND -ne 'multipass') { Die 'Only local VMs can be stopped or started here.' }
            & multipass $Command $t.VM
        }
    }
    'destroy' {
        Invoke-Locked -Names @($Target) -Body {
            $t = Get-TargetEnv
            if ($t.KIND -ne 'multipass') { Die 'Delete remote VMs with your cloud provider. This only removes local VMs.' }
            if (-not (Test-Interactive)) { Die 'destroy asks for confirmation; run it in a terminal.' }
            if ((Read-Host "Type the VM name ($($t.VM)) to delete it and its saved credentials") -ne $t.VM) { Die 'Not deleted.' }
            & multipass delete --purge $t.VM
            Remove-Item -Recurse -Force $State
            Say "Deleted $($t.VM)."
        }
    }
}
