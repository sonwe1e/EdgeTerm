param([Parameter(Mandatory)][string]$TrialDirectory, [string]$BrowserChannel = 'msedge')

$ErrorActionPreference = 'Stop'
$trialRoot = (Resolve-Path -LiteralPath $TrialDirectory).Path
$repo = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
$evidence = Join-Path $trialRoot 'submitted-tests'
if (Test-Path -LiteralPath $evidence) { throw "Choose a fresh trial directory: $evidence exists." }
[IO.Compression.ZipFile]::ExtractToDirectory((Join-Path $PSScriptRoot 'grading.zip'), $evidence)
$key = Get-Content (Join-Path $evidence 'blind-key.json') -Raw | ConvertFrom-Json -AsHashtable
$expected = Get-Content (Join-Path $evidence 'red-green.json') -Raw | ConvertFrom-Json -AsHashtable
$env:PERF_BROWSER = $BrowserChannel

Push-Location $repo
try {
    foreach ($label in $key.Keys) {
        $checkout = Join-Path $trialRoot "work/$($key[$label])"
        $dir = Join-Path $trialRoot "regression/$label"
        New-Item -Path $dir -ItemType Directory -Force | Out-Null
        git -C $checkout archive --format=zip "--output=$dir/source.zip" HEAD
        if ($LASTEXITCODE -ne 0) { throw "Cannot read $label base tree" }
        foreach ($phase in @('original', 'candidate')) {
            $tree = Join-Path $dir $phase
            [IO.Compression.ZipFile]::ExtractToDirectory("$dir/source.zip", $tree)
            git -C $tree init -q
            if ($LASTEXITCODE -ne 0) { throw "Cannot isolate $label $phase checkout" }
            $patch = Join-Path $evidence "$label.diff"
            if ((Get-Content -LiteralPath $patch -Raw).Trim()) {
                if ($phase -eq 'original') {
                    git -C $tree apply --ignore-space-change --whitespace=nowarn '--include=*.test.ts' $patch
                } else {
                    git -C $tree apply --ignore-space-change --whitespace=nowarn $patch
                }
                if ($LASTEXITCODE -ne 0) { throw "Cannot apply $label $phase patch" }
            }
            $checks = @(@{ Task = 'test'; File = 'src/filerBookmarks.test.ts'; Prefix = '' })
            if (Select-String -LiteralPath $patch -Pattern '^\+\+\+ b/src/test/filerBookmarks.browser.test.ts$' -Quiet) {
                $checks += @{ Task = 'test:browser'; File = 'src/test/filerBookmarks.browser.test.ts'; Prefix = 'browser-' }
            }
            foreach ($check in $checks) {
                $report = Join-Path $dir "$($check.Prefix)$phase.json"
                & ./dev.ps1 $check.Task --root $tree $check.File --reporter=json --outputFile $report
                if (!(Test-Path -LiteralPath $report)) { throw "Missing test result for $label $phase" }
                $suite = if ($check.Prefix) { 'browser' } else { 'unit' }
                $column = if ($phase -eq 'original') { 0 } else { 1 }
                $oracle = $expected[$label][$suite]
                $actual = (Get-Content -LiteralPath $report -Raw | ConvertFrom-Json).testResults.assertionResults
                if ($actual.Count -ne $oracle.Count) { throw "Test count changed for $label $phase $suite" }
                foreach ($test in $actual) {
                    if (!$oracle.Contains($test.fullName) -or $oracle[$test.fullName][$column] -ne $test.status) {
                        throw "Result changed for $label $phase $($test.fullName)"
                    }
                }
            }
        }
    }
} finally { Pop-Location }
