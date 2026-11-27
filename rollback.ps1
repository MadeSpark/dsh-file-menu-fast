<#
   撤销 dsh-file-menu-fast：只删除本插件的 junction、profile 依赖与 bundles 条目。
   不会覆盖 profile 的其它改动。
   用法: powershell -ExecutionPolicy Bypass -File rollback.ps1
         powershell -ExecutionPolicy Bypass -File rollback.ps1 -ProfileRoot <其它 profile 目录>
#>
param(
    [string]$ProfileRoot = (Join-Path $env:USERPROFILE '.dsh\profiles\desktop')
)

$ErrorActionPreference = 'Stop'
$utf8 = New-Object System.Text.UTF8Encoding($false)
$name = '@local/dsh-file-menu-fast'

if (-not (Test-Path -LiteralPath $ProfileRoot)) { throw "profile not found: $ProfileRoot" }
Write-Output "profile: $ProfileRoot"

# 1. node_modules 联接（只删联接本身，不动插件目录）
$link = Join-Path $ProfileRoot 'node_modules\@local\dsh-file-menu-fast'
if (Test-Path -LiteralPath $link) {
    $item = Get-Item -LiteralPath $link -Force
    if ($item.LinkType -eq 'Junction') { [System.IO.Directory]::Delete($link) }
    else { Remove-Item -LiteralPath $link -Recurse -Force }
    Write-Output "removed link: $link"
}

# 2. package.json：依赖 + bundles
$pkgPath = Join-Path $ProfileRoot 'package.json'
if (Test-Path -LiteralPath $pkgPath) {
    $pkg = Get-Content -LiteralPath $pkgPath -Raw -Encoding utf8 | ConvertFrom-Json
    if ($pkg.dependencies.PSObject.Properties[$name]) {
        $pkg.dependencies.PSObject.Properties.Remove($name)
    }
    $bundles = @($pkg.dsh.profile.bundles | Where-Object { $_ -ne $name })
    $pkg.dsh.profile.bundles = [string[]]$bundles
    $json = ($pkg | ConvertTo-Json -Depth 32)
    [System.IO.File]::WriteAllText($pkgPath, $json + "`n", $utf8)
    Write-Output "cleaned package.json (bundles: $($bundles.Count))"
}

Write-Output 'done. 重启 DSH 后本插件不再加载。'
