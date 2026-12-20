# Windows：下载分析引擎到 engines\（IQ-TREE 官方发布版、MAFFT 官方 Windows 整合包）
$ErrorActionPreference = 'Stop'
$IqtreeVersion = if ($env:IQTREE_VERSION) { $env:IQTREE_VERSION } else { '3.1.4' }
$MafftVersion = if ($env:MAFFT_VERSION) { $env:MAFFT_VERSION } else { '7.526' }
$TrimalVersion = if ($env:TRIMAL_VERSION) { $env:TRIMAL_VERSION } else { '1.5.1' }
$Root = Split-Path -Parent $PSScriptRoot
$Eng = Join-Path $Root 'engines'
$Work = Join-Path ([System.IO.Path]::GetTempPath()) ("phylo-engines-" + [guid]::NewGuid())
New-Item -ItemType Directory -Force -Path $Eng, $Work | Out-Null
try {
  Write-Host "-> IQ-TREE $IqtreeVersion"
  $iqZip = Join-Path $Work 'iqtree.zip'
  Invoke-WebRequest -UseBasicParsing -Uri "https://github.com/iqtree/iqtree3/releases/download/v$IqtreeVersion/iqtree-$IqtreeVersion-Windows.zip" -OutFile $iqZip
  Expand-Archive -Path $iqZip -DestinationPath (Join-Path $Work 'iq') -Force
  $exe = Get-ChildItem -Path (Join-Path $Work 'iq') -Recurse -Filter 'iqtree3.exe' | Select-Object -First 1
  if (-not $exe) { throw '压缩包里没有 iqtree3.exe' }
  Copy-Item $exe.FullName (Join-Path $Eng 'iqtree3.exe') -Force
  Get-ChildItem -Path $exe.DirectoryName -Filter '*.dll' | Copy-Item -Destination $Eng -Force
  & (Join-Path $Eng 'iqtree3.exe') --version | Select-Object -First 1

  Write-Host "-> MAFFT $MafftVersion (Windows)"
  $mZip = Join-Path $Work 'mafft.zip'
  Invoke-WebRequest -UseBasicParsing -Uri "https://mafft.cbrc.jp/alignment/software/mafft-$MafftVersion-win64-signed.zip" -OutFile $mZip
  $mDir = Join-Path $Eng 'mafft-win'
  if (Test-Path $mDir) { Remove-Item -Recurse -Force $mDir }
  Expand-Archive -Path $mZip -DestinationPath $Eng -Force
  if (-not (Test-Path (Join-Path $mDir 'usr\bin\bash.exe'))) { throw 'MAFFT 整合包结构不对' }
  Write-Host "-> trimAl $TrimalVersion (Windows)"
  $tZip = Join-Path $Work 'trimal.zip'
  Invoke-WebRequest -UseBasicParsing -Uri "https://github.com/inab/trimal/releases/download/v$TrimalVersion/trimAl_Windows_x86-64.zip" -OutFile $tZip
  Expand-Archive -Path $tZip -DestinationPath (Join-Path $Work 'trimal') -Force
  $tExe = Get-ChildItem -Path (Join-Path $Work 'trimal') -Recurse -Filter 'trimal.exe' | Select-Object -First 1
  if (-not $tExe) { throw '压缩包里没有 trimal.exe' }
  Copy-Item $tExe.FullName (Join-Path $Eng 'trimal.exe') -Force
  Get-ChildItem -Path $tExe.DirectoryName -Filter '*.dll' | Copy-Item -Destination $Eng -Force
  & (Join-Path $Eng 'trimal.exe') --version | Select-Object -First 1
  Write-Host "OK: $Eng"
} finally {
  Remove-Item -Recurse -Force $Work -ErrorAction SilentlyContinue
}
