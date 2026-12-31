# Build MineAgent Bridge mod with plain javac against local NeoForge launcher libraries.
# By default this script ONLY writes the JAR to bridge-mod/build/ and never touches any game instance.
param(
    [string]$Libraries = 'E:\minecraft\异界生活幻想v1.33\.minecraft\libraries',
    [string]$ModLibs = 'E:\minecraft\异界生活幻想v1.33\.minecraft\versions\All the Mods 10：To the Sky   ATM10SKY\mods',
    [string]$InstallTo = '',
    [string]$PondererLibJar = '',
    [switch]$SkipMissingMapMods,
    [switch]$SkipMissingStorageMods,
    [switch]$SkipMissingCreateMods,
    [switch]$SkipMissingPonderMods
)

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
        $jar = Join-Path $dir 'bin\jar.exe'
        if ((Test-Path $javac) -and (Test-Path $jar)) {
            $ver = & $javac -version 2>&1
            if ($ver -match 'javac\s+(\d+)' -and [int]$Matches[1] -ge 21) {
                Write-Host "Using JDK: $dir ($ver)" -ForegroundColor DarkGray
                return $dir
            }
        }
    }
    throw 'JDK 21+ with javac.exe and jar.exe not found. Set JAVA_HOME to a JDK 21 installation.'
}

function Find-LatestJar {
    param([string]$BaseDir, [string]$Filter)
    $hit = Get-ChildItem $BaseDir -Recurse -Filter $Filter -ErrorAction SilentlyContinue |
        Sort-Object FullName -Descending |
        Select-Object -First 1
    if (-not $hit) {
        throw "Missing jar matching '$Filter' under '$BaseDir'"
    }
    return $hit.FullName
}

$version = (Select-String -Path (Join-Path $root 'src\main\java\dev\mineagent\bridge\MineAgentBridge.java') `
        -Pattern 'public static final String VERSION = "([^"]+)";' |
    Select-Object -First 1).Matches[0].Groups[1].Value
$metaVersion = (Select-String -Path (Join-Path $root 'src\main\resources\META-INF\neoforge.mods.toml') `
        -Pattern '^version="([^"]+)"' |
    Select-Object -First 1).Matches[0].Groups[1].Value
if ($version -ne $metaVersion) {
    throw "Version mismatch: MineAgentBridge.VERSION='$version' vs neoforge.mods.toml='$metaVersion'"
}

$modId = (Select-String -Path (Join-Path $root 'src\main\resources\META-INF\neoforge.mods.toml') `
        -Pattern '^modId="([^"]+)"' |
    Select-Object -First 1).Matches[0].Groups[1].Value
$codeModId = (Select-String -Path (Join-Path $root 'src\main\java\dev\mineagent\bridge\MineAgentBridge.java') `
        -Pattern 'MOD_ID = "([^"]+)"' |
    Select-Object -First 1).Matches[0].Groups[1].Value
if ($modId -ne $codeModId) {
    throw "Mod ID mismatch: MineAgentBridge.MOD_ID='$codeModId' vs neoforge.mods.toml='$modId'"
}

$jdk = Find-Jdk21
$out = Join-Path $root 'build'
$classes = Join-Path $out 'classes'

$classpathJars = @(
    (Find-LatestJar (Join-Path $Libraries 'net\neoforged\neoforge') 'neoforge-21.1.*-client.jar'),
    (Find-LatestJar (Join-Path $Libraries 'net\neoforged\neoforge') 'neoforge-21.1.*-universal.jar'),
    (Find-LatestJar (Join-Path $Libraries 'net\minecraft\client') 'client-1.21.1-*-srg.jar'),
    (Find-LatestJar (Join-Path $Libraries 'net\neoforged\fancymodloader\loader') 'loader-4.0.*.jar'),
    (Find-LatestJar (Join-Path $Libraries 'net\neoforged\bus') 'bus-*.jar'),
    (Find-LatestJar (Join-Path $Libraries 'net\neoforged\coremods') 'coremods-*.jar'),
    (Find-LatestJar (Join-Path $Libraries 'net\neoforged\mergetool') 'mergetool-*-api.jar'),
    (Find-LatestJar (Join-Path $Libraries 'com\mojang\authlib') 'authlib-6.*.jar'),
    (Find-LatestJar (Join-Path $Libraries 'com\google\code\gson\gson') 'gson-2.10.*.jar'),
    (Find-LatestJar (Join-Path $Libraries 'com\google\guava\guava') 'guava-32.*.jar'),
    (Find-LatestJar (Join-Path $Libraries 'com\mojang\brigadier') 'brigadier-1.3.*.jar'),
    (Find-LatestJar (Join-Path $Libraries 'com\mojang\datafixerupper') 'datafixerupper-8.*.jar'),
    (Find-LatestJar (Join-Path $Libraries 'org\apache\maven\maven-artifact') 'maven-artifact-3.8.*.jar'),
    (Find-LatestJar (Join-Path $Libraries 'org\slf4j\slf4j-api') 'slf4j-api-2.0.*.jar'),
    (Find-LatestJar (Join-Path $Libraries 'org\joml\joml') 'joml-*.jar')
)

foreach ($pattern in @('ftb-quests-*.jar', 'ftb-library-*.jar', 'ftb-teams-*.jar', 'jei-1.21.1-neoforge-*.jar')) {
    $hit = Get-ChildItem $ModLibs -Filter $pattern -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $hit) {
        throw "Optional integration jar '$pattern' not found in '$ModLibs'. Pass -ModLibs <instance/mods>."
    }
    $classpathJars += $hit.FullName
}

$depJars = Join-Path $out 'dep-jars'
if (Test-Path $depJars) { Remove-Item $depJars -Recurse -Force }
New-Item -ItemType Directory -Path $depJars -Force | Out-Null

$hasJourneyMapJar = $false
$jmJar = Get-ChildItem $ModLibs -Filter 'journeymap-neoforge-*.jar' -ErrorAction SilentlyContinue | Sort-Object FullName -Descending | Select-Object -First 1
if (-not $jmJar) {
    $jmJar = Get-ChildItem $ModLibs -Filter 'journeymap-*.jar' -ErrorAction SilentlyContinue | Sort-Object FullName -Descending | Select-Object -First 1
}
if ($jmJar) {
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $zip = [System.IO.Compression.ZipFile]::OpenRead($jmJar.FullName)
    try {
        $apiEntry = $zip.Entries | Where-Object { $_.FullName -like 'META-INF/jarjar/journeymap-api-*.jar' } | Select-Object -First 1
        if (-not $apiEntry) {
            throw "Embedded META-INF/jarjar/journeymap-api-*.jar not found inside '$($jmJar.FullName)'."
        }
        $extractedApiPath = Join-Path $depJars $apiEntry.Name
        [System.IO.Compression.ZipFileExtensions]::ExtractToFile($apiEntry, $extractedApiPath, $true)
        $classpathJars += $extractedApiPath
        $hasJourneyMapJar = $true
        Write-Host "Extracted JourneyMap API: $($apiEntry.Name)" -ForegroundColor DarkGray
    } finally {
        $zip.Dispose()
    }
} elseif ($SkipMissingMapMods) {
    Write-Host "Skipping JourneyMap adapter compilation (-SkipMissingMapMods: journeymap jar not found in '$ModLibs')" -ForegroundColor Yellow
} else {
    throw "Optional integration jar 'journeymap-neoforge-*.jar' not found in '$ModLibs'. Pass -ModLibs <instance/mods> or -SkipMissingMapMods."
}

$hasMapFrontiersJar = $false
$mfJar = Get-ChildItem $ModLibs -Filter 'MapFrontiers-*.jar' -ErrorAction SilentlyContinue | Sort-Object FullName -Descending | Select-Object -First 1
if ($mfJar) {
    $classpathJars += $mfJar.FullName
    $hasMapFrontiersJar = $true
} elseif ($SkipMissingMapMods) {
    Write-Host "Skipping MapFrontiers adapter compilation (-SkipMissingMapMods: MapFrontiers jar not found in '$ModLibs')" -ForegroundColor Yellow
} else {
    throw "Optional integration jar 'MapFrontiers-*.jar' not found in '$ModLibs'. Pass -ModLibs <instance/mods> or -SkipMissingMapMods."
}

$hasAe2Jar = $false
$ae2Jar = Get-ChildItem $ModLibs -Filter 'appliedenergistics2-*.jar' -ErrorAction SilentlyContinue | Sort-Object FullName -Descending | Select-Object -First 1
if ($ae2Jar) {
    $classpathJars += $ae2Jar.FullName
    $hasAe2Jar = $true
    Write-Host "Using AE2 jar: $($ae2Jar.Name)" -ForegroundColor DarkGray
} elseif ($SkipMissingStorageMods) {
    Write-Host "Skipping AE2 adapter compilation (-SkipMissingStorageMods: appliedenergistics2 jar not found in '$ModLibs')" -ForegroundColor Yellow
} else {
    throw "Optional integration jar 'appliedenergistics2-*.jar' not found in '$ModLibs'. Pass -ModLibs <instance/mods> or -SkipMissingStorageMods."
}

$hasRsJar = $false
$rsJar = Get-ChildItem $ModLibs -Filter 'refinedstorage-*.jar' -ErrorAction SilentlyContinue | Sort-Object FullName -Descending | Select-Object -First 1
if ($rsJar) {
    $classpathJars += $rsJar.FullName
    $hasRsJar = $true
    Write-Host "Using RS2 jar: $($rsJar.Name)" -ForegroundColor DarkGray
}

function Extract-JarJarEntry {
    param([string]$OuterJar, [string]$EntryPattern, [string]$DestDir)
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $zip = [System.IO.Compression.ZipFile]::OpenRead($OuterJar)
    try {
        $entry = $zip.Entries | Where-Object { $_.FullName -like $EntryPattern } | Sort-Object FullName -Descending | Select-Object -First 1
        if (-not $entry) { return $null }
        $destPath = Join-Path $DestDir $entry.Name
        [System.IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $destPath, $true)
        return $destPath
    } finally {
        $zip.Dispose()
    }
}

$hasCreateJar = $false
$extractedPonderJar = $null
if ($SkipMissingCreateMods) {
    Write-Host "Skipping Create multiblock adapter compilation (-SkipMissingCreateMods)" -ForegroundColor Yellow
} else {
    $createJar = Get-ChildItem $ModLibs -Filter 'create-*.jar' -ErrorAction SilentlyContinue |
        Where-Object { $_.Name -match '^create-\d+\.\d+.*\.jar$' } |
        Sort-Object FullName -Descending |
        Select-Object -First 1
    if ($createJar) {
        $classpathJars += $createJar.FullName
        $hasCreateJar = $true
        Write-Host "Using Create jar: $($createJar.Name)" -ForegroundColor DarkGray
        $extractedPonderJar = Extract-JarJarEntry $createJar.FullName 'META-INF/jarjar/ponder-neoforge-*.jar' $depJars
        if ($extractedPonderJar) {
            # Create's FluidTankBlockEntity extends Ponder's VirtualBlockEntity even when playback adapter is skipped.
            $classpathJars += $extractedPonderJar
            Write-Host "Extracted Ponder jar from Create: $(Split-Path $extractedPonderJar -Leaf)" -ForegroundColor DarkGray
        }
        $extractedFlywheelJar = Extract-JarJarEntry $createJar.FullName 'META-INF/jarjar/flywheel-neoforge-*.jar' $depJars
        if ($extractedFlywheelJar) {
            $classpathJars += $extractedFlywheelJar
            Write-Host "Extracted Flywheel jar from Create: $(Split-Path $extractedFlywheelJar -Leaf)" -ForegroundColor DarkGray
        }
    } else {
        throw "Optional integration jar 'create-*.jar' not found in '$ModLibs'. Pass -ModLibs <instance/mods> or -SkipMissingCreateMods."
    }
}

$hasPonderJar = $false
$hasPondererLibJar = $false
$hasPonderPlaybackJars = $false
if ($SkipMissingPonderMods) {
    Write-Host "Skipping Ponder/Ponderer Lib diagnosis playback adapter compilation (-SkipMissingPonderMods)" -ForegroundColor Yellow
} else {
    $resolvedPondererLib = $null
    if ($PondererLibJar) {
        if (-not (Test-Path -LiteralPath $PondererLibJar)) {
            throw "Specified -PondererLibJar not found: '$PondererLibJar'"
        }
        $resolvedPondererLib = (Get-Item -LiteralPath $PondererLibJar).FullName
    } else {
        $plHit = Get-ChildItem $ModLibs -Filter 'pondererlib-*.jar' -ErrorAction SilentlyContinue |
            Sort-Object FullName -Descending |
            Select-Object -First 1
        if ($plHit) { $resolvedPondererLib = $plHit.FullName }
    }

    if ($resolvedPondererLib) {
        $classpathJars += $resolvedPondererLib
        $hasPondererLibJar = $true
        Write-Host "Using Ponderer Lib jar: $(Split-Path $resolvedPondererLib -Leaf)" -ForegroundColor DarkGray
    }

    $ponderJar = $extractedPonderJar
    if (-not $ponderJar) {
        $pHit = Get-ChildItem $ModLibs -Filter '*ponder*.jar' -ErrorAction SilentlyContinue |
            Where-Object { $_.Name -match '^[Pp]onder-[Nn]eo[Ff]orge-.*\.jar$' } |
            Sort-Object FullName -Descending |
            Select-Object -First 1
        if ($pHit) { $ponderJar = $pHit.FullName }
    }
    if (-not $ponderJar -and $resolvedPondererLib) {
        $ponderJar = Extract-JarJarEntry $resolvedPondererLib 'META-INF/jarjar/*ponder*.jar' $depJars
    }
    if ($ponderJar) {
        if ($classpathJars -notcontains $ponderJar) {
            $classpathJars += $ponderJar
        }
        $hasPonderJar = $true
        Write-Host "Using Ponder jar: $(Split-Path $ponderJar -Leaf)" -ForegroundColor DarkGray
    }

    if ($hasPonderJar -and $hasPondererLibJar) {
        $hasPonderPlaybackJars = $true
    } else {
        $missing = @()
        if (-not $hasPonderJar) { $missing += 'ponder' }
        if (-not $hasPondererLibJar) { $missing += 'pondererlib' }
        Write-Host "Skipping Ponder/Ponderer Lib diagnosis playback adapter compilation (missing: $($missing -join ', '); pass -PondererLibJar <path> or -SkipMissingPonderMods)" -ForegroundColor Yellow
    }
}

$cp = ($classpathJars -join ';')

if (Test-Path $classes) { Remove-Item $classes -Recurse -Force }
New-Item -ItemType Directory -Path $classes -Force | Out-Null

$sources = Get-ChildItem (Join-Path $root 'src\main\java') -Recurse -Filter '*.java' | Where-Object {
    $norm = $_.FullName.Replace('\', '/')
    if (-not $hasJourneyMapJar -and $norm -match '/dev/mineagent/bridge/map/journeymap/') { return $false }
    if (-not $hasMapFrontiersJar -and $norm -match '/dev/mineagent/bridge/map/mapfrontiers/') { return $false }
    if (-not $hasAe2Jar -and $norm -match '/dev/mineagent/bridge/storage/ae2/') { return $false }
    if (-not $hasRsJar -and $norm -match '/dev/mineagent/bridge/storage/rs/') { return $false }
    if (-not $hasCreateJar -and $norm -match '/dev/mineagent/bridge/multiblock/create/') { return $false }
    if (-not $hasPonderPlaybackJars -and $norm -match '/dev/mineagent/bridge/multiblock/ponder/') { return $false }
    return $true
} | ForEach-Object { $_.FullName }
Write-Host "Compiling $($sources.Count) Java source files..." -ForegroundColor Cyan

& "$jdk\bin\javac.exe" -proc:none -encoding UTF-8 --release 21 -Xlint:none -nowarn -d $classes -cp $cp $sources
if ($LASTEXITCODE -ne 0) {
    throw "javac failed with exit code $LASTEXITCODE"
}

Copy-Item (Join-Path $root 'src\main\resources\*') $classes -Recurse -Force
$metaInf = Join-Path $classes 'META-INF'
New-Item -ItemType Directory -Path $metaInf -Force | Out-Null
Copy-Item (Join-Path $root 'THIRD_PARTY_LICENSES\AIM-LICENSE.txt') (Join-Path $metaInf 'AIM-LICENSE.txt') -Force

$jarPath = Join-Path $out "mineagent-bridge-$version.jar"
if (Test-Path $jarPath) { Remove-Item $jarPath -Force }
& "$jdk\bin\jar.exe" --create --file $jarPath -C $classes .
if ($LASTEXITCODE -ne 0) {
    throw "jar packaging failed with exit code $LASTEXITCODE"
}

Write-Host "Built $jarPath ($([math]::Round((Get-Item $jarPath).Length / 1KB, 1)) KiB)" -ForegroundColor Green

if ($InstallTo) {
    $mods = Join-Path $InstallTo 'mods'
    if (-not (Test-Path $mods)) { throw "mods folder not found: $mods" }
    Get-ChildItem $mods -Filter 'mineagent-bridge-*.jar' -ErrorAction SilentlyContinue | Remove-Item -Force
    Copy-Item $jarPath (Join-Path $mods "mineagent-bridge-$version.jar") -Force
    Write-Host "Installed into $mods" -ForegroundColor Green
}
