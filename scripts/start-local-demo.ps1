$ErrorActionPreference = 'Stop'
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
& node (Join-Path $scriptDir 'start-local-demo.cjs') @args
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
