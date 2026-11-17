# 回滚 dsh-leftnav-manager（左侧导航管理）
#
# 用法（在任意目录执行）：
#   pwsh -NoProfile -File "E:\agent work\杂项\dsh-leftnav-manager\rollback.ps1"
#
# 做三件事：
#   1. 把当前 lib/client.js 存成 .bak-before-rollback-<时间戳>（不丢现场）
#   2. 恢复到指定的备份版本
#   3. 打印下一步该做什么
#
# 恢复目标默认为 11-13 的原版（已知能加载，功能是旧的）。
# 想恢复到今天的修复版：加参数 -To fixed

param(
    [ValidateSet('original', 'fixed')]
    [string]$To = 'original'
)

$ErrorActionPreference = 'Stop'
$dir = Split-Path -Parent $MyInvocation.MyCommand.Path
$target = Join-Path $dir 'lib\client.js'
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'

$map = @{
    original = Join-Path $dir 'lib\client.js.bak-20261113-115408'
    fixed    = Join-Path $dir 'lib\client.js.bak-fixed-20261117-181455'
}
$source = $map[$To]

Write-Host "== 回滚 dsh-leftnav-manager ==" -ForegroundColor Cyan
Write-Host "目标版本 : $To"
Write-Host "来源文件 : $source"
Write-Host "写入位置 : $target"
Write-Host ""

if (-not (Test-Path $source)) {
    Write-Host "[X] 备份文件不存在，中止。" -ForegroundColor Red
    Write-Host "    可用的备份："
    Get-ChildItem (Join-Path $dir 'lib') -Filter 'client.js.bak*' |
        ForEach-Object { Write-Host ("    " + $_.Name + "  (" + $_.Length + " B)") }
    exit 1
}

# 1) 保留现场
if (Test-Path $target) {
    $keep = Join-Path $dir ("lib\client.js.bak-before-rollback-" + $stamp)
    Copy-Item $target $keep -Force
    Write-Host "[1/2] 已保留当前版本 -> $(Split-Path -Leaf $keep)"
}

# 2) 覆盖
Copy-Item $source $target -Force
$len = (Get-Item $target).Length
Write-Host "[2/2] 已恢复，client.js = $len 字节"

# 顺手做个语法检查（client.js 是 ESM/浏览器 bundle，用 node --check 能查出明显语法错）
try {
    node --check $target 2>$null
    if ($LASTEXITCODE -eq 0) {
        Write-Host "[OK]  语法检查通过"
    } else {
        Write-Host "[!]   语法检查未通过——请确认这个备份本身是否完整" -ForegroundColor Yellow
    }
} catch {
    Write-Host "[!]   跳过语法检查（找不到 node）" -ForegroundColor Yellow
}

Write-Host ""
Write-Host "下一步：" -ForegroundColor Cyan
Write-Host "  1) 完全关闭 DeepSeek Harness（不是最小化），重新打开"
Write-Host "  2) 侧栏应恢复为 $To 版本的行为"
Write-Host ""
Write-Host "如果 DSH 本身起不来了（极罕见，本插件宿主半边是空实现）：" -ForegroundColor Yellow
Write-Host "  临时禁用插件：把下面这个目录改名即可"
Write-Host "    E:\dsh-home\profiles\desktop\node_modules\dsh-leftnav-manager"
Write-Host "  改名成："
Write-Host "    dsh-leftnav-manager.disabled"
Write-Host "  然后 DSH 就不会加载它，侧栏回到原生样子。"
