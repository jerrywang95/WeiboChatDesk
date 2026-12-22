param([string]$Version="0.6.0-rc-native54")
$ErrorActionPreference = "Stop"
if ($Version -notmatch '^[a-zA-Z0-9.-]+$') {throw "Invalid version"}
Push-Location $PSScriptRoot
try {
    cargo build --release --locked --offline --bins
    if ($LASTEXITCODE) { throw "Desktop build failed" }
    cargo build --manifest-path core/Cargo.toml --bin native --release --locked --offline
    if ($LASTEXITCODE) { throw "Core build failed" }
    $out = Join-Path $PSScriptRoot "out/rust"
    $stage = Join-Path $out "WeiboChatDesk"
    $files = [ordered]@{
        "WeiboChatDesk.exe"="target/release/weibo-chat-desk.exe"
        "native.exe"="core/target/release/native.exe"
        "storage.exe"="target/release/storage.exe"
        "LICENSE"="../LICENSE"
        "runtime\media\ffmpeg.exe"="target/codec/ffmpeg-7.1.3/ffmpeg.exe"
        "runtime\media\COPYING.GPLv2"="target/codec/ffmpeg-7.1.3/COPYING.GPLv2"
        "runtime\media\dav1d-COPYING"="target/codec/ucrt64/share/licenses/dav1d/COPYING"
        "runtime\media\dav1d-PATENTS"="target/codec/ucrt64/share/licenses/dav1d/PATENTS"
        "runtime\media\build-media.sh"="build-media.sh"
        "runtime\media\media-packages.sha256"="media-packages.sha256"
    }
    New-Item -ItemType Directory -Force -Path "$stage/runtime/media" | Out-Null
    foreach ($file in $files.Keys) {
        Copy-Item -LiteralPath $files[$file] -Destination (Join-Path $stage $file) -Force
    }
    foreach ($file in Get-ChildItem $stage -File -Recurse -Force) {
        if (!$files.Contains($file.FullName.Substring($stage.Length+1))) { throw "Unexpected file in native build: $file" }
    }
    $remove = foreach ($file in $files.Keys) { 'Delete "$INSTDIR\' + $file + '"' }
    $remove += 'RMDir "$INSTDIR\runtime\media"','RMDir "$INSTDIR\runtime"'
    Set-Content -Path "$out/remove-files.nsh" -Value $remove -Encoding ascii
    $proc = Start-Process -FilePath "$PSScriptRoot/target/tools/nsis-3.13/makensis.exe" -WindowStyle Hidden -ArgumentList @("/V2","/DNATIVE","/DVERSION=$Version","installer.nsi") -WorkingDirectory $PSScriptRoot -Wait -PassThru -RedirectStandardOutput "$PSScriptRoot/target/native-nsis.log" -RedirectStandardError "$PSScriptRoot/target/native-nsis-error.log"
    if ($proc.ExitCode) { throw "Installer build failed" }
    $path = Join-Path $out "WeiboChatDesk-$Version-Native-Offline-x64.exe"
    $hash = (Get-FileHash -LiteralPath $path).Hash.ToLower()
    "$hash  $(Split-Path -Leaf $path)" | Set-Content "$path.sha256" -Encoding ascii
    Get-Item -LiteralPath $path | Select-Object FullName,Length
} finally {
    Pop-Location
}
