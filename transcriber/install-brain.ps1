<#
.SYNOPSIS
  Installs the Milieu transcriber for the current Windows user. No administrator rights needed.

.DESCRIPTION
  Run it from the folder it came in, next to the MilieuTranscriber program files:

    powershell -NoProfile -ExecutionPolicy Bypass -File .\install-brain.ps1

  It puts everything under %USERPROFILE%\MilieuTranscriber:
    app\      the transcriber, and its config file transcriber.json
    whisper\  whisper.cpp's Windows build (whisper-cli.exe)
    models\   the Whisper model
    ffmpeg\   ffmpeg's static Windows build
    dotnet\   .NET, only if the program came as a .dll rather than one .exe
    data\     the saved bot secret (encrypted for this user), temporary audio, Claude's empty working folder
    logs\     one log file a day, kept two weeks

  Every download is pinned to an exact version and checked against the hash written below before it is used.
  Then it asks for the bot's secret (nothing shows as you type), checks that everything works, and registers a
  scheduled task that starts the transcriber when you sign in and starts it again if it stops.

  Running it again updates the program and keeps your config, secret and logs.

.PARAMETER BotUrl
  The bot's public https address. Used only when the config file is first written.

.PARAMETER Model
  The Whisper model: base (the default) or base-q5_1 (smaller and lighter on memory, slightly less accurate).

.PARAMETER ResetConfig
  Write transcriber.json afresh, replacing the one there.

.PARAMETER Uninstall
  Remove the scheduled task and the whole MilieuTranscriber folder.
#>
[CmdletBinding()]
param(
    [string]$BotUrl = 'https://milieu-discord-production.up.railway.app',
    [ValidateSet('base', 'base-q5_1')]
    [string]$Model = 'base',
    [switch]$ResetConfig,
    [switch]$Uninstall
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'   # Invoke-WebRequest is many times faster without its progress bar
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

$Home_ = Join-Path $env:USERPROFILE 'MilieuTranscriber'
$TaskName = 'Milieu Transcriber'

# ---------------------------------------------------------------------------------------------------------------
# Pinned downloads. Each hash was copied from the release page named beside it on 2026-12-14. If a download does
# not match, the installer stops and changes nothing; compare the hash with that page before editing it here.
# ---------------------------------------------------------------------------------------------------------------
$Pins = @{
    # whisper.cpp's Windows CPU build. v1.9.5 (6 Oct 2026) has only source archives; b5454 is the binary build
    # published the same day. https://github.com/ggml-org/whisper.cpp/releases/tag/b5454
    Whisper = @{
        Url       = 'https://github.com/ggml-org/whisper.cpp/releases/download/b5454/whisper-bin-x64.zip'
        Algorithm = 'SHA256'
        Hash      = '6ba69e3482d7826214f90a6a9c84ca07782aec1e1d0c6a7c30c994fd5d816ccb'
    }
    # The multilingual models, from the whisper.cpp model repository, pinned to commit 5359861c.
    # https://huggingface.co/ggerganov/whisper.cpp/blob/main/ggml-base.bin
    'base' = @{
        Url       = 'https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-base.bin'
        Algorithm = 'SHA256'
        Hash      = '60ed5bc3dd14eea856493d334349b405782ddcaf0028d4b5df4088345fba2efe'
        File      = 'ggml-base.bin'
    }
    # https://huggingface.co/ggerganov/whisper.cpp/blob/main/ggml-base-q5_1.bin
    'base-q5_1' = @{
        Url       = 'https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-base-q5_1.bin'
        Algorithm = 'SHA256'
        Hash      = '422f1ae452ade6f30a004d7e5c6a43195e4433bc370bf23fac9cc591f01a8898'
        File      = 'ggml-base-q5_1.bin'
    }
    # ffmpeg 9.0.2, the "essentials" static build by gyan.dev, one of the Windows builds ffmpeg.org links to.
    # https://github.com/GyanD/codexffmpeg/releases/tag/9.0.2
    Ffmpeg = @{
        Url       = 'https://github.com/GyanD/codexffmpeg/releases/download/9.0.2/ffmpeg-9.0.2-essentials_build.zip'
        Algorithm = 'SHA256'
        Hash      = '60f467265b1e312373dbcd92200c2618a74850f98d3d078e94296bb3fa2047ba'
    }
    # The .NET 10.0.16 runtime, only for the .dll form of the program. Microsoft publishes SHA-512 hashes, so this
    # one is SHA-512. https://builds.dotnet.microsoft.com/dotnet/release-metadata/10.0/releases.json
    Dotnet = @{
        Url       = 'https://builds.dotnet.microsoft.com/dotnet/Runtime/10.0.16/dotnet-runtime-10.0.16-win-x64.zip'
        Algorithm = 'SHA512'
        Hash      = '49d59abed15d08c1369a9b8b4441dc472ef95a915d38c0c1090d0b2d6b5fa9e430cf4e6a410629afeab54dac4b3b0d102ebcdc07ae3930f5954dcf8fe0c30858'
    }
}

function Say([string]$Text) { Write-Host ('  ' + $Text) }
function Step([string]$Text) { Write-Host ''; Write-Host $Text -ForegroundColor Cyan }

function Get-Pinned {
    param([hashtable]$Pin, [string]$Destination)
    if ($Pin.Hash -notmatch '^[0-9a-f]{64,128}$') {
        throw ('No hash is pinned for {0}. Fill it in at the top of install-brain.ps1 before running it.' -f $Pin.Url)
    }
    if (Test-Path -LiteralPath $Destination) {
        $have = (Get-FileHash -LiteralPath $Destination -Algorithm $Pin.Algorithm).Hash.ToLowerInvariant()
        if ($have -eq $Pin.Hash) { Say ('Already downloaded and checked: {0}' -f (Split-Path $Destination -Leaf)); return }
        Remove-Item -LiteralPath $Destination -Force
    }
    $partial = $Destination + '.part'
    Say ('Downloading {0}' -f $Pin.Url)
    Invoke-WebRequest -Uri $Pin.Url -OutFile $partial -UseBasicParsing
    $got = (Get-FileHash -LiteralPath $partial -Algorithm $Pin.Algorithm).Hash.ToLowerInvariant()
    if ($got -ne $Pin.Hash) {
        Remove-Item -LiteralPath $partial -Force
        throw ('{0} did not match its pinned {1} hash, so it was deleted and nothing was installed. Expected {2}, got {3}.' -f $Pin.Url, $Pin.Algorithm, $Pin.Hash, $got)
    }
    Move-Item -LiteralPath $partial -Destination $Destination -Force
    Say ('Checked {0} ({1}).' -f (Split-Path $Destination -Leaf), $Pin.Algorithm)
}

function Expand-Fresh {
    param([string]$Zip, [string]$Folder)
    if (Test-Path -LiteralPath $Folder) { Remove-Item -LiteralPath $Folder -Recurse -Force }
    Expand-Archive -LiteralPath $Zip -DestinationPath $Folder -Force
}

function Find-One {
    param([string]$Folder, [string]$Name)
    $found = Get-ChildItem -LiteralPath $Folder -Recurse -File -Filter $Name | Select-Object -First 1
    if (-not $found) { throw ('{0} was not found in {1} after unpacking.' -f $Name, $Folder) }
    return $found.FullName
}

# ---------------------------------------------------------------------------------------------------------------
if ($Uninstall) {
    Step 'Removing the Milieu transcriber'
    if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
        Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
        Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
        Say 'Scheduled task removed.'
    }
    Get-Process -Name 'MilieuTranscriber' -ErrorAction SilentlyContinue | Stop-Process -Force
    if (Test-Path -LiteralPath $Home_) { Remove-Item -LiteralPath $Home_ -Recurse -Force; Say ('Deleted {0}.' -f $Home_) }
    Say 'Done.'
    return
}

$source = $PSScriptRoot
$hasDll = Test-Path -LiteralPath (Join-Path $source 'MilieuTranscriber.dll')
$hasExe = Test-Path -LiteralPath (Join-Path $source 'MilieuTranscriber.exe')
if (-not ($hasDll -or $hasExe)) {
    throw ('The MilieuTranscriber program files are not next to this script in {0}. Unzip the whole download and run the script from there.' -f $source)
}
# A .dll means a build that needs .NET; a lone .exe is the single-file build that carries its own.
$needsDotnet = $hasDll

$dirs = @{}
foreach ($name in 'app', 'whisper', 'models', 'ffmpeg', 'dotnet', 'data', 'logs', 'downloads') { $dirs[$name] = Join-Path $Home_ $name }
foreach ($name in 'app', 'models', 'data', 'logs', 'downloads') { New-Item -ItemType Directory -Force -Path $dirs[$name] | Out-Null }

Step 'Stopping the transcriber if it is running'
if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) { Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue }
Get-Process -Name 'MilieuTranscriber' -ErrorAction SilentlyContinue | Stop-Process -Force
Start-Sleep -Seconds 1

Step 'Downloading the tools (pinned versions, hash-checked)'
$whisperZip = Join-Path $dirs.downloads 'whisper-bin-x64-b5454.zip'
Get-Pinned -Pin $Pins.Whisper -Destination $whisperZip
$ffmpegZip = Join-Path $dirs.downloads 'ffmpeg-9.0.2-essentials_build.zip'
Get-Pinned -Pin $Pins.Ffmpeg -Destination $ffmpegZip
$modelPin = $Pins[$Model]
$modelPath = Join-Path $dirs.models $modelPin.File
Get-Pinned -Pin $modelPin -Destination $modelPath
if ($needsDotnet) {
    $dotnetZip = Join-Path $dirs.downloads 'dotnet-runtime-10.0.16-win-x64.zip'
    Get-Pinned -Pin $Pins.Dotnet -Destination $dotnetZip
}

Step 'Unpacking'
Expand-Fresh -Zip $whisperZip -Folder $dirs.whisper
$whisperCli = Find-One -Folder $dirs.whisper -Name 'whisper-cli.exe'
Say ('whisper-cli: {0}' -f $whisperCli)
Expand-Fresh -Zip $ffmpegZip -Folder $dirs.ffmpeg
$ffmpeg = Find-One -Folder $dirs.ffmpeg -Name 'ffmpeg.exe'
Say ('ffmpeg: {0}' -f $ffmpeg)
if ($needsDotnet) {
    Expand-Fresh -Zip $dotnetZip -Folder $dirs.dotnet
    Say ('.NET: {0}' -f (Join-Path $dirs.dotnet 'dotnet.exe'))
}

Step 'Installing the program'
$keep = @('transcriber.json')
Get-ChildItem -LiteralPath $dirs.app -File | Where-Object { $keep -notcontains $_.Name } | Remove-Item -Force
Get-ChildItem -LiteralPath $source -File |
    Where-Object { $_.Name -ne 'install-brain.ps1' -and $keep -notcontains $_.Name } |
    Copy-Item -Destination $dirs.app -Force
Get-ChildItem -LiteralPath $Home_ -Recurse -File | Unblock-File

if ($needsDotnet) {
    $runExe = Join-Path $dirs.dotnet 'dotnet.exe'
    $runArgs = @((Join-Path $dirs.app 'MilieuTranscriber.dll'))
    $launcherLine = '"%~dp0dotnet\dotnet.exe" "%~dp0app\MilieuTranscriber.dll" %*'
} else {
    $runExe = Join-Path $dirs.app 'MilieuTranscriber.exe'
    $runArgs = @()
    $launcherLine = '"%~dp0app\MilieuTranscriber.exe" %*'
}
$launcher = Join-Path $Home_ 'MilieuTranscriber.cmd'
Set-Content -LiteralPath $launcher -Encoding ASCII -Value @('@echo off', $launcherLine)
Say ('To run it by hand: {0}' -f $launcher)

Step 'Writing the config'
$configPath = Join-Path $dirs.app 'transcriber.json'
if ((Test-Path -LiteralPath $configPath) -and -not $ResetConfig) {
    Say ('Kept your config: {0}' -f $configPath)
} else {
    $claude = Join-Path $env:USERPROFILE '.local\bin\claude.exe'
    if (-not (Test-Path -LiteralPath $claude)) {
        $found = Get-Command 'claude' -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($found) { $claude = $found.Source }
        else { Say ('Claude Code was not found. Set CLAUDE_PATH in {0} to where claude.exe is.' -f $configPath) }
    }
    $cores = [Environment]::ProcessorCount
    $threads = [Math]::Max(1, [Math]::Min(4, $cores - 1))
    $config = [ordered]@{
        BOT_API_URL           = $BotUrl
        FFMPEG_PATH           = $ffmpeg
        WHISPER_CLI_PATH      = $whisperCli
        WHISPER_MODEL_PATH    = $modelPath
        CLAUDE_PATH           = $claude
        CLAUDE_MODEL          = 'haiku'
        POLL_SECONDS          = 60
        WHISPER_THREADS       = $threads
        NOTE_TIMEOUT_SECONDS  = 600
        RECAP_TIMEOUT_SECONDS = 180
        DATA_DIR              = $dirs.data
        LOG_DIR               = $dirs.logs
    }
    Set-Content -LiteralPath $configPath -Encoding UTF8 -Value ($config | ConvertTo-Json)
    Say ('Wrote {0}' -f $configPath)
}

Step 'The bot secret'
$secretFile = Join-Path $dirs.data 'bot-secret.dpapi'
if (Test-Path -LiteralPath $secretFile) {
    Say 'A secret is already saved. To replace it, run the launcher with --set-secret.'
} else {
    Say 'Type or paste the TRANSCRIPT_API_TOKEN you set in the bot''s Railway variables. Nothing shows as you type.'
    & $launcher --set-secret
    if ($LASTEXITCODE -ne 0) { throw 'No secret was saved. Run the installer again, or the launcher with --set-secret.' }
}

Step 'Checking ffmpeg, Whisper, Claude Code and the bot'
& $launcher --check
if ($LASTEXITCODE -ne 0) {
    throw ('The check failed; the messages above say why. The log is in {0}. Fix it, then run the installer again.' -f $dirs.logs)
}

Step 'Registering the scheduled task'
# conhost --headless runs the console program with no window at all.
$conhost = Join-Path $env:WINDIR 'System32\conhost.exe'
$quoted = (@($runExe) + $runArgs) | ForEach-Object { '"' + $_ + '"' }
$action = New-ScheduledTaskAction -Execute $conhost -Argument ('--headless ' + ($quoted -join ' ')) -WorkingDirectory $dirs.app
$user = '{0}\{1}' -f $env:USERDOMAIN, $env:USERNAME
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
# Below-normal priority (7), no time limit, a restart a minute after a failure, and never a second copy.
$settings = New-ScheduledTaskSettingsSet -Priority 7 -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) `
    -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -DontStopOnIdleEnd -StartWhenAvailable
# Started at sign-in, and looked at every five minutes so it comes back whatever stopped it. If it is already
# running, the five-minute trigger does nothing.
$atLogOn = New-ScheduledTaskTrigger -AtLogOn -User $user
$every5 = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 5)
if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) { Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false }
try {
    Register-ScheduledTask -TaskName $TaskName -Action $action -Principal $principal -Settings $settings -Trigger @($atLogOn, $every5) `
        -Description 'Milieu transcriber: Whisper transcripts and Claude recaps for the Milieu bot.' | Out-Null
    Say 'Registered: starts at sign-in, and is checked every five minutes.'
} catch {
    # Some Windows editions allow a sign-in trigger only to administrators. The five-minute trigger alone still works.
    Register-ScheduledTask -TaskName $TaskName -Action $action -Principal $principal -Settings $settings -Trigger @($every5) `
        -Description 'Milieu transcriber: Whisper transcripts and Claude recaps for the Milieu bot.' | Out-Null
    Say 'Registered: checked every five minutes, so it starts within five minutes of signing in.'
}
Start-ScheduledTask -TaskName $TaskName
Say 'Started.'

Step 'Done'
Say ('Logs: {0}' -f $dirs.logs)
Say ('Config: {0}' -f $configPath)
Say ('Stop it: Stop-ScheduledTask -TaskName ''{0}''   Remove it: run this script with -Uninstall' -f $TaskName)
