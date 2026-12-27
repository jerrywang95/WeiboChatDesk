param([switch]$Preview, [switch]$NoOpen)
$ErrorActionPreference = "Stop"
$out = Join-Path $PSScriptRoot 'out\rust'
New-Item -ItemType Directory -Force -Path $out | Out-Null
try {
    $lock = [IO.File]::Open((Join-Path $out '.local-build.lock'), 'OpenOrCreate', 'ReadWrite', 'None')
} catch [IO.IOException] {
    throw '无法锁定输出目录，请检查是否已在打包。'
}
try {
    $base = (Get-Content (Join-Path $PSScriptRoot 'tauri.conf.json') -Raw -Encoding UTF8 | ConvertFrom-Json).version
    if ($base -notmatch '^\d+\.\d+\.\d+$') { throw "无法识别桌面版本号 $base" }
    $next = 1
    foreach ($file in Get-ChildItem -LiteralPath $out -File -Force) {
        if ($file.Name -match '^WeiboChatDesk-\d+\.\d+\.\d+-rc-native(\d+)-Native-Offline-x64\.exe(?:\.sha256)?$') {
            $next = [Math]::Max($next, 1 + [int]$Matches[1])
        }
    }
    $version = "$base-rc-native$next"
    $exe = Join-Path $out "WeiboChatDesk-$version-Native-Offline-x64.exe"
    if ((Test-Path -LiteralPath $exe) -or (Test-Path -LiteralPath "$exe.sha256")) { throw "文件已存在：$exe" }
    Write-Host "本地离线安装包  $version" -ForegroundColor Cyan
    if ($Preview) { Write-Host $exe; return }
    Write-Host '正在编译已保存的源码并生成安装包，请勿关闭窗口。'
    & (Join-Path $PSScriptRoot 'package-native.ps1') -Version $version | Out-Host
    $expected = (Get-Content -LiteralPath "$exe.sha256" -Raw).Trim()
    $hash = (Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash
    if ($expected -ne "$hash  $(Split-Path $exe -Leaf)") { throw '安装包校验失败。' }
    Write-Host "打包成功，SHA-256 校验通过。$exe" -ForegroundColor Green
    if (!$NoOpen) { Start-Process explorer.exe -ArgumentList ('/select,"' + $exe + '"') }
} finally {
    $lock.Dispose()
}
