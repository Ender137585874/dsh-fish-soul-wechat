<#
port-upstream.ps1 —— 把上游 dsh-fish-soul 更新「三方合并」进本 fork，保留我们加的微信改动。

思路（和手工做过、验证可用的那套一致）：
  a) npm pack 取「打补丁前的上游基线」（= 本仓库根提交里的上游版本，默认 0.19.44）并解包；
  b) 从当前工作区（缺了就从 HEAD）取「我们改过的文件」作为 ours；
  c) 对 docs\FORK-FILES.md 里登记的每个「修改」文件跑
        git merge-file -p --diff3 -L ours -L base -L upstream
     「新增」文件不动（上游没有就保持原样，上游也有同名文件就报冲突）；
  d) 有冲突就**停下来**，只把带冲突标记的结果写进临时目录供你查看，工作区一个字都不改；
  e) 无冲突才写回工作区（UTF-8 无 BOM、保留结尾换行），逐个跑 node --check，
     然后提示你人工 review + 自己 git commit。

用法：
    powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\port-upstream.ps1
    powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\port-upstream.ps1 -TargetVersion 0.19.50
    powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\port-upstream.ps1 -DryRun
    powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\port-upstream.ps1 -BaseRef 2a3b05b

注意：本脚本不会 git commit，也不会重启 DSH。
#>
param(
	# 要合入的上游版本；留空 = npm registry 上的最新版
	[string]$TargetVersion = '',

	# 基线提交（默认取仓库的第一个根提交，也就是「上游原样导进来」那一次）
	[string]$BaseRef = '',

	# fork 仓库根（默认脚本的上一级目录）
	[string]$ForkRoot = '',

	# 改动清单文件（默认 <fork>\docs\FORK-FILES.md）
	[string]$FilesDoc = '',

	# 只跑合并、不写回工作区
	[switch]$DryRun,

	# 允许往更旧的版本合（默认拦住：那等于把上游 0.19.44 的改动退回去）
	[switch]$AllowDowngrade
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

# ──────────────────────────── 外部进程调用（UTF-8 抓 stdout，不经过 PowerShell 的管道编码） ────────────────────────────
# 外部命令的 stdout/stderr 中转文件放这里（必须在任何 Invoke-Exe 之前建好）
$script:ioDir = Join-Path $env:TEMP ('dsh-port-upstream-io-' + (Get-Date -Format 'yyyyMMdd-HHmmss'))
if (-not (Test-Path -LiteralPath $script:ioDir)) { $null = New-Item -ItemType Directory -Path $script:ioDir -Force }

function Quote-Arg {
	param([string]$Value)
	if ($Value -match '[\s"]') {
		$escaped = $Value -replace '"', '\"'
		return '"' + $escaped + '"'
	}
	return $Value
}

# 调外部命令：stdout/stderr 用 cmd 重定向到临时文件再读。
# 🔴 不要用 RedirectStandardOutput 管道 + ReadToEnd：npm pack 会往 stderr 刷几百行 notice，
#    管道缓冲区（4KB）写满后子进程卡住、父进程还在读 stdout —— 就是死锁（实测 npm pack 会挂住）。
function Invoke-Exe {
	param([string]$File, [string[]]$ArgList, [string]$WorkDir = '')
	$stamp = [guid]::NewGuid().ToString('N')
	$outFile = Join-Path $script:ioDir ($stamp + '.out')
	$errFile = Join-Path $script:ioDir ($stamp + '.err')
	$parts = @()
	foreach ($a in $ArgList) { $parts += (Quote-Arg $a) }
	$inner = (Quote-Arg $File) + ' ' + ($parts -join ' ')
	$psi = New-Object System.Diagnostics.ProcessStartInfo
	$psi.FileName = $env:ComSpec
	$psi.Arguments = '/c ' + $inner + ' > ' + (Quote-Arg $outFile) + ' 2> ' + (Quote-Arg $errFile)
	if ($WorkDir -ne '') { $psi.WorkingDirectory = $WorkDir }
	$psi.UseShellExecute = $false
	$psi.CreateNoWindow = $true
	$proc = [System.Diagnostics.Process]::Start($psi)
	$proc.WaitForExit()
	$exitCode = $proc.ExitCode
	$out = ''
	if (Test-Path -LiteralPath $outFile) { $out = [System.IO.File]::ReadAllText($outFile, [System.Text.Encoding]::UTF8) }
	$err = ''
	if (Test-Path -LiteralPath $errFile) { $err = [System.IO.File]::ReadAllText($errFile, [System.Text.Encoding]::UTF8) }
	Remove-Item -LiteralPath $outFile, $errFile -Force -ErrorAction SilentlyContinue
	return [pscustomobject]@{ ExitCode = $exitCode; Out = $out; Err = $err }
}

# npm 在 Windows 上其实是 npm.cmd，借 cmd 起（Invoke-Exe 内部本来就是 cmd，这里只是省一次手写）
function Invoke-Npm {
	param([string[]]$ArgList, [string]$WorkDir = '')
	return Invoke-Exe -File 'npm' -ArgList $ArgList -WorkDir $WorkDir
}

# ──────────────────────────── 小工具 ────────────────────────────
function Get-NormalizedPath {
	param([string]$Path)
	$full = [System.IO.Path]::GetFullPath($Path)
	return $full.TrimEnd('\')
}

function Read-TextFile {
	param([string]$Path)
	return [System.IO.File]::ReadAllText($Path)
}

# 写回一律 UTF-8 无 BOM（PS 5 的 Set-Content -Encoding UTF8 会带 BOM，不能用），并保证结尾有换行
function Write-TextFileNoBom {
	param([string]$Path, [string]$Text)
	if (-not $Text.EndsWith("`n")) { $Text = $Text + "`n" }
	$dir = Split-Path -Parent $Path
	if ($dir -ne '' -and -not (Test-Path -LiteralPath $dir)) { $null = New-Item -ItemType Directory -Path $dir -Force }
	[System.IO.File]::WriteAllText($Path, $Text, $script:Utf8NoBom)
}

# 从 Docs 里那张表读出要合并的文件清单；含「计划中」的行跳过
function Import-ForkFileList {
	param([string]$Path)
	if (-not (Test-Path -LiteralPath $Path)) { Fail "找不到改动清单：$Path" }
	$entries = @()
	foreach ($line in (Get-Content -LiteralPath $Path -Encoding UTF8)) {
		$text = $line.Trim()
		if (-not $text.StartsWith('|')) { continue }
		if ($text -match '计划中') { continue }
		$cells = $text.Trim('|').Split('|')
		if ($cells.Count -lt 2) { continue }
		$match = [regex]::Match($cells[0], '`([^`]+)`')
		if (-not $match.Success) { continue }
		$rel = $match.Groups[1].Value.Trim()
		if ($rel -eq '') { continue }
		$rel = $rel -replace '\\', '/'
		$type = '修改'
		if ($cells[1] -match '新增') { $type = '新增' }
		$entries += [pscustomobject]@{ Path = $rel; Type = $type }
	}
	return $entries
}

function Test-DirHasFile {
	param([string]$Dir, [string]$RelativePath)
	if ($Dir -eq '') { return $false }
	return (Test-Path -LiteralPath (Join-Path $Dir ($RelativePath -replace '/', '\')))
}

# 从解包出来的 npm 包目录里整体拷出一个文件
function Copy-BaseFile {
	param([string]$SourceDir, [string]$RelativePath, [string]$Destination)
	$src = Join-Path $SourceDir ($RelativePath -replace '/', '\')
	Write-TextFileNoBom -Path $Destination -Text (Read-TextFile $src)
}

# ──────────────────────────── 参数归一 ────────────────────────────
if ([string]::IsNullOrWhiteSpace($ForkRoot)) {
	$parent = Split-Path -Parent $PSScriptRoot
	if ($parent -ne '') { $ForkRoot = $parent } else { $ForkRoot = $PSScriptRoot }
}
$ForkRoot = Get-NormalizedPath $ForkRoot
if ([string]::IsNullOrWhiteSpace($FilesDoc)) { $FilesDoc = Join-Path $ForkRoot 'docs\FORK-FILES.md' }

Write-Host ''
Write-Host '──── 上游 dsh-fish-soul 三方合并 ────' -ForegroundColor Cyan
Say "fork 仓库 : $ForkRoot"
Say "改动清单  : $FilesDoc"
if ($DryRun) { Attention 'DryRun：只跑合并，不写回工作区' }

Step '1/7 环境自检'

if (-not (Test-Path -LiteralPath (Join-Path $ForkRoot 'package.json'))) { Fail "fork 里没有 package.json：$ForkRoot" }

$topRes = Invoke-Exe -File 'git' -ArgList @('rev-parse', '--show-toplevel') -WorkDir $ForkRoot
if ($topRes.ExitCode -ne 0) { Fail "这不是一个 git 工作区：$ForkRoot（$($topRes.Err.Trim())）" }

$gitVersionRes = Invoke-Exe -File 'git' -ArgList @('--version')
Say ($gitVersionRes.Out.Trim())

$entries = Import-ForkFileList -Path $FilesDoc
if ($entries.Count -eq 0) { Fail "改动清单里没读到任何文件行：$FilesDoc" }
Say "清单里登记了 $($entries.Count) 个文件"

# 基线提交：默认仓库的第一个根提交（= 上游原样导入那次）
if ([string]::IsNullOrWhiteSpace($BaseRef)) {
	$rootRes = Invoke-Exe -File 'git' -ArgList @('rev-list', '--max-parents=0', 'HEAD') -WorkDir $ForkRoot
	if ($rootRes.ExitCode -ne 0) { Fail "取基线提交失败：$($rootRes.Err.Trim())" }
	$rootLines = @($rootRes.Out -split "`r?`n" | Where-Object { $_.Trim() -ne '' })
	if ($rootLines.Count -eq 0) { Fail '拿不到仓库的根提交' }
	$BaseRef = $rootLines[0].Trim()
	Say "基线提交（自动）: $BaseRef"
} else {
	Say "基线提交（指定）: $BaseRef"
}

$basePkgRes = Invoke-Exe -File 'git' -ArgList @('show', ($BaseRef + ':package.json')) -WorkDir $ForkRoot
if ($basePkgRes.ExitCode -ne 0) { Fail "基线提交里读不到 package.json：$($basePkgRes.Err.Trim())" }
$baseVersionMatch = [regex]::Match($basePkgRes.Out, '"version"\s*:\s*"([^"]+)"')
if (-not $baseVersionMatch.Success) { Fail '基线 package.json 里没找到 version 字段' }
$BaseVersion = $baseVersionMatch.Groups[1].Value
Say "上游基线版本: $BaseVersion"

Step '2/7 确定目标版本'
if ([string]::IsNullOrWhiteSpace($TargetVersion)) {
	$viewRes = Invoke-Npm -ArgList @('view', 'dsh-fish-soul', 'version') -WorkDir $ForkRoot
	if ($viewRes.ExitCode -ne 0) { Fail "npm view 失败（网络/registry 问题）：$($viewRes.Err.Trim())" }
	$viewLines = @($viewRes.Out -split "`r?`n" | Where-Object { $_.Trim() -ne '' })
	if ($viewLines.Count -eq 0) { Fail 'npm view 没返回版本号' }
	$TargetVersion = $viewLines[$viewLines.Count - 1].Trim()
	Say "目标版本（npm 最新）: $TargetVersion"
} else {
	Say "目标版本（指定）: $TargetVersion"
}

if ($TargetVersion -eq $BaseVersion) {
	Write-Host ''
	Write-Host "上游最新版本还是 $BaseVersion，和当前基线一样，没有可合的内容。" -ForegroundColor Green
	Write-Host '（如果上游是用 zip 手工更新、npm 还没发版，改用 scripts\fetch-upstream-zip.ps1）' -ForegroundColor DarkGray
	exit 0
}

# 目标比基线旧 = 会把上游改动退回去（自己手滑写错版本号时最危险），默认拦住
$targetVer = $null
$baseVer = $null
try { $targetVer = [version]$TargetVersion } catch { $targetVer = $null }
try { $baseVer = [version]$BaseVersion } catch { $baseVer = $null }
if ($null -ne $targetVer -and $null -ne $baseVer -and $targetVer -lt $baseVer -and -not $AllowDowngrade) {
	Fail "目标版本 $TargetVersion 比当前基线 $BaseVersion 旧：合并会把上游 0.19.44 的改动退回去。`n确认要这么做（例如专门回退某个上游改动）请加 -AllowDowngrade。"
}

Step '3/7 准备临时目录并下载上游包'

$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$workRoot = Join-Path $env:TEMP ("dsh-port-upstream-$stamp")
$baseTgzDir = Join-Path $workRoot 'base-tgz'
$baseExtract = Join-Path $workRoot 'base-extract'
$upTgzDir = Join-Path $workRoot 'up-tgz'
$upExtract = Join-Path $workRoot 'up-extract'
$oursDir = Join-Path $workRoot 'ours'
$mergeDir = Join-Path $workRoot 'merged'
foreach ($d in @($workRoot, $baseTgzDir, $baseExtract, $upTgzDir, $upExtract, $oursDir, $mergeDir)) {
	$null = New-Item -ItemType Directory -Path $d -Force
}
Say "临时目录: $workRoot"

# a) 基线包（ours 的对照物）
$baseDir = ''
$basePack = Invoke-Npm -ArgList @('pack', "dsh-fish-soul@$BaseVersion", '--pack-destination', $baseTgzDir) -WorkDir $ForkRoot
if ($basePack.ExitCode -ne 0) {
	Attention "npm pack dsh-fish-soul@$BaseVersion 失败，base 改用 git show ${BaseRef}:<文件>"
	Attention ($basePack.Err.Trim())
} else {
	$baseTgzs = @(Get-ChildItem -LiteralPath $baseTgzDir -Filter '*.tgz' -File)
	if ($baseTgzs.Count -eq 0) {
		Attention 'npm pack 没产出 .tgz，base 改用 git show'
	} else {
		$tarRes = Invoke-Exe -File 'tar' -ArgList @('-xzf', $baseTgzs[0].FullName, '-C', $baseExtract)
		if ($tarRes.ExitCode -ne 0) {
			Attention "解包基线包失败：$($tarRes.Err.Trim())"
		} else {
			$candidate = Join-Path $baseExtract 'package'
			if (Test-Path -LiteralPath $candidate) {
				$baseDir = $candidate
				Good "基线包已解包：$baseDir"
			}
		}
	}
}

# b) 上游目标包
$upPack = Invoke-Npm -ArgList @('pack', "dsh-fish-soul@$TargetVersion", '--pack-destination', $upTgzDir) -WorkDir $ForkRoot
if ($upPack.ExitCode -ne 0) { Fail "npm pack dsh-fish-soul@$TargetVersion 失败：$($upPack.Err.Trim())" }
$upTgzs = @(Get-ChildItem -LiteralPath $upTgzDir -Filter '*.tgz' -File)
if ($upTgzs.Count -eq 0) { Fail 'npm pack 目标版本没产出 .tgz' }
$upTarRes = Invoke-Exe -File 'tar' -ArgList @('-xzf', $upTgzs[0].FullName, '-C', $upExtract)
if ($upTarRes.ExitCode -ne 0) { Fail "解包目标版本失败：$($upTarRes.Err.Trim())" }
$upDir = Join-Path $upExtract 'package'
if (-not (Test-Path -LiteralPath $upDir)) { Fail "解包结果里没有 package 目录：$upExtract" }
Good "上游 $TargetVersion 已解包：$upDir"

Step '4/7 逐个文件三方合并'

$conflicts = @()
$applied = @()
$skipped = @()
$unchanged = @()

foreach ($entry in $entries) {
	$rel = $entry.Path
	$relWin = $rel -replace '/', '\'

	# ours：优先用工作区当前内容（你可能正改到一半），没有就从 HEAD 取
	$oursPath = Join-Path $oursDir $relWin
	$localPath = Join-Path $ForkRoot $relWin
	if (Test-Path -LiteralPath $localPath) {
		Write-TextFileNoBom -Path $oursPath -Text (Read-TextFile $localPath)
	} else {
		$showRes = Invoke-Exe -File 'git' -ArgList @('show', ('HEAD:' + $rel)) -WorkDir $ForkRoot
		if ($showRes.ExitCode -ne 0) {
			$skipped += [pscustomobject]@{ Path = $rel; Reason = '本地和 HEAD 都没有这个文件，清单记错了？' }
			continue
		}
		Write-TextFileNoBom -Path $oursPath -Text $showRes.Out
	}

	# base：优先用 npm 基线包，没有就 git show 基线提交
	$basePath = Join-Path (Join-Path $workRoot 'base') $relWin
	$haveBase = $false
	if (Test-DirHasFile -Dir $baseDir -RelativePath $rel) {
		Copy-BaseFile -SourceDir $baseDir -RelativePath $rel -Destination $basePath
		$haveBase = $true
	} else {
		$baseShow = Invoke-Exe -File 'git' -ArgList @('show', ($BaseRef + ':' + $rel)) -WorkDir $ForkRoot
		if ($baseShow.ExitCode -eq 0) {
			Write-TextFileNoBom -Path $basePath -Text $baseShow.Out
			$haveBase = $true
		}
	}

	# upstream：目标包里有没有这个文件
	$upPath = Join-Path (Join-Path $workRoot 'up') $relWin
	$haveUp = Test-DirHasFile -Dir $upDir -RelativePath $rel
	if ($haveUp) { Copy-BaseFile -SourceDir $upDir -RelativePath $rel -Destination $upPath }

	$outPath = Join-Path $mergeDir $relWin

	if ($entry.Type -eq '新增' -or -not $haveBase) {
		if ($haveUp) {
			# 上游也加了同名文件：不能自动决定，交给人
			Write-TextFileNoBom -Path $outPath -Text (Read-TextFile $oursPath)
			$conflicts += [pscustomobject]@{ Path = $rel; Type = $entry.Type; Reason = '上游也新增了同名文件（需要人工决定保留哪份/怎么合）' }
		} else {
			$unchanged += [pscustomobject]@{ Path = $rel; Note = '新增文件，上游没有同名文件，保持原样' }
		}
		continue
	}

	if (-not $haveUp) {
		$hint = ''
		if (-not $rel.StartsWith('lib/') -and $rel -ne 'cordis.patch.yml') {
			$hint = '；npm 包只打包 lib\ 与 cordis.patch.yml，这类文件不在包里，请用 fetch-upstream-zip.ps1 手工对照'
		}
		$skipped += [pscustomobject]@{ Path = $rel; Reason = ("上游 $TargetVersion 里没有这个文件（可能被删/改名），保持我们的版本不动" + $hint) }
		continue
	}

	$mergeRes = Invoke-Exe -File 'git' -ArgList @('merge-file', '-p', '--diff3', '-L', 'ours', '-L', 'base', '-L', 'upstream', $oursPath, $basePath, $upPath)
	if ($mergeRes.ExitCode -lt 0 -or $mergeRes.ExitCode -ge 127) {
		$conflicts += [pscustomobject]@{ Path = $rel; Type = $entry.Type; Reason = "git merge-file 报错（退出码 $($mergeRes.ExitCode)）：$($mergeRes.Err.Trim())" }
		continue
	}
	if ($mergeRes.ExitCode -gt 0) {
		# 退出码 = 冲突块数量；带冲突标记的结果留在临时目录给人看，绝不写回工作区
		Write-TextFileNoBom -Path $outPath -Text $mergeRes.Out
		$conflicts += [pscustomobject]@{ Path = $rel; Type = $entry.Type; Reason = "有 $($mergeRes.ExitCode) 处冲突（结果已留在 $outPath）" }
		continue
	}

	$mergedText = $mergeRes.Out
	if (-not $mergedText.EndsWith("`n")) { $mergedText = $mergedText + "`n" }
	if ($mergedText -eq (Read-TextFile $oursPath)) {
		$unchanged += [pscustomobject]@{ Path = $rel; Note = '上游这段没改到我们动过的地方，无需改动' }
		continue
	}
	Write-TextFileNoBom -Path $outPath -Text $mergedText
	$applied += [pscustomobject]@{ Path = $rel; Reason = '三方合并成功' }
}

Step '5/7 合并结果'

if ($applied.Count -gt 0) {
	Good "可写回 $($applied.Count) 个文件："
	foreach ($item in $applied) { Say "  + $($item.Path)" }
}
if ($unchanged.Count -gt 0) {
	Say "无需改动 $($unchanged.Count) 个文件："
	foreach ($item in $unchanged) { Say "  = $($item.Path)（$($item.Note)）" }
}
if ($skipped.Count -gt 0) {
	Attention "跳过 $($skipped.Count) 个文件："
	foreach ($item in $skipped) { Write-Host "  ! $($item.Path)：$($item.Reason)" -ForegroundColor Yellow }
}

if ($conflicts.Count -gt 0) {
	Write-Host ''
	Write-Host "[冲突] $($conflicts.Count) 个文件没能自动合并，工作区没有任何改动：" -ForegroundColor Red
	foreach ($item in $conflicts) { Write-Host "  x $($item.Path)：$($item.Reason)" -ForegroundColor Red }
	Write-Host ''
	Write-Host '请手工处理（冲突标记/上游版本都在这里，可直接打开对照）：' -ForegroundColor Yellow
	Write-Host "  $workRoot" -ForegroundColor Yellow
	Write-Host '  base-extract\package = 上游基线（$BaseVersion）' -ForegroundColor DarkGray
	Write-Host '  up-extract\package   = 上游目标版本' -ForegroundColor DarkGray
	Write-Host '  ours\ = 我们的版本   merged\ = 合并/冲突结果' -ForegroundColor DarkGray
	Write-Host ''
	Write-Host '改完 docs\FORK-FILES.md 再重跑本脚本，或者手工把冲突结果拷回工作区后 git commit。' -ForegroundColor Yellow
	exit 1
}

Step '6/7 写回工作区并做语法检查'

if ($applied.Count -eq 0) {
	Say '没有需要写回的文件'
} elseif ($DryRun) {
	Say "[dry-run] 会写回 $($applied.Count) 个文件（结果见 $mergeDir）"
} else {
	foreach ($item in $applied) {
		$src = Join-Path $mergeDir ($item.Path -replace '/', '\')
		$dst = Join-Path $ForkRoot ($item.Path -replace '/', '\')
		Write-TextFileNoBom -Path $dst -Text (Read-TextFile $src)
		Good "已写回 $($item.Path)"
	}

	$bad = @()
	foreach ($item in $applied) {
		if (-not $item.Path.EndsWith('.js')) { continue }
		$file = Join-Path $ForkRoot ($item.Path -replace '/', '\')
		$checkOut = & node --check $file 2>&1
		if ($LASTEXITCODE -ne 0) {
			$msg = ''
			if ($null -ne $checkOut) { $msg = (($checkOut | Out-String).Trim()) }
			$bad += [pscustomobject]@{ File = $item.Path; Message = $msg }
		}
	}
	if ($bad.Count -gt 0) {
		Write-Host ''
		foreach ($b in $bad) {
			Write-Host "  [坏] $($b.File)" -ForegroundColor Red
			Write-Host "       $($b.Message)" -ForegroundColor DarkGray
		}
		$files = @()
		foreach ($item in $applied) { $files += ($item.Path -replace '/', '\') }
		Write-Host ''
		Write-Host '合并结果过不了 node --check，先别提交。恢复到合并前：' -ForegroundColor Yellow
		Write-Host ('  git checkout -- ' + ($files -join ' ')) -ForegroundColor Yellow
		Write-Host "合并结果也还留在 $mergeDir" -ForegroundColor DarkGray
		exit 1
	}
	Good '写回的文件都过了 node --check'
}

Step '7/7 收尾'
$statusRes = Invoke-Exe -File 'git' -ArgList @('status', '--short') -WorkDir $ForkRoot
if ($statusRes.ExitCode -eq 0 -and $statusRes.Out.Trim() -ne '') {
	Write-Host ''
	Write-Host '当前 git 状态：' -ForegroundColor Cyan
	Write-Host $statusRes.Out.TrimEnd()
}

Write-Host ''
Write-Host "上游 $TargetVersion 的改动已合并到工作区，但**没有提交**，请务必：" -ForegroundColor Yellow
Write-Host '  1) git diff 逐个人工 review（尤其 lib\gateway*.js / lib\channels\wechat.js 的接缝）；' -ForegroundColor DarkGray
Write-Host "  2) 把 fork 的 package.json version 和 docs 里的版本号一起升到 $TargetVersion；" -ForegroundColor DarkGray
Write-Host '  3) 跑 npm test（至少 node test\check-test-chain.mjs）；' -ForegroundColor DarkGray
Write-Host '  4) git commit；' -ForegroundColor DarkGray
Write-Host '  5) .\deploy.ps1（link 模式下改的是同一份工作区，重启 DSH 即生效）。' -ForegroundColor DarkGray
Write-Host "临时文件保留在 $workRoot（外部命令的 stdout 中转在 $script:ioDir，确认无误后可一起删）" -ForegroundColor DarkGray
Write-Host ''
