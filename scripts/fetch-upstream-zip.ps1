<#
fetch-upstream-zip.ps1 —— 上游不走 npm 时的手工更新路径：
直接下 GitHub 的 main 分支 zip（codeload），解包后把文件覆盖进本 fork 仓库。

为什么用 codeload 而不是 git clone：
  直连 https://github.com/Britneycode/dsh-fish-soul 的 git clone 会被重置（实测 RPC failed），
  但 https://codeload.github.com/Britneycode/dsh-fish-soul/zip/refs/heads/main 用
  Invoke-WebRequest 可以正常下（约 2.6MB）。

会保留的东西（不覆盖）：
  - .git\ 整个目录；
  - fork 专属文件：deploy.ps1、rollback.ps1、scripts\port-upstream.ps1、
    scripts\fetch-upstream-zip.ps1、docs\FORK-FILES.md、docs\WECHAT-FORK.md；
  - docs\FORK-FILES.md 里登记的「我们改过的文件」——默认跳过（否则会把微信补丁直接盖掉），
    真要盖掉请显式加 -OverwritePatched。
  - 上游没有、本地有的文件不会被删（只在报告里列出来）。

用法：
    powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\fetch-upstream-zip.ps1 -DryRun
    powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\fetch-upstream-zip.ps1
    powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\fetch-upstream-zip.ps1 -OverwritePatched

注意：本脚本不会 git commit，也不会重启 DSH。
#>
param(
	# 上游 zip 地址（默认 main 分支）
	[string]$Url = 'https://codeload.github.com/Britneycode/dsh-fish-soul/zip/refs/heads/main',

	# fork 仓库根（默认脚本的上一级目录）
	[string]$ForkRoot = '',

	# 改动清单（用来认出「我们改过的文件」）
	[string]$FilesDoc = '',

	# 连我们改过的文件也一起覆盖（危险，默认不开）
	[switch]$OverwritePatched,

	# 只比对，不写任何文件
	[switch]$DryRun
)

$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }
# PS 5.1 默认 TLS 1.0，GitHub 会拒绝，必须显式抬到 TLS 1.2
try { [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 } catch { }

# ──────────────────────────── 输出小工具 ────────────────────────────
function Step { param([string]$Message) Write-Host ''; Write-Host "==> $Message" -ForegroundColor Cyan }
function Say { param([string]$Message) Write-Host "    $Message" }
function Good { param([string]$Message) Write-Host "    $Message" -ForegroundColor Green }
function Attention { param([string]$Message) Write-Host "[注意] $Message" -ForegroundColor Yellow }
function Fail {
	param([string]$Message)
	Write-Host ''
	Write-Host "[失败] $Message" -ForegroundColor Red
	exit 1
}

function Get-NormalizedPath {
	param([string]$Path)
	$full = [System.IO.Path]::GetFullPath($Path)
	return $full.TrimEnd('\')
}

# 读 docs\FORK-FILES.md 里登记的文件（跳过「计划中」的行）
function Import-PatchedList {
	param([string]$Path)
	$set = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
	if (-not (Test-Path -LiteralPath $Path)) { return $set }
	foreach ($line in (Get-Content -LiteralPath $Path -Encoding UTF8)) {
		$text = $line.Trim()
		if (-not $text.StartsWith('|')) { continue }
		if ($text -match '计划中') { continue }
		$cells = $text.Trim('|').Split('|')
		if ($cells.Count -lt 2) { continue }
		$match = [regex]::Match($cells[0], '`([^`]+)`')
		if (-not $match.Success) { continue }
		$rel = ($match.Groups[1].Value.Trim()) -replace '\\', '/'
		if ($rel -ne '') { [void]$set.Add($rel) }
	}
	return $set
}

function Get-Sha256 {
	param([string]$Path)
	return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash
}

# ──────────────────────────── 参数归一 ────────────────────────────
if ([string]::IsNullOrWhiteSpace($ForkRoot)) {
	$parent = Split-Path -Parent $PSScriptRoot
	if ($parent -ne '') { $ForkRoot = $parent } else { $ForkRoot = $PSScriptRoot }
}
$ForkRoot = Get-NormalizedPath $ForkRoot
if ([string]::IsNullOrWhiteSpace($FilesDoc)) { $FilesDoc = Join-Path $ForkRoot 'docs\FORK-FILES.md' }

Write-Host ''
Write-Host '──── 从上游 zip 手工更新 fork ────' -ForegroundColor Cyan
Say "fork 仓库 : $ForkRoot"
Say "下载地址  : $Url"
if ($DryRun) { Attention 'DryRun：只比对，不写任何文件' }
if ($OverwritePatched) { Attention 'OverwritePatched：连我们改过的文件也会被上游覆盖' }

Step '1/5 检查仓库'

if (-not (Test-Path -LiteralPath (Join-Path $ForkRoot 'package.json'))) { Fail "fork 里没有 package.json：$ForkRoot" }
if (-not (Test-Path -LiteralPath (Join-Path $ForkRoot '.git'))) { Attention '这个目录里没有 .git，覆盖后没法用 git 对比/回滚，先确认没弄错' }

# fork 专属：这些永远不覆盖
$forkOnly = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
foreach ($p in @(
		'deploy.ps1',
		'rollback.ps1',
		'scripts/port-upstream.ps1',
		'scripts/fetch-upstream-zip.ps1',
		'docs/FORK-FILES.md',
		'docs/WECHAT-FORK.md'
	)) { [void]$forkOnly.Add($p) }

$patched = Import-PatchedList -Path $FilesDoc
Say "改动清单里登记了 $($patched.Count) 个文件（默认跳过，不覆盖）"

Step '2/5 下载并解包'

$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$workRoot = Join-Path $env:TEMP ("dsh-upstream-zip-$stamp")
$null = New-Item -ItemType Directory -Path $workRoot -Force
$zipPath = Join-Path $workRoot 'upstream.zip'
$extractDir = Join-Path $workRoot 'extract'
Say "临时目录: $workRoot"

try {
	$progressBackup = $ProgressPreference
	$ProgressPreference = 'SilentlyContinue'   # 不关进度条时下载 2.6MB 会慢到离谱
	Invoke-WebRequest -Uri $Url -OutFile $zipPath -UseBasicParsing
	$ProgressPreference = $progressBackup
} catch {
	Fail "下载失败：$($_.Exception.Message)`n（git clone 直连会被重置，只能走 codeload；网络不稳就重试，或换成 npm publish 后走 port-upstream.ps1）"
}

if (-not (Test-Path -LiteralPath $zipPath)) { Fail '下载后没有 zip 文件' }
$zipItem = Get-Item -LiteralPath $zipPath
if ($zipItem.Length -lt 1024) { Fail "zip 太小（$($zipItem.Length) 字节），多半没下全" }
Say "已下载 $([math]::Round($zipItem.Length / 1MB, 2)) MB"

$null = New-Item -ItemType Directory -Path $extractDir -Force
Expand-Archive -LiteralPath $zipPath -DestinationPath $extractDir -Force
$tops = @(Get-ChildItem -LiteralPath $extractDir -Directory)
if ($tops.Count -eq 0) { Fail "解包结果里没有目录：$extractDir" }
$srcRoot = $tops[0].FullName
Say "解包到: $srcRoot"

$upstreamPkgPath = Join-Path $srcRoot 'package.json'
$upstreamVersion = ''
if (Test-Path -LiteralPath $upstreamPkgPath) {
	try {
		$obj = Get-Content -LiteralPath $upstreamPkgPath -Raw -Encoding UTF8 | ConvertFrom-Json
		$upstreamVersion = [string]$obj.version
	} catch { }
}
if ($upstreamVersion -eq '') { Attention '上游 zip 里的 package.json 读不出版本号' } else { Say "上游源码版本: $upstreamVersion" }

Step '3/5 比对文件'

$added = New-Object System.Collections.ArrayList
$modified = New-Object System.Collections.ArrayList
$same = New-Object System.Collections.ArrayList
$skippedForkOnly = New-Object System.Collections.ArrayList
$skippedPatched = New-Object System.Collections.ArrayList

$srcFiles = @(Get-ChildItem -LiteralPath $srcRoot -Recurse -File)
foreach ($file in $srcFiles) {
	$rel = $file.FullName.Substring($srcRoot.Length).TrimStart('\') -replace '\\', '/'
	if ($rel -match '^\.git/') { continue }

	if ($forkOnly.Contains($rel)) { [void]$skippedForkOnly.Add($rel); continue }
	if ($patched.Contains($rel) -and -not $OverwritePatched) { [void]$skippedPatched.Add($rel); continue }

	$dst = Join-Path $ForkRoot ($rel -replace '/', '\')
	if (-not (Test-Path -LiteralPath $dst)) {
		[void]$added.Add([pscustomobject]@{ Path = $rel; Source = $file.FullName; Destination = $dst })
		continue
	}
	$srcHash = Get-Sha256 $file.FullName
	$dstHash = Get-Sha256 $dst
	if ($srcHash -eq $dstHash) { [void]$same.Add($rel) } else { [void]$modified.Add([pscustomobject]@{ Path = $rel; Source = $file.FullName; Destination = $dst }) }
}

# 本地有、上游没有的文件：只报告，不删
$localOnly = New-Object System.Collections.ArrayList
$srcRelSet = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
foreach ($file in $srcFiles) {
	$rel = $file.FullName.Substring($srcRoot.Length).TrimStart('\') -replace '\\', '/'
	[void]$srcRelSet.Add($rel)
}
$localFiles = @(Get-ChildItem -LiteralPath $ForkRoot -Recurse -File -Force)
foreach ($file in $localFiles) {
	$rel = $file.FullName.Substring($ForkRoot.Length).TrimStart('\') -replace '\\', '/'
	if ($rel -match '^\.git/') { continue }
	if ($rel -match '^node_modules/') { continue }
	if (-not $srcRelSet.Contains($rel)) { [void]$localOnly.Add($rel) }
}

Step '4/5 比对结果'
Good "新增 $($added.Count) 个（上游有、本地没有）"
Good "修改 $($modified.Count) 个（两边内容不同）"
Say "相同 $($same.Count) 个（内容一致，不用动）"
if ($skippedPatched.Count -gt 0) {
	Attention "跳过 $($skippedPatched.Count) 个（本 fork 改过，保留我们的版本）："
	foreach ($p in $skippedPatched) { Write-Host "  ~ $p" -ForegroundColor Yellow }
}
if ($skippedForkOnly.Count -gt 0) {
	Say "跳过 $($skippedForkOnly.Count) 个 fork 专属文件"
	foreach ($p in $skippedForkOnly) { Write-Host "  ~ $p" -ForegroundColor DarkGray }
}
if ($localOnly.Count -gt 0) {
	Say "本地有、上游没有 $($localOnly.Count) 个（不会删，自己看着办）："
	foreach ($p in $localOnly) { Write-Host "  ? $p" -ForegroundColor DarkGray }
}

if ($added.Count -eq 0 -and $modified.Count -eq 0) {
	Write-Host ''
	Write-Host '没有需要覆盖的文件，收工。' -ForegroundColor Green
	exit 0
}

Write-Host ''
Write-Host '将要写入：' -ForegroundColor Cyan
foreach ($item in $added) { Write-Host "  + $($item.Path)" }
foreach ($item in $modified) { Write-Host "  * $($item.Path)" }

if ($DryRun) {
	Write-Host ''
	Write-Host '[dry-run] 以上文件都没有真正写入' -ForegroundColor Yellow
	Write-Host "解包内容还在 $srcRoot" -ForegroundColor DarkGray
	exit 0
}

Step '5/5 覆盖写入'
foreach ($item in $added) {
	$dir = Split-Path -Parent $item.Destination
	if ($dir -ne '' -and -not (Test-Path -LiteralPath $dir)) { $null = New-Item -ItemType Directory -Path $dir -Force }
	Copy-Item -LiteralPath $item.Source -Destination $item.Destination -Force
}
foreach ($item in $modified) { Copy-Item -LiteralPath $item.Source -Destination $item.Destination -Force }
Good "已写入 $($added.Count + $modified.Count) 个文件"

$statusRes = $null
try {
	$statusOut = & git -C $ForkRoot status --short 2>&1
	if ($LASTEXITCODE -eq 0) { $statusRes = $statusOut }
} catch { }
if ($null -ne $statusRes -and (($statusRes | Out-String).Trim()) -ne '') {
	Write-Host ''
	Write-Host '当前 git 状态：' -ForegroundColor Cyan
	Write-Host (($statusRes | Out-String).TrimEnd())
}

Write-Host ''
Write-Host '接下来（脚本不会替你做）：' -ForegroundColor Yellow
if ($skippedPatched.Count -gt 0) {
	Write-Host '  1) 上游改过的文件已经盖进来了，但你改过的那几个（上面 ~ 那些）还是旧上游内容 + 我们的补丁，' -ForegroundColor DarkGray
	Write-Host '     需要用 .\scripts\port-upstream.ps1 做三方合并（或手工对照前一次提交的差异重贴）；' -ForegroundColor DarkGray
} else {
	Write-Host '  1) git diff 人工 review 上游改了什么；' -ForegroundColor DarkGray
}
Write-Host '  2) 升级 fork 的 package.json version 与 docs 里的版本号；' -ForegroundColor DarkGray
Write-Host '  3) 跑 npm test；4) git commit；5) .\deploy.ps1 后手动重启 DSH。' -ForegroundColor DarkGray
Write-Host "临时文件保留在 $workRoot" -ForegroundColor DarkGray
Write-Host ''
