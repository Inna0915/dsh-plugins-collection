param(
  [string]$BaseUrl = "http://172.18.11.224:7990"
)

$ErrorActionPreference = "Stop"

Write-Host "Bitbucket Server PR 凭证初始化" -ForegroundColor Cyan
Write-Host "服务端地址: $BaseUrl"
Write-Host "提示: 请在 Bitbucket 网页右上角头像 -> 管理账户 -> HTTP 访问令牌 中创建一个令牌（需仓库读取与写入权限）。" -ForegroundColor DarkGray
Write-Host ""

$secureToken = Read-Host "请输入 Bitbucket HTTP Access Token（输入过程不可见）" -AsSecureString
$bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secureToken)
try {
  $plainToken = [Runtime.InteropServices.Marshal]::PtrToStringAuto($bstr).Trim()
} finally {
  [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
}

if ([string]::IsNullOrWhiteSpace($plainToken)) {
  Write-Error "未输入 Token，已取消。"
  exit 1
}

$scriptPath = Join-Path $PSScriptRoot "bitbucket-pr.mjs"
$plainToken | node $scriptPath auth set --base-url $BaseUrl --token-stdin
if ($LASTEXITCODE -ne 0) {
  exit $LASTEXITCODE
}
