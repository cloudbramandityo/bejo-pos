<#
Kompatibilitas perintah lama. Semua pembaruan memakai deploy-vps.ps1:
cadangan wajib, skema tambahan tanpa penghapusan, dan verifikasi record lama.
Tidak mengimpor ulang data atau mengubah kredensial secara otomatis.
#>
param(
  [switch]$SkipBuild,
  [switch]$NonInteractive,
  [string]$BackupFile = ''
)

$ErrorActionPreference = 'Stop'
if ($SkipBuild -or -not [string]::IsNullOrWhiteSpace($BackupFile)) {
  throw 'Pembaruan wajib melewati build dan tidak mengimpor ulang cadangan. Jalankan deploy-vps.ps1 tanpa -SkipBuild atau -BackupFile.'
}
$deployScript = Join-Path $PSScriptRoot 'deploy-vps.ps1'
if (-not (Test-Path -LiteralPath $deployScript)) {
  throw 'deploy-vps.ps1 tidak ditemukan. Salin skrip deploy yang benar; jangan menghapus atau membuat ulang koleksi.'
}
Write-Warning 'finish-deploy.ps1 memakai jalur deploy-vps.ps1. Data dan kredensial yang sudah ada dipertahankan.'
& $deployScript -SkipSourceUpdate
exit $LASTEXITCODE
