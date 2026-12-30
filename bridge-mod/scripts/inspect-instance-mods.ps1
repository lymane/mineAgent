# Read-only scanner for installed Minecraft instance mods relevant to MineAgent M4.
# Outputs a Markdown table ready to paste into the Linear document m4-verification.
param(
    [string]$InstancePath = 'E:\minecraft\异界生活幻想v1.33\.minecraft\versions\All the Mods 10：To the Sky   ATM10SKY'
)

$ErrorActionPreference = 'Stop'
$modsDir = Join-Path $InstancePath 'mods'
if (-not (Test-Path $modsDir)) {
    throw "mods folder not found: $modsDir. Pass -InstancePath <path-to-instance>."
}

$targets = @(
    @{ Group = 'Bridge';     Label = 'mineagent-bridge';    Pattern = '^mineagent-bridge-.*\.jar$' },
    @{ Group = 'Bridge';     Label = 'agentinminecraft';    Pattern = 'agentinminecraft.*\.jar$' },
    @{ Group = 'Highlight';  Label = 'findme';              Pattern = '^findme.*\.jar$' },
    @{ Group = 'Highlight';  Label = 'controlf';            Pattern = 'controlf.*\.jar$' },
    @{ Group = 'Highlight';  Label = 'searchables';         Pattern = 'searchables.*\.jar$' },
    @{ Group = 'Highlight';  Label = 'whereisit';           Pattern = 'whereisit.*\.jar$' },
    @{ Group = 'Highlight';  Label = 'chesttracker';        Pattern = 'chesttracker.*\.jar$' },
    @{ Group = 'Highlight';  Label = 'inventoryprofiles';   Pattern = 'inventoryprofiles.*\.jar$' },
    @{ Group = 'Map';        Label = 'journeymap';          Pattern = '^journeymap.*\.jar$' },
    @{ Group = 'Map';        Label = 'mapfrontiers';        Pattern = 'mapfrontiers.*\.jar$' },
    @{ Group = 'Map';        Label = 'ftb-chunks';          Pattern = '^ftb-chunks.*\.jar$' },
    @{ Group = 'Map';        Label = 'xaero';               Pattern = 'xaero.*\.jar$' },
    @{ Group = 'Integration';Label = 'jei';                 Pattern = '^jei-.*\.jar$' },
    @{ Group = 'Integration';Label = 'ftb-quests';          Pattern = '^ftb-quests.*\.jar$' },
    @{ Group = 'Storage';    Label = 'sophisticatedstorage';Pattern = 'sophisticatedstorage.*\.jar$' },
    @{ Group = 'Storage';    Label = 'functionalstorage';   Pattern = 'functionalstorage.*\.jar$' },
    @{ Group = 'Storage';    Label = 'storagedrawers';      Pattern = 'storagedrawers.*\.jar$' },
    @{ Group = 'Storage';    Label = 'ae2';                 Pattern = '^appliedenergistics2.*\.jar$|^ae2-.*\.jar$' }
)

$jars = Get-ChildItem -Path $modsDir -Filter '*.jar' -File | Sort-Object Name

Write-Output "| 类别 | 目标 Mod | 状态 | 实测 JAR 文件名 |"
Write-Output "| --- | --- | --- | --- |"
foreach ($t in $targets) {
    $hits = @($jars | Where-Object { $_.Name -match $t.Pattern })
    if ($hits.Count -gt 0) {
        $formatted = ($hits | ForEach-Object { '`' + $_.Name + '`' }) -join ', '
        Write-Output "| $($t.Group) | $($t.Label) | 已安装 | $formatted |"
    } else {
        Write-Output "| $($t.Group) | $($t.Label) | 未安装 | — |"
    }
}
