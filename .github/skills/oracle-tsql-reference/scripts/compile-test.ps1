<#
.SYNOPSIS
Compile converted T-SQL in a disposable SQL Server container.

.DESCRIPTION
Runs on Windows PowerShell 5.1 and PowerShell 7 (Windows, macOS, Linux). Bash twin: compile-test.sh.
Rules: ../references/target-platforms.md#compile-test

Files are relative to -OutDir (default tsql-output) and run in the order given; the run stops at the first
failing file. The container publishes no ports; sqlcmd runs inside it. It is removed at the end unless -Keep.
Exit codes: 0 all files compiled, 1 a file failed, 2 Docker or container problem, 3 usage error.

.EXAMPLE
.\.github\skills\oracle-tsql-reference\scripts\compile-test.ps1 -Image mcr.microsoft.com/mssql/server:2025-latest -CompatibilityLevel 170 -Collation Latin1_General_100_BIN2 deploy_all.sql

.EXAMPLE
powershell -NoProfile -ExecutionPolicy Bypass -File .github\skills\oracle-tsql-reference\scripts\compile-test.ps1 -Image mcr.microsoft.com/mssql/server:2022-latest -CompatibilityLevel 160 01_tables.sql 02_procs.sql
#>
[CmdletBinding(PositionalBinding = $false)]
param(
    [string]$Image,
    [int]$CompatibilityLevel,
    [string]$Collation = 'SQL_Latin1_General_CP1_CI_AS',
    [switch]$ReadCommittedSnapshot,
    [string]$OutDir = 'tsql-output',
    [string]$Database = 'MigrationCompileTest',
    [int]$TimeoutSeconds = 300,
    [switch]$Keep,
    [Parameter(ValueFromRemainingArguments = $true)][string[]]$Files
)

$ErrorActionPreference = 'Continue'
$PSNativeCommandUseErrorActionPreference = $false

function Exit-Usage([string]$Message) {
    Write-Host 'Usage: compile-test.ps1 -Image IMAGE -CompatibilityLevel LEVEL [-Collation NAME] [-ReadCommittedSnapshot]'
    Write-Host '                        [-OutDir DIR] [-Database NAME] [-TimeoutSeconds N] [-Keep] FILE...'
    Write-Host "Error: $Message"
    exit 3
}

function Exit-Fail([int]$Code, [string]$Message) {
    Write-Host "ERROR: $Message"
    exit $Code
}

if (-not $Image) { Exit-Usage '-Image is required' }
if (@(100, 110, 120, 130, 140, 150, 160, 170) -notcontains $CompatibilityLevel) { Exit-Usage '-CompatibilityLevel must be 100-170 in steps of 10' }
if ($Collation -notmatch '^[A-Za-z0-9_]+$') { Exit-Usage '-Collation must be a collation name' }
if ($Database -notmatch '^[A-Za-z0-9_]+$') { Exit-Usage '-Database must contain only letters, digits and _' }
if ($TimeoutSeconds -lt 10) { Exit-Usage '-TimeoutSeconds must be 10 or more' }
if (-not $Files -or $Files.Count -eq 0) { Exit-Usage 'give at least one file' }
if (-not (Test-Path -LiteralPath $OutDir -PathType Container)) { Exit-Usage "output folder not found: $OutDir" }
foreach ($f in $Files) {
    if (-not (Test-Path -LiteralPath (Join-Path $OutDir $f) -PathType Leaf)) { Exit-Usage "file not found: $(Join-Path $OutDir $f)" }
}

if (-not (Get-Command docker -ErrorAction SilentlyContinue)) {
    Exit-Fail 2 "Docker CLI not found. Install Docker Desktop, or record 'not compiled: Docker not available' in the report."
}
& docker info 2>&1 | Out-Null
if ($LASTEXITCODE -ne 0) { Exit-Fail 2 "Docker isn't running. Start Docker Desktop and try again." }

$Name = "o2t-compile-$([DateTimeOffset]::UtcNow.ToUnixTimeSeconds())-$PID"
$Password = 'Ot9_' + [guid]::NewGuid().ToString('N').Substring(0, 24)
$Sqlcmd = $null
$TrustArgs = @()

function Invoke-Sql([string]$Query, [string]$Db, [switch]$Quiet) {
    $sqlArgs = @('exec', $Name, $Sqlcmd, '-S', 'localhost', '-U', 'sa') + $TrustArgs + @('-b', '-h', '-1', '-W')
    if ($Db) { $sqlArgs += @('-d', $Db) }
    # One line: Windows PowerShell 5.1 can mangle multi-line native arguments
    $sqlArgs += @('-Q', (($Query -split '\r?\n') -join ' '))
    if ($Quiet) { & docker @sqlArgs 2>&1 | Out-Null } else { & docker @sqlArgs 2>&1 | ForEach-Object { "$_" } }
}

$result = 'FAIL'
try {
    Write-Host "Starting $Image as $Name ..."
    # SQL Server images are amd64 only; Apple silicon runs them under emulation, which Microsoft doesn't support
    & docker run -d --platform linux/amd64 --name $Name -e ACCEPT_EULA=Y -e "MSSQL_SA_PASSWORD=$Password" -e "SQLCMDPASSWORD=$Password" $Image | Out-Null
    if ($LASTEXITCODE -ne 0) { Exit-Fail 2 "Couldn't start $Image. Check the image name and your network." }

    foreach ($candidate in @('/opt/mssql-tools18/bin/sqlcmd', '/opt/mssql-tools/bin/sqlcmd')) {
        & docker exec $Name test -x $candidate 2>&1 | Out-Null
        if ($LASTEXITCODE -eq 0) {
            $Sqlcmd = $candidate
            if ($candidate -like '*tools18*') { $TrustArgs = @('-C') }
            break
        }
    }
    if (-not $Sqlcmd) { Exit-Fail 2 "No sqlcmd found in $Image." }

    Write-Host "Waiting for SQL Server (up to ${TimeoutSeconds}s) ..."
    $timer = [Diagnostics.Stopwatch]::StartNew()
    while ($true) {
        Invoke-Sql -Query 'SET NOCOUNT ON; SELECT 1' -Quiet
        if ($LASTEXITCODE -eq 0) { break }
        $running = & docker inspect -f '{{.State.Running}}' $Name 2>$null
        if ("$running".Trim() -ne 'true') {
            & docker logs --tail 30 $Name 2>&1 | ForEach-Object { "$_" } | Out-Host
            Exit-Fail 2 'The container stopped. See the log above.'
        }
        if ($timer.Elapsed.TotalSeconds -ge $TimeoutSeconds) {
            & docker logs --tail 30 $Name 2>&1 | ForEach-Object { "$_" } | Out-Host
            Exit-Fail 2 "SQL Server wasn't ready after ${TimeoutSeconds}s."
        }
        Start-Sleep -Seconds 3
    }

    $server = (Invoke-Sql -Query "SET NOCOUNT ON; SELECT CONCAT(CAST(SERVERPROPERTY('ProductVersion') AS NVARCHAR(128)), ' ', CAST(SERVERPROPERTY('ProductLevel') AS NVARCHAR(128)), ' ', CAST(SERVERPROPERTY('ProductUpdateLevel') AS NVARCHAR(128)), ' ', CAST(SERVERPROPERTY('Edition') AS NVARCHAR(128)))") -join ' '
    $server = ($server -replace '\s+', ' ').Trim()

    Invoke-Sql -Query "CREATE DATABASE [$Database] COLLATE $Collation; ALTER DATABASE [$Database] SET COMPATIBILITY_LEVEL = $CompatibilityLevel;" | Out-Host
    if ($LASTEXITCODE -ne 0) {
        Exit-Fail 2 "Couldn't create the test database with collation $Collation and compatibility level $CompatibilityLevel. The image may not support that level."
    }
    if ($ReadCommittedSnapshot) {
        Invoke-Sql -Query "ALTER DATABASE [$Database] SET READ_COMMITTED_SNAPSHOT ON;" | Out-Host
        if ($LASTEXITCODE -ne 0) { Exit-Fail 2 "Couldn't turn on READ_COMMITTED_SNAPSHOT." }
    }

    $source = (Resolve-Path -LiteralPath $OutDir).ProviderPath
    & docker cp $source "${Name}:/tmp/tsql" 2>&1 | Out-Null
    if ($LASTEXITCODE -ne 0) { Exit-Fail 2 "Couldn't copy $OutDir into the container." }

    $result = 'PASS'
    $status = @()
    foreach ($f in $Files) {
        $containerPath = '/tmp/tsql/' + ($f -replace '\\', '/')
        if ($result -eq 'FAIL') { $status += "SKIP  $f"; continue }
        Write-Host ''
        Write-Host "=== $f"
        $fileArgs = @('exec', '-w', '/tmp/tsql', $Name, $Sqlcmd, '-S', 'localhost', '-U', 'sa') + $TrustArgs +
            @('-d', $Database, '-b', '-I', '-f', '65001', '-v', 'OutDir=/tmp/tsql', '-i', $containerPath)
        & docker @fileArgs 2>&1 | ForEach-Object { "$_" } | Out-Host
        $rc = $LASTEXITCODE
        if ($rc -eq 0) { $status += "PASS  $f" } else { $status += "FAIL  $f (sqlcmd exit code $rc)"; $result = 'FAIL' }
    }

    $rcsi = if ($ReadCommittedSnapshot) { 'ON' } else { 'OFF' }
    Write-Host ''
    Write-Host '==== Compile test summary'
    Write-Host "Result:    $result"
    Write-Host "Image:     $Image"
    Write-Host "Server:    $server"
    Write-Host "Database:  $Database, compatibility level $CompatibilityLevel, collation $Collation, READ_COMMITTED_SNAPSHOT $rcsi"
    Write-Host 'Files:'
    $status | ForEach-Object { Write-Host "  $_" }
    Write-Host ''
    Write-Host 'Object counts (schema | type | count):'
    $countSql = @'
SET NOCOUNT ON;
SELECT CONCAT(s.name COLLATE DATABASE_DEFAULT, ' | ', o.type_desc COLLATE DATABASE_DEFAULT, ' | ', COUNT(*))
FROM sys.objects AS o JOIN sys.schemas AS s ON s.schema_id = o.schema_id
WHERE o.is_ms_shipped = 0
GROUP BY s.name, o.type_desc
UNION ALL
SELECT CONCAT(s.name COLLATE DATABASE_DEFAULT, ' | INDEX (not PK or UNIQUE constraint) | ', COUNT(*))
FROM sys.indexes AS i JOIN sys.objects AS o ON o.object_id = i.object_id JOIN sys.schemas AS s ON s.schema_id = o.schema_id
WHERE o.is_ms_shipped = 0 AND i.name IS NOT NULL AND i.is_primary_key = 0 AND i.is_unique_constraint = 0
GROUP BY s.name
ORDER BY 1;
'@
    Invoke-Sql -Query $countSql -Db $Database | ForEach-Object { Write-Host "  $_" }
    Write-Host ''
    Write-Host "Unresolved references (compiled through deferred name resolution, but the object doesn't exist):"
    $refSql = @'
SET NOCOUNT ON;
SELECT CONCAT(OBJECT_SCHEMA_NAME(d.referencing_id) COLLATE DATABASE_DEFAULT, '.', OBJECT_NAME(d.referencing_id) COLLATE DATABASE_DEFAULT, ' -> ',
              COALESCE(d.referenced_server_name COLLATE DATABASE_DEFAULT + '.', ''), COALESCE(d.referenced_database_name COLLATE DATABASE_DEFAULT + '.', ''),
              COALESCE(d.referenced_schema_name COLLATE DATABASE_DEFAULT + '.', ''), d.referenced_entity_name COLLATE DATABASE_DEFAULT)
FROM sys.sql_expression_dependencies AS d
WHERE d.referenced_id IS NULL AND d.is_ambiguous = 0 AND d.referenced_class = 1
  AND d.referenced_entity_name NOT LIKE '#%'
ORDER BY 1;
IF @@ROWCOUNT = 0 PRINT 'none';
'@
    Invoke-Sql -Query $refSql -Db $Database | ForEach-Object { Write-Host "  $_" }
}
finally {
    if ($Keep) {
        Write-Host "Container kept: $Name (remove it with: docker rm -f $Name)"
    }
    else {
        & docker rm -f $Name 2>&1 | Out-Null
    }
}

if ($result -eq 'PASS') { exit 0 } else { exit 1 }
