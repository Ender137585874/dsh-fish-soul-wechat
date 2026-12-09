<#
deploy.ps1 —— 把本 fork（dsh-soul-wechat）装进 DSH 桌面端 profile。

两种模式：
  -Mode link（默认）
      保证 <profile>\node_modules\dsh-fish-soul 是指向本 fork 的 junction，
      并把 profile 的 package.json 里依赖写成 link:<fork 路径>。
      好处：改 lib\*.js 不用重装，重启 DSH 就生效。
  -Mode copy
      不用 junction，把 fork 的 lib\、cordis.patch.yml、package.json 复制覆盖进
      <profile>\node_modules\dsh-fish-soul（整目录先备份到 backups\fish-soul\<时间戳>）。
      用途：junction 被 pnpm/npm 冲掉时的临时方案；缺点是每次改代码都要重跑本脚本。

两种模式都会对 node_modules\dsh-fish-soul\lib 下所有 .js 跑 node --check，
有语法错就停下来并提示怎么回退。

本脚本不会重启 DSH，也不会碰 fork 的 git 状态。

用法：
    powershell -NoProfile -ExecutionPolicy Bypass -File .\deploy.ps1
    powershell -NoProfile -ExecutionPolicy Bypass -File .\deploy.ps1 -Mode copy
    powershell -NoProfile -ExecutionPolicy Bypass -File .\deploy.ps1 -DryRun   # 只看计划
#>
param(
	# link = junction 指向 fork（默认）；copy = 复制文件覆盖
	[ValidateSet('link', 'copy')]
	[string]$Mode = 'link',

	# 本 fork 的仓库根（默认脚本所在目录）
	[string]$ForkRoot = '',

	# DSH 桌面端 profile 目录（留空 = %DSH_HOME%\profiles\desktop，DSH_HOME 默认 %USERPROFILE%\dsh-home）
	[string]$ProfileDir = '',

	# copy 模式整目录备份的根目录（留空 = <DSH_HOME>\backups\fish-soul）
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

function Test-SamePath {
	param([string]$A, [string]$B)
	if ([string]::IsNullOrWhiteSpace($A) -or [string]::IsNullOrWhiteSpace($B)) { return $false }
	return [string]::Equals((Get-NormalizedPath $A), (Get-NormalizedPath $B), [System.StringComparison]::OrdinalIgnoreCase)
}

# junction / 符号链接（重解析点）判定：PS 5.1 下 junction 的 Attributes 带 ReparsePoint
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

# 只删链接本身，绝不动它指向的内容：用 cmd 的 rmdir（不带 /s，实体非空目录会直接失败而不是删内容）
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

# 只改 profile package.json 里某一条依赖的值，其余文本（缩进、顺序、注释）原样保留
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

# 对目录下所有 .js 跑 node --check
function Test-JsSyntax {
	param([string]$LibDir, [string]$Label)
	$bad = @()
	$files = @(Get-ChildItem -LiteralPath $LibDir -Recurse -Filter '*.js' -File)
	if ($files.Count -eq 0) { return [pscustomobject]@{ Total = 0; Bad = $bad; Label = $Label } }
	foreach ($file in $files) {
		$out = & node --check $file.FullName 2>&1
		if ($LASTEXITCODE -ne 0) {
			$msg = ''
			if ($null -ne $out) { $msg = (($out | Out-String).Trim()) }
			$bad += [pscustomobject]@{ File = $file.FullName; Message = $msg }
		}
	}
	return [pscustomobject]@{ Total = $files.Count; Bad = $bad; Label = $Label }
}

# ──────────────────────────── 参数归一 ────────────────────────────
if ([string]::IsNullOrWhiteSpace($ForkRoot)) { $ForkRoot = $PSScriptRoot }
if ([string]::IsNullOrWhiteSpace($ForkRoot)) { Fail '拿不到脚本所在目录，请显式传 -ForkRoot' }
$ForkRoot = Get-NormalizedPath $ForkRoot
# 留空就按 DSH_HOME 推导（默认 %USERPROFILE%\dsh-home）
$dshHome = if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path $env:USERPROFILE 'dsh-home' }
if ([string]::IsNullOrWhiteSpace($ProfileDir)) { $ProfileDir = Join-Path $dshHome 'profiles\desktop' }
if ([string]::IsNullOrWhiteSpace($BackupRoot)) { $BackupRoot = Join-Path $dshHome 'backups\fish-soul' }
$ProfileDir = Get-NormalizedPath $ProfileDir
$BackupRoot = Get-NormalizedPath $BackupRoot

Write-Host ''
Write-Host '──── dsh-soul-wechat 部署 ────' -ForegroundColor Cyan
Say "模式        : $Mode"
Say "fork 仓库   : $ForkRoot"
Say "profile     : $ProfileDir"
Say "包名        : $PackageName"
if ($DryRun) { Attention 'DryRun：只打印计划，不会改动任何文件/链接' }

Step '1/6 检查 fork 与 profile'

$forkPkgPath = Join-Path $ForkRoot 'package.json'
$forkLibIndex = Join-Path $ForkRoot 'lib\index.js'
if (-not (Test-Path -LiteralPath $forkPkgPath)) { Fail "fork 里没有 package.json：$forkPkgPath" }
if (-not (Test-Path -LiteralPath $forkLibIndex)) { Fail "fork 里没有 lib\index.js：$forkLibIndex" }

$forkPkg = Get-Content -LiteralPath $forkPkgPath -Raw -Encoding UTF8 | ConvertFrom-Json
$forkVersion = [string]$forkPkg.version
if ([string]$forkPkg.name -ne $PackageName) {
	Fail "fork 的 package.json name 是 '$($forkPkg.name)'，不是 '$PackageName'，先确认目录没弄错"
}
Good "fork 版本 $forkVersion"

if (-not (Test-Path -LiteralPath $ProfileDir)) { Fail "profile 目录不存在：$ProfileDir" }
$profilePkgPath = Join-Path $ProfileDir 'package.json'
if (-not (Test-Path -LiteralPath $profilePkgPath)) { Fail "profile 里没有 package.json：$profilePkgPath" }
$nodeModules = Join-Path $ProfileDir 'node_modules'
if (-not (Test-Path -LiteralPath $nodeModules)) { Fail "profile 里没有 node_modules：$nodeModules" }

$target = Join-Path $nodeModules $PackageName

Step '2/6 看 node_modules 里现在是什么'

$targetExists = Test-Path -LiteralPath $target
$targetIsLink = $false
$targetLinkTo = ''
$targetVersion = ''
if ($targetExists) {
	$targetIsLink = Test-IsReparse $target
	if ($targetIsLink) {
		$targetLinkTo = Get-LinkTargetPath $target
		Say "现在是 junction → $targetLinkTo"
	} else {
		$targetVersion = Get-DirPackageVersion $target
		Say "现在是实体目录（版本 '$targetVersion'）"
	}
} else {
	Say '现在不存在（首次部署）'
}

# 这个 fork 自己要能过 node --check，否则一切免谈
Step '3/6 fork 自身语法自检（node --check）'
$forkCheck = Test-JsSyntax -LibDir (Join-Path $ForkRoot 'lib') -Label 'fork'
if ($forkCheck.Bad.Count -gt 0) {
	Write-Host ''
	foreach ($item in $forkCheck.Bad) {
		Write-Host "  [坏] $($item.File)" -ForegroundColor Red
		Write-Host "       $($item.Message)" -ForegroundColor DarkGray
	}
	Fail "fork 的 lib 里有 $($forkCheck.Bad.Count) 个 .js 过不了 node --check，先修代码再部署（当前环境未改动）"
}
Good "$($forkCheck.Total) 个 .js 全部通过"

# ──────────────────────────── 部署 ────────────────────────────
if ($Mode -eq 'link') {
	Step '4/6 建立 junction（link 模式）'
	if ($targetIsLink) {
		if (Test-SamePath $targetLinkTo $ForkRoot) {
			Good '已经指向本 fork，跳过'
		} else {
			Attention "junction 指向的是 $targetLinkTo，要改成 $ForkRoot"
			if ($DryRun) {
				Say "[dry-run] 会 rmdir 旧链接并重新建立"
			} else {
				Remove-LinkOnly $target
				$null = New-Item -ItemType Junction -Path $target -Target $ForkRoot -ErrorAction Stop
				Good '已重建 junction'
			}
		}
	} elseif ($targetExists) {
		# 实体目录先改名备份成 dsh-fish-soul.npm-<版本>，保留 npm 原版
		$backupName = ''
		if ($targetVersion -ne '') { $backupName = "$PackageName.npm-$targetVersion" } else { $backupName = "$PackageName.npm-unknown" }
		$backupPath = Join-Path $nodeModules $backupName
		if (Test-Path -LiteralPath $backupPath) {
			$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
			$backupPath = Join-Path $nodeModules "$PackageName.bak-$stamp"
		}
		if ($DryRun) {
			Say "[dry-run] 会把实体目录改名为 $backupPath"
			Say "[dry-run] 会建立 junction $target → $ForkRoot"
		} else {
			Move-Item -LiteralPath $target -Destination $backupPath -ErrorAction Stop
			Good "实体目录已备份为 $backupPath"
			$null = New-Item -ItemType Junction -Path $target -Target $ForkRoot -ErrorAction Stop
			Good "已建立 junction $target → $ForkRoot"
		}
	} else {
		if ($DryRun) {
			Say "[dry-run] 会建立 junction $target → $ForkRoot"
		} else {
			$null = New-Item -ItemType Junction -Path $target -Target $ForkRoot -ErrorAction Stop
			Good "已建立 junction $target → $ForkRoot"
		}
	}

	Step '5/6 把 profile 依赖写成 link: 形态'
	$depValue = 'link:' + ($ForkRoot -replace '\\', '/')
	$changed = Set-ProfileDependency -PkgPath $profilePkgPath -Name $PackageName -Value $depValue -Simulate $DryRun.IsPresent
	if ($DryRun) {
		Say "[dry-run] dependencies.$PackageName → $depValue"
	} elseif ($changed) {
		Good "dependencies.$PackageName → $depValue"
	} else {
		Good "dependencies.$PackageName 已经是 $depValue"
	}
} else {
	Step '4/6 备份并换成实体目录（copy 模式）'
	$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
	$backupDir = Join-Path $BackupRoot ("$stamp-npm-" + $targetVersion)
	if ($targetIsLink) {
		Attention "当前是 junction（指向 $targetLinkTo）：copy 模式会先拆掉链接（只删链接，fork 内容不动）"
		if ($DryRun) {
			Say '[dry-run] 会 rmdir 这个 junction'
		} else {
			Remove-LinkOnly $target
			Good '已拆掉 junction'
		}
	} elseif ($targetExists) {
		if ($DryRun) {
			Say "[dry-run] 会把现有实体目录整份备份到 $backupDir"
			Say '[dry-run] 然后删掉旧目录重建'
		} else {
			$null = New-Item -ItemType Directory -Path $backupDir -Force
			Copy-DirContents -SourceDir $target -DestinationDir $backupDir
			Good "已备份到 $backupDir"
			Remove-PathSafely $target
			Good '旧目录已删除'
		}
	}

	Step '5/6 复制 lib\ + cordis.patch.yml + package.json'
	if ($DryRun) {
		Say "[dry-run] 会复制 $ForkRoot\lib → $target\lib"
		Say "[dry-run] 会复制 cordis.patch.yml、package.json → $target\"
	} else {
		if (-not (Test-Path -LiteralPath $target)) { $null = New-Item -ItemType Directory -Path $target -Force }
		$srcLib = Join-Path $ForkRoot 'lib'
		$dstLib = Join-Path $target 'lib'
		if (Test-Path -LiteralPath $dstLib) { Remove-PathSafely $dstLib }
		Copy-Item -LiteralPath $srcLib -Destination $target -Recurse -Force
		Copy-Item -LiteralPath (Join-Path $ForkRoot 'cordis.patch.yml') -Destination $target -Force
		Copy-Item -LiteralPath $forkPkgPath -Destination $target -Force
		Good "已复制到 $target（$forkVersion）"
	}
	Attention 'copy 模式不改 profile 依赖；注意 npm/pnpm install 会把这份复制目录当成脏数据冲掉'
}

# ──────────────────────────── 部署后校验 ────────────────────────────
Step '6/6 校验 node_modules\dsh-fish-soul\lib 语法'
if ($DryRun) {
	Say '[dry-run] 会跳过校验（环境没变）'
} else {
	$nodeCheck = Test-JsSyntax -LibDir (Join-Path $target 'lib') -Label 'target'
	if ($nodeCheck.Bad.Count -gt 0) {
		Write-Host ''
		foreach ($item in $nodeCheck.Bad) {
			Write-Host "  [坏] $($item.File)" -ForegroundColor Red
			Write-Host "       $($item.Message)" -ForegroundColor DarkGray
		}
		Write-Host ''
		Write-Host '部署后的代码过不了 node --check，建议立刻回退：' -ForegroundColor Yellow
		Write-Host '  powershell -NoProfile -ExecutionPolicy Bypass -File .\rollback.ps1' -ForegroundColor Yellow
		Write-Host "（copy 模式的旧目录备份在 $BackupRoot）" -ForegroundColor Yellow
		exit 1
	}
	Good "$($nodeCheck.Total) 个 .js 全部通过"
}

# ──────────────────────────── 收尾 ────────────────────────────
$effective = ''
if ($DryRun) {
	$effective = '（dry-run，未生效）'
} elseif ($Mode -eq 'link') {
	$effective = "$forkVersion（junction → fork 工作区，改代码重启即生效）"
} else {
	$effective = "$forkVersion（实体目录副本，改代码需重跑 deploy.ps1）"
}

Step '完成'
Say "当前生效版本 : $effective"
Say "加载路径     : $target"
if ($Mode -eq 'link' -and -not $DryRun) { Say "指向         : $ForkRoot" }
Say "日志/soul.db : 由 DSH 宿主管理，本脚本不碰"

Write-Host ''
Write-Host '下一步：手动重启 DSH 桌面端（本脚本不会自动重启）。' -ForegroundColor Yellow
Write-Host '  实测 Start-Process 起的进程会被宿主回收，要用 Invoke-CimMethod：' -ForegroundColor DarkGray
Write-Host '    Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = ' -ForegroundColor DarkGray
Write-Host '      按你机器上的路径启动 DSH 桌面端（本脚本不猜安装位置）' -ForegroundColor DarkGray
Write-Host ''
Write-Host '重启后在 DSH 设置页 → 鱼（fish-soul）→ 微信渠道 里勾启启用、填主人微信 id 与白名单。' -ForegroundColor DarkGray
Write-Host '要退回 npm 原版： .\rollback.ps1' -ForegroundColor DarkGray
Write-Host ''
