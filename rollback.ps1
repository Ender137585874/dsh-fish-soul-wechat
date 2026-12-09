<#
rollback.ps1 —— 把 profile 里的 dsh-fish-soul 退回 npm 原版（默认 0.19.35）。

做的事：
  1. 把现在的 node_modules\dsh-fish-soul 备份到 backups\fish-soul\<时间戳>-before-rollback
     （如果它是指向 fork 的 junction，只删链接，fork 目录一个字节都不动）；
  2. 从下面按优先级找一份 npm 原版，搬回 node_modules\dsh-fish-soul：
       a. node_modules\dsh-fish-soul.npm-<RestoreVersion>（deploy.ps1 保留的那份）
       b. node_modules\dsh-fish-soul.npm-* 里任意一份
       c. backups\fish-soul\<时间戳> 里最新的一份
  3. 把 profile 的 package.json 依赖改回 <RestoreVersion>；
  4. 对恢复后的 lib 跑 node --check。

本脚本不会重启 DSH，也不会碰 fork 仓库里的 git 状态。

用法：
    powershell -NoProfile -ExecutionPolicy Bypass -File .\rollback.ps1
    powershell -NoProfile -ExecutionPolicy Bypass -File .\rollback.ps1 -RestoreVersion 0.19.35
    powershell -NoProfile -ExecutionPolicy Bypass -File .\rollback.ps1 -DryRun   # 只看计划
#>
param(
	# 要退回的 npm 版本
	[string]$RestoreVersion = '0.19.35',

	# DSH 桌面端 profile 目录（留空 = %DSH_HOME%\profiles\desktop，DSH_HOME 默认 %USERPROFILE%\dsh-home）
	[string]$ProfileDir = '',

	# 备份根目录（deploy.ps1 的 copy 模式也备份在这里；留空 = <DSH_HOME>\backups\fish-soul）
	[string]$BackupRoot = '',

	# 插件包名（上游叫 dsh-fish-soul，别随便改）
	[string]$PackageName = 'dsh-fish-soul',

	# 只打印将要做什么，不改任何东西
	[switch]$DryRun
)

$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }
$script:Utf8NoBom = New-Object System.Text.UTF8Encoding($false)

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

# ──────────────────────────── 路径 / 链接小工具 ────────────────────────────
function Get-NormalizedPath {
	param([string]$Path)
	$full = [System.IO.Path]::GetFullPath($Path)
	return $full.TrimEnd('\')
}

function Test-IsReparse {
	param([string]$Path)
	$item = Get-Item -LiteralPath $Path -Force
	return [bool]($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint)
}

function Get-LinkTargetPath {
	param([string]$Path)
	$item = Get-Item -LiteralPath $Path -Force
	if ($null -eq $item.Target) { return '' }
	$targets = @($item.Target)
	if ($targets.Count -eq 0) { return '' }
	if ($null -eq $targets[0]) { return '' }
	return [string]$targets[0]
}

# 只删链接本身，绝不动它指向的内容
function Remove-LinkOnly {
	param([string]$Path)
	$before = Get-LinkTargetPath $Path
	$null = & cmd.exe /c "rmdir `"$Path`""
	if ($LASTEXITCODE -ne 0) { throw "移除链接失败（cmd rmdir 返回 $LASTEXITCODE）：$Path" }
	if (Test-Path -LiteralPath $Path) { throw "移除链接后路径仍存在：$Path" }
	if ($before -ne '' -and -not (Test-Path -LiteralPath $before)) { throw "移除链接后目标不见了：$before" }
}

function Remove-PathSafely {
	param([string]$Path)
	if (-not (Test-Path -LiteralPath $Path)) { return }
	if (Test-IsReparse $Path) { Remove-LinkOnly $Path; return }
	Remove-Item -LiteralPath $Path -Recurse -Force
}

# 把源目录的「内容」拷进目标目录。别直接 Copy-Item 整个目录：目标已存在时会多套一层 <目标>\<源目录名>
function Copy-DirContents {
	param([string]$SourceDir, [string]$DestinationDir)
	if (-not (Test-Path -LiteralPath $DestinationDir)) { $null = New-Item -ItemType Directory -Path $DestinationDir -Force }
	foreach ($item in @(Get-ChildItem -LiteralPath $SourceDir -Force)) {
		Copy-Item -LiteralPath $item.FullName -Destination $DestinationDir -Recurse -Force
	}
}

function Get-DirPackageVersion {
	param([string]$Dir)
	$pkgPath = Join-Path $Dir 'package.json'
	if (-not (Test-Path -LiteralPath $pkgPath)) { return '' }
	try {
		$obj = Get-Content -LiteralPath $pkgPath -Raw -Encoding UTF8 | ConvertFrom-Json
		return [string]$obj.version
	} catch {
		return ''
	}
}

function Set-ProfileDependency {
	param([string]$PkgPath, [string]$Name, [string]$Value, [bool]$Simulate)
	$text = [System.IO.File]::ReadAllText($PkgPath)
	$pattern = '("' + [System.Text.RegularExpressions.Regex]::Escape($Name) + '"\s*:\s*")([^"]*)(")'
	$match = [System.Text.RegularExpressions.Regex]::Match($text, $pattern)
	if (-not $match.Success) { throw "profile 的 package.json 里找不到依赖 $Name" }
	$valueGroup = $match.Groups[2]
	if ($valueGroup.Value -eq $Value) { return $false }
	if ($Simulate) { return $true }
	$newText = $text.Substring(0, $valueGroup.Index) + $Value + $text.Substring($valueGroup.Index + $valueGroup.Length)
	[System.IO.File]::WriteAllText($PkgPath, $newText, $script:Utf8NoBom)
	return $true
}

function Test-JsSyntax {
	param([string]$LibDir)
	$bad = @()
	if (-not (Test-Path -LiteralPath $LibDir)) { return [pscustomobject]@{ Total = 0; Bad = $bad } }
	$files = @(Get-ChildItem -LiteralPath $LibDir -Recurse -Filter '*.js' -File)
	foreach ($file in $files) {
		$out = & node --check $file.FullName 2>&1
		if ($LASTEXITCODE -ne 0) {
			$msg = ''
			if ($null -ne $out) { $msg = (($out | Out-String).Trim()) }
			$bad += [pscustomobject]@{ File = $file.FullName; Message = $msg }
		}
	}
	return [pscustomobject]@{ Total = $files.Count; Bad = $bad }
}

# ──────────────────────────── 参数归一 ────────────────────────────
# 留空就按 DSH_HOME 推导（默认 %USERPROFILE%\dsh-home）
$dshHome = if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path $env:USERPROFILE 'dsh-home' }
if ([string]::IsNullOrWhiteSpace($ProfileDir)) { $ProfileDir = Join-Path $dshHome 'profiles\desktop' }
if ([string]::IsNullOrWhiteSpace($BackupRoot)) { $BackupRoot = Join-Path $dshHome 'backups\fish-soul' }
$ProfileDir = Get-NormalizedPath $ProfileDir
$BackupRoot = Get-NormalizedPath $BackupRoot

Write-Host ''
Write-Host '──── dsh-fish-soul 回退到 npm 原版 ────' -ForegroundColor Cyan
Say "目标版本 : $RestoreVersion"
Say "profile  : $ProfileDir"
if ($DryRun) { Attention 'DryRun：只打印计划，不会改动任何文件/链接' }

Step '1/5 检查 profile 与当前状态'

if (-not (Test-Path -LiteralPath $ProfileDir)) { Fail "profile 目录不存在：$ProfileDir" }
$profilePkgPath = Join-Path $ProfileDir 'package.json'
if (-not (Test-Path -LiteralPath $profilePkgPath)) { Fail "profile 里没有 package.json：$profilePkgPath" }
$nodeModules = Join-Path $ProfileDir 'node_modules'
if (-not (Test-Path -LiteralPath $nodeModules)) { Fail "profile 里没有 node_modules：$nodeModules" }

$target = Join-Path $nodeModules $PackageName
$targetExists = Test-Path -LiteralPath $target
$targetIsLink = $false
$targetLinkTo = ''
$targetVersion = ''
if ($targetExists) {
	$targetIsLink = Test-IsReparse $target
	if ($targetIsLink) {
		$targetLinkTo = Get-LinkTargetPath $target
		Say "当前是 junction → $targetLinkTo"
	} else {
		$targetVersion = Get-DirPackageVersion $target
		Say "当前是实体目录（版本 '$targetVersion'）"
	}
} else {
	Say '当前不存在（上次已经回退过？）'
}

Step '2/5 找一份 npm 原版'
$source = ''
$sourceKind = ''
$preferred = Join-Path $nodeModules ("$PackageName.npm-" + $RestoreVersion)
if (Test-Path -LiteralPath $preferred) {
	$source = $preferred
	$sourceKind = '保留的 npm 原版目录'
} else {
	$siblings = @(Get-ChildItem -LiteralPath $nodeModules -Directory -Filter ("$PackageName.npm-*") -ErrorAction SilentlyContinue)
	if ($siblings.Count -gt 0) {
		$source = $siblings[0].FullName
		$sourceKind = 'node_modules 里的另一份 .npm-* 目录'
	} elseif (Test-Path -LiteralPath $BackupRoot) {
		$candidates = @(Get-ChildItem -LiteralPath $BackupRoot -Directory -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending)
		foreach ($cand in $candidates) {
			$ver = Get-DirPackageVersion $cand.FullName
			if ($ver -ne '') {
				$source = $cand.FullName
				$sourceKind = "备份目录里最新的一份（$ver）"
				break
			}
		}
	}
}
if ($source -eq '') {
	Write-Host ''
	Attention "没找到可用的 npm 原版（既没有 $PackageName.npm-$RestoreVersion，也没有 $BackupRoot 下的备份）"
	Write-Host '  可以手动装回来（会覆盖 profile 依赖声明，之后记得重新部署 fork）：' -ForegroundColor Yellow
	Write-Host "    cd `"$ProfileDir`"" -ForegroundColor DarkGray
	Write-Host "    npm install $PackageName@$RestoreVersion" -ForegroundColor DarkGray
	exit 1
}
Say "来源 : $source"
Say "形式 : $sourceKind"
$sourceVersion = Get-DirPackageVersion $source
if ($sourceVersion -eq '') { Attention '这份来源没有 package.json（可能不是完整的插件目录），继续但请自行确认' }

Step '3/5 备份当前目录'
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$backupDir = Join-Path $BackupRoot ("$stamp-before-rollback")
if (-not $targetExists) {
	Say '当前没有目录，跳过备份'
} elseif ($targetIsLink) {
	Say "当前是 junction：只拆链接，不备份（fork 本体不动：$targetLinkTo）"
	if (-not $DryRun) { Remove-LinkOnly $target; Good '已拆掉 junction' }
} else {
	if ($DryRun) {
		Say "[dry-run] 会把 $target 整份复制到 $backupDir"
	} else {
		$null = New-Item -ItemType Directory -Path $backupDir -Force
		Copy-DirContents -SourceDir $target -DestinationDir $backupDir
		Good "已备份到 $backupDir"
		Remove-PathSafely $target
		Good '旧目录已清掉'
	}
}

Step '4/5 把 npm 原版放回 node_modules'
if ($DryRun) {
	Say "[dry-run] 会从 $source 恢复成 $target"
} else {
	if ($sourceKind -eq '保留的 npm 原版目录') {
		# 同目录内改名：快，且不会有复制残渣
		Move-Item -LiteralPath $source -Destination $target -ErrorAction Stop
		Good "已把 $source 改名为 $target"
	} else {
		if (Test-Path -LiteralPath $target) { Remove-PathSafely $target }
		Copy-DirContents -SourceDir $source -DestinationDir $target
		Good "已从 $source 复制到 $target"
	}
}

Step '5/5 改回 profile 依赖并校验语法'
$changed = Set-ProfileDependency -PkgPath $profilePkgPath -Name $PackageName -Value $RestoreVersion -Simulate $DryRun.IsPresent
if ($DryRun) {
	Say "[dry-run] dependencies.$PackageName → $RestoreVersion"
} elseif ($changed) {
	Good "dependencies.$PackageName → $RestoreVersion"
} else {
	Good "dependencies.$PackageName 已经是 $RestoreVersion"
}

if ($DryRun) {
	Say '[dry-run] 会跳过 node --check（环境没变）'
} else {
	$check = Test-JsSyntax -LibDir (Join-Path $target 'lib')
	if ($check.Bad.Count -gt 0) {
		Write-Host ''
		foreach ($item in $check.Bad) {
			Write-Host "  [坏] $($item.File)" -ForegroundColor Red
			Write-Host "       $($item.Message)" -ForegroundColor DarkGray
		}
		Attention '恢复后的 npm 原版也有 .js 过不了 node --check —— 多半是这份副本本身不完整'
		Write-Host "  旧目录备份在 $backupDir，可手动拷回" -ForegroundColor Yellow
		exit 1
	}
	Good "$($check.Total) 个 .js 全部通过"
}

Step '完成'
if ($DryRun) {
	Say '当前生效版本 : （dry-run，未生效）'
} else {
	Say "当前生效版本 : $RestoreVersion（npm 原版实体目录）"
}
Say "加载路径     : $target"
if (-not $DryRun) { Say "旧目录备份   : $backupDir" }

Write-Host ''
Write-Host '下一步：手动重启 DSH 桌面端（本脚本不会自动重启）。' -ForegroundColor Yellow
Write-Host '  实测 Start-Process 起的进程会被宿主回收，要用 Invoke-CimMethod Win32_Process Create。' -ForegroundColor DarkGray
Write-Host '想再切回 fork： .\deploy.ps1' -ForegroundColor DarkGray
Write-Host ''
