# Compile and run the pure JDK 21 offline multiblock validator tests (zero MC/NeoForge/Mod jars).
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
$testClasses = Join-Path $root 'build\test-classes'
if (Test-Path $testClasses) { Remove-Item $testClasses -Recurse -Force }
New-Item -ItemType Directory -Path $testClasses -Force | Out-Null

$mainSources = Get-ChildItem (Join-Path $root 'src\main\java\dev\mineagent\bridge\multiblock') -Filter '*.java' |
    Sort-Object FullName | ForEach-Object { $_.FullName }
$testSources = Get-ChildItem (Join-Path $root 'src\test\java\dev\mineagent\bridge\multiblock') -Filter '*.java' |
    Sort-Object FullName | ForEach-Object { $_.FullName }

$sources = @($mainSources) + @($testSources)
Write-Host "Compiling $($mainSources.Count) main + $($testSources.Count) test source files (pure JDK 21)..." -ForegroundColor Cyan

& "$jdk\bin\javac.exe" -proc:none -encoding UTF-8 --release 21 -Xlint:all -Werror -d $testClasses $sources
if ($LASTEXITCODE -ne 0) {
    throw "javac failed with exit code $LASTEXITCODE"
}

Write-Host "Running FluidTankValidatorTest..." -ForegroundColor Cyan
& "$jdk\bin\java.exe" -cp $testClasses dev.mineagent.bridge.multiblock.FluidTankValidatorTest
if ($LASTEXITCODE -ne 0) {
    throw "FluidTankValidatorTest failed with exit code $LASTEXITCODE"
}

Write-Host "Running StructureCaptureOfflineTest..." -ForegroundColor Cyan
& "$jdk\bin\java.exe" -cp $testClasses dev.mineagent.bridge.multiblock.StructureCaptureOfflineTest
if ($LASTEXITCODE -ne 0) {
    throw "StructureCaptureOfflineTest failed with exit code $LASTEXITCODE"
}

Write-Host "Running CreateTankAdapterTest..." -ForegroundColor Cyan
& "$jdk\bin\java.exe" -cp $testClasses dev.mineagent.bridge.multiblock.CreateTankAdapterTest
if ($LASTEXITCODE -ne 0) {
    throw "CreateTankAdapterTest failed with exit code $LASTEXITCODE"
}

Write-Host "Running DiagnosisLifecycleTest..." -ForegroundColor Cyan
& "$jdk\bin\java.exe" -cp $testClasses dev.mineagent.bridge.multiblock.DiagnosisLifecycleTest
if ($LASTEXITCODE -ne 0) {
    throw "DiagnosisLifecycleTest failed with exit code $LASTEXITCODE"
}
