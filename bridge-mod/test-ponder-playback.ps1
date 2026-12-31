# Compile and run the pure JDK 21 offline Ponder playback lifecycle tests (zero MC/NeoForge/Mod jars).
$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot

function Find-Jdk21 {
    $candidates = @()
    if ($env:JAVA_HOME) { $candidates += $env:JAVA_HOME }
    $candidates += (Join-Path $env:APPDATA '.minecraft\runtime\java-runtime-delta')
    $pathJavac = (Get-Command javac.exe -ErrorAction SilentlyContinue | Select-Object -First 1).Source
    if ($pathJavac) {
        $candidates += (Split-Path (Split-Path $pathJavac -Parent) -Parent)
    }
    foreach ($dir in $candidates) {
        if (-not $dir) { continue }
        $javac = Join-Path $dir 'bin\javac.exe'
        $java = Join-Path $dir 'bin\java.exe'
        if ((Test-Path $javac) -and (Test-Path $java)) {
            $ver = & $javac -version 2>&1
            if ($ver -match 'javac\s+(\d+)' -and [int]$Matches[1] -ge 21) {
                Write-Host "Using JDK: $dir ($ver)" -ForegroundColor DarkGray
                return $dir
            }
        }
    }
    throw 'JDK 21+ with javac.exe and java.exe not found. Set JAVA_HOME to a JDK 21 installation.'
}

$jdk = Find-Jdk21
$testClasses = Join-Path $root 'build\test-ponder-playback-classes'
if (Test-Path $testClasses) { Remove-Item $testClasses -Recurse -Force }
New-Item -ItemType Directory -Path $testClasses -Force | Out-Null

$mainSrc = Join-Path $root 'src\main\java'
$sources = @(
    (Join-Path $mainSrc 'dev\mineagent\bridge\multiblock\BlockCoord.java'),
    (Join-Path $mainSrc 'dev\mineagent\bridge\multiblock\BlockBox.java'),
    (Join-Path $mainSrc 'dev\mineagent\bridge\multiblock\CellSample.java'),
    (Join-Path $mainSrc 'dev\mineagent\bridge\multiblock\ControllerObservation.java'),
    (Join-Path $mainSrc 'dev\mineagent\bridge\multiblock\UnreadableRange.java'),
    (Join-Path $mainSrc 'dev\mineagent\bridge\multiblock\StructureSnapshot.java'),
    (Join-Path $mainSrc 'dev\mineagent\bridge\multiblock\PonderRuntimeState.java'),
    (Join-Path $mainSrc 'dev\mineagent\bridge\multiblock\DiagnosisStructureRegistry.java'),
    (Join-Path $mainSrc 'dev\mineagent\bridge\multiblock\DiagnosisPlaybackLifecycle.java'),
    (Join-Path $mainSrc 'dev\mineagent\bridge\multiblock\PonderSceneSpec.java'),
    (Join-Path $mainSrc 'dev\mineagent\bridge\multiblock\PonderDiagnosisApi.java'),
    (Join-Path $root 'src\test\java\dev\mineagent\bridge\multiblock\PonderPlaybackLifecycleTest.java')
)
Write-Host "Compiling $($sources.Count) source files (pure JDK 21)..." -ForegroundColor Cyan

& "$jdk\bin\javac.exe" -proc:none -encoding UTF-8 --release 21 -Xlint:all -Werror -d $testClasses $sources
if ($LASTEXITCODE -ne 0) {
    throw "javac failed with exit code $LASTEXITCODE"
}

Write-Host "Running PonderPlaybackLifecycleTest..." -ForegroundColor Cyan
& "$jdk\bin\java.exe" -cp $testClasses dev.mineagent.bridge.multiblock.PonderPlaybackLifecycleTest
if ($LASTEXITCODE -ne 0) {
    throw "PonderPlaybackLifecycleTest failed with exit code $LASTEXITCODE"
}
