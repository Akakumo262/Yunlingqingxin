$ErrorActionPreference = 'Stop'
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
& node (Join-Path $scriptDir 'stop-local-demo.cjs') @args
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
