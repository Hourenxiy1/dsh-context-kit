# DSH 上下文管理一键安装指南

> **给你的话（30 秒看懂）**
>
> 这份文档会帮你的 Windows 版 **DeepSeek Harness（DSH）** 自动装上「上下文管家」插件套装，让它拥有三个实用能力：
> 1. **快聊满了早提醒 + 执行期双封顶防爆刹车（v1.3.0 适配 DSH v0.4.0）**：按「窗口比例 × 绝对上限」双封顶提前预警（兼容 128k / 200k / 1M 大窗），长任务跑重时会在安全检查点自动提醒停手防压缩，同时修正了闲置等待提示避免误报缓存转冷，并精准区分 `side` / `rewind` 非子代理会话；
> 2. **一键热切接力**：把当前进展浓缩成简洁交接单，自动开好并置顶一个新窗口接着干；支持按你的指令选择「热切开工（切过去直接执行）」或「先热切（只读待命）」，兼容 DSH v0.4.0 多目录工作区与同目录多工作区隔离，同区热切自动跳过去，新窗口顶部栏自带「上一窗口」按钮可随时回看，发起过热切或派单的窗口顶部栏也会自动出现「下一窗口」一键直达/下拉切换菜单；
> 3. **动手前先问你确认**：修改重要文档或表格前先留备份、先用大白话讲清楚方案，等你回复「开工」再落盘。
>
> **从 v1.1.0 / v1.2.0 升级的朋友**：直接把这份新版指南拖进 DSH 对话框，说一句 **「按这份指南帮我升级到 v1.3.0」** 即可平滑覆盖升级；旧配置与旧会话状态自动兼容并提前备份，重启一次 DSH 立即生效。**提醒**：如果你准备首次升级并启动 **DSH 0.4.0**，请先备份 `%USERPROFILE%\.dsh\storages\workspace.json` 与 `schedule.json`（下方第 2 步脚本已自动包含）。
>
> **怎么用**：你不需要懂任何代码，也不用提前装 Git、Node.js 或 Python。直接把这份 `.md` 文件拖进 DSH 对话框，对它说一句：**「按这份指南帮我自动安装」**，最后按提示重启一次 DSH 就完成了。安装前会自动备份旧配置，随时可回滚还原。

---

## 给 DSH 的自动化安装执行说明（Windows）

当你收到用户发送本文件并要求「按这份指南帮我自动安装」时，请严格按以下步骤在用户本机完成安装、配置、部署模板与自检。全程使用 **DSH 自带运行时**（`dsh.cmd`、`node.exe`、`pnpm.cjs`），**不得要求用户提前自行安装 Node.js、Git 或 Python**。

### 第 1 步：定位 DSH 目录与自带运行时

在 PowerShell 中检测当前用户的 `$DSH_HOME`（默认 `%USERPROFILE%\.dsh`）以及 DSH 自带的 `node.exe` 和 `pnpm.cjs`：

```powershell
$DshHome = if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path $env:USERPROFILE ".dsh" }
$ProfileName = "desktop"
$ProfileDir = Join-Path $DshHome "profiles\$ProfileName"
$PkgJsonPath = Join-Path $ProfileDir "package.json"

# 定位 DSH 自带 node.exe 与 pnpm.cjs（按常见内置路径探测）
$NodeExe = @(
  (Join-Path $DshHome "dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe"),
  (Join-Path $DshHome "dsh-runtimes\dsh-primary-runtime\dependencies\node\node.exe")
) | Where-Object { Test-Path $_ } | Select-Object -First 1

if (-not $NodeExe) {
  $NodeCmd = Get-Command node.exe -ErrorAction SilentlyContinue
  if ($NodeCmd) { $NodeExe = $NodeCmd.Source }
}

$PnpmCjs = @(
  (Join-Path $DshHome "dsh-runtimes\dsh-primary-runtime\dependencies\pnpm\bin\pnpm.cjs"),
  (Join-Path $DshHome "dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node_modules\pnpm\bin\pnpm.cjs")
) | Where-Object { Test-Path $_ } | Select-Object -First 1

$DshCmd = @(
  (Join-Path $DshHome "bin\dsh.cmd"),
  ((Get-Command dsh.cmd -ErrorAction SilentlyContinue).Source)
) | Where-Object { $_ -and (Test-Path $_) } | Select-Object -First 1

Write-Host "DSH_HOME: $DshHome"
Write-Host "NodeExe : $NodeExe"
Write-Host "PnpmCjs : $PnpmCjs"
Write-Host "DshCmd  : $DshCmd"
```

- 如果 `$ProfileDir` 或 `$PkgJsonPath` 不存在，先暂停并向用户确认当前使用的 profile 名称是否不是 `desktop`。
- 如果找不到 `$NodeExe` 或 `$PnpmCjs`，可在 `$DshHome\dsh-runtimes` 下递归搜索一次 `node.exe` 与 `pnpm.cjs`（`Get-ChildItem -Path (Join-Path $DshHome "dsh-runtimes") -Filter "pnpm.cjs" -Recurse -ErrorAction SilentlyContinue | Select-Object -First 1`）。

---

### 第 2 步：先备份原有配置与核心存储文件（`package.json`、`AGENTS.md`、`workspace.json`、`schedule.json`）

严禁在未备份的情况下直接改写现有配置文件；首次升级并启动 DSH 0.4.0 前，请务必同时留存工作区与定时任务存储备份：

```powershell
$Stamp = Get-Date -Format "yyyyMMdd-HHmmss"
$TarballDir = Join-Path $DshHome "plugins\tarballs"
New-Item -ItemType Directory -Force -Path $TarballDir | Out-Null

if (Test-Path $PkgJsonPath) {
  Copy-Item -Path $PkgJsonPath -Destination "$PkgJsonPath.bak.$Stamp" -Force
  Write-Host "已备份 package.json -> $PkgJsonPath.bak.$Stamp"
}

$GlobalAgentsPath = Join-Path $DshHome "AGENTS.md"
if (Test-Path $GlobalAgentsPath) {
  Copy-Item -Path $GlobalAgentsPath -Destination "$GlobalAgentsPath.bak.$Stamp" -Force
  Write-Host "已备份 AGENTS.md -> $GlobalAgentsPath.bak.$Stamp"
}

foreach ($StorageFile in @("workspace.json", "schedule.json")) {
  $StoragePath = Join-Path $DshHome "storages\$StorageFile"
  if (Test-Path $StoragePath) {
    Copy-Item -Path $StoragePath -Destination "$StoragePath.bak.$Stamp" -Force
    Write-Host "已备份 $StorageFile -> $StoragePath.bak.$Stamp"
  }
}
```

---

### 第 3 步：获取安装包（在线通道 A / 离线通道 B）

优先尝试 **通道 A（在线直装 GitHub Release）**；若网络超时、下载失败或用户明确提供了本地 `.tgz` 文件，则自动切换 **通道 B（离线本地 `.tgz` 传包直装）**。

#### 通道 A：在线下载 GitHub Release `.tgz`

- Release 下载地址：
  `https://github.com/Hourenxiy1/dsh-context-kit/releases/download/v1.3.0/dsh-context-kit-1.3.0.tgz`
- 预期 SHA-256 校验值：`d928e78c5cdbb1a5aeee9b5824467d09046e40b7c6f94ed18abed77435ca36a2`

```powershell
$ReleaseUrl = "https://github.com/Hourenxiy1/dsh-context-kit/releases/download/v1.3.0/dsh-context-kit-1.3.0.tgz"
$ExpectedSha256 = "d928e78c5cdbb1a5aeee9b5824467d09046e40b7c6f94ed18abed77435ca36a2"
$TgzPath = Join-Path $TarballDir "dsh-context-kit-1.3.0.tgz"

try {
  Invoke-WebRequest -Uri $ReleaseUrl -OutFile $TgzPath -TimeoutSec 60 -UseBasicParsing
  $ActualSha256 = (Get-FileHash -Path $TgzPath -Algorithm SHA256).Hash.ToLowerInvariant()
  Write-Host "下载完成: $TgzPath"
  Write-Host "实际 SHA-256: $ActualSha256"
  if ($ActualSha256 -ne $ExpectedSha256.ToLowerInvariant()) {
    throw "SHA-256 校验不匹配！预期: $ExpectedSha256，实际: $ActualSha256"
  }
} catch {
  Write-Warning "在线下载失败或超时（$_），请改用【通道 B】离线本地传包直装。"
}
```

#### 通道 B：离线本地 `.tgz` 传包直装（应对 GitHub 访问超时）

1. 如果通道 A 超时或失败，用大白话请用户把电脑上下载好的 `dsh-context-kit-1.3.0.tgz` 文件直接拖进当前对话框（或告诉存放路径）；
2. 拿到用户的本地 `.tgz` 路径后，将其复制保存到持久化目录 `$TgzPath`（`$DshHome\plugins\tarballs\dsh-context-kit-1.3.0.tgz`，避免日后清理临时目录导致依赖失效），跳过网络下载，继续执行第 4 步。

---

### 第 4 步：安装插件包并更新 `profiles/desktop/package.json`

使用 DSH 自带 `node.exe` 调用 `pnpm.cjs`（或当 `pnpm.cjs` 不可用时调用同目录 `npm-cli.js`）在 `$ProfileDir` 安装 `.tgz`，然后以无 BOM UTF-8 安全更新 `$PkgJsonPath`：

1. 安装 `.tgz` 到 `$ProfileDir`：

```powershell
Push-Location $ProfileDir
try {
  if ($PnpmCjs) {
    & $NodeExe $PnpmCjs add $TgzPath
  } elseif ($DshCmd) {
    & $DshCmd plugin --profile $ProfileName add $TgzPath
  } else {
    throw "未找到 pnpm.cjs 或 dsh.cmd，无法安装插件"
  }
  if ($LASTEXITCODE -ne 0) { throw "安装 dsh-context-kit 失败，退出码 $LASTEXITCODE" }
} finally {
  Pop-Location
}
```

2. 补齐配套插件依赖与官方内建 bundle：
   - 先检查 `$PkgJsonPath` 的 `dependencies` 中是否已有 `dsh-live-compact`；若尚未安装，或升级至 DSH 0.4.0 时仍为旧版本（低于 `1.3.5`），在 `$ProfileDir` 内安装/升级一次：
     `& $NodeExe $PnpmCjs add dsh-live-compact@1.3.5`（或 `& $DshCmd plugin --profile $ProfileName add dsh-live-compact@1.3.5`）。
   - 以下 3 个 `@deepseek-ai/dsh-experimental-*` 属于 DSH 应用内置官方 bundle，**只需写入下方 `dsh.profile.bundles` 列表即可自动生效，切勿用 pnpm 从外网安装**：
     - `@deepseek-ai/dsh-experimental-session-search`
     - `@deepseek-ai/dsh-experimental-session-titles-bundle`
     - `@deepseek-ai/dsh-experimental-client-ui-stats`

3. 用 `$NodeExe` 脚本原子更新 `$PkgJsonPath`（保留原有字段，确保 `dsh.profile.bundles` 包含以下全部项，并自动移除旧版冲突插件 `dsh-compaction-notifier`）：

```powershell
$UpdateScript = @'
const fs = require("node:fs");
const pkgPath = process.argv[1];
const raw = fs.readFileSync(pkgPath, "utf8").replace(/^\uFEFF/, "");
const pkg = JSON.parse(raw);

pkg.dependencies = pkg.dependencies || {};
pkg.dsh = pkg.dsh || {};
pkg.dsh.profile = pkg.dsh.profile || {};
const currentBundles = Array.isArray(pkg.dsh.profile.bundles) ? pkg.dsh.profile.bundles : [];

const requiredBundles = [
  "dsh-context-kit",
  "dsh-live-compact",
  "@deepseek-ai/dsh-experimental-session-search",
  "@deepseek-ai/dsh-experimental-session-titles-bundle",
  "@deepseek-ai/dsh-experimental-client-ui-stats"
];

const filtered = currentBundles.filter((entry) => {
  const name = typeof entry === "string" ? entry : entry && (entry.name || entry.id || entry.package);
  return name !== "dsh-compaction-notifier";
});

for (const req of requiredBundles) {
  const exists = filtered.some((entry) => {
    const name = typeof entry === "string" ? entry : entry && (entry.name || entry.id || entry.package);
    return name === req;
  });
  if (!exists) filtered.push(req);
}

pkg.dsh.profile.bundles = filtered;
const tmp = pkgPath + ".tmp." + process.pid;
fs.writeFileSync(tmp, JSON.stringify(pkg, null, 2) + "\n", "utf8");
fs.renameSync(tmp, pkgPath);
console.log("已更新 package.json bundles 配置");
'@

$UpdateFile = Join-Path $TarballDir "update-pkg.cjs"
[System.IO.File]::WriteAllText($UpdateFile, $UpdateScript, [System.Text.UTF8Encoding]::new($false))
& $NodeExe $UpdateFile $PkgJsonPath
Remove-Item -Path $UpdateFile -ErrorAction SilentlyContinue
if ($LASTEXITCODE -ne 0) { throw "更新 package.json 失败" }
```

> 注意：如原本启用了旧版 `dsh-compaction-notifier`，上述脚本已自动将其从 `dsh.profile.bundles` 中移除；若 `dependencies` 中仍残留旧条目，可补跑一次 `& $NodeExe $PnpmCjs remove dsh-compaction-notifier` 彻底清理。
>
> 温馨提示：如果你本机 `profiles\desktop\cordis.patch.yml` 中此前配置过旧版 `ui-sidebar-documentpreview` 的 `newFilePreview` 项，升级至 DSH 0.4.0 后可一并删除（未配置过则忽略）。

---

### 第 5 步：部署全局 `AGENTS.md` 与 `handoff` 技能

从安装好的 `node_modules\dsh-context-kit\templates\` 复制模板到 `$DshHome`：

```powershell
$KitDir = Join-Path $ProfileDir "node_modules\dsh-context-kit"
$TplAgents = Join-Path $KitDir "templates\AGENTS.global.md"
$TplSkill = Join-Path $KitDir "templates\skills\handoff\SKILL.md"

$TargetAgents = Join-Path $DshHome "AGENTS.md"
$TargetSkillDir = Join-Path $DshHome "skills\handoff"
$TargetSkill = Join-Path $TargetSkillDir "SKILL.md"

# 若用户原有非空 AGENTS.md，且内容与模板不同，可先告知用户已备份至 AGENTS.md.bak.<Stamp>
Copy-Item -Path $TplAgents -Destination $TargetAgents -Force
New-Item -ItemType Directory -Force -Path $TargetSkillDir | Out-Null
Copy-Item -Path $TplSkill -Destination $TargetSkill -Force

Write-Host "已部署全局规范: $TargetAgents"
Write-Host "已部署热切技能: $TargetSkill"
```

---

### 第 6 步：运行官方安装自检并通知用户重启

运行插件内置的 `verify-install.mjs` 做完整体检（校验 `package.json`、`AGENTS.md`、`SKILL.md`、`cordis.patch.yml`，并针对 `profiles/desktop` 实测 ESM 解析加载 3 个子插件；因 `desktop` profile 由 Electron 桌面主程序托管，本脚本会自动跳过仅用于非桌面端的 CLI `--dump-config`）：

```powershell
$VerifyScript = Join-Path $KitDir "scripts\verify-install.mjs"
& $NodeExe $VerifyScript --dsh-home $DshHome --profile $ProfileName --check-dump
```

- 确认退出码为 `0` 且输出 **全部通过**。
- 如果有任一项提示 `[FAIL]`，先根据提示排查修复再重新验证；不要向用户谎报通过。
- 全部通过后，用简洁明了的中文告诉用户：
  1. 已完成安装、规则与热切技能部署，并列出备份文件位置（方便随时还原）；
  2. **请完全关闭并重新打开一次 DSH，新插件与快捷键/工具才会正式生效。**

---

## 卸载与一键回滚方案

如果安装后想恢复原状，在 PowerShell 中按以下步骤回滚（把 `<Stamp>` 替换为安装时的备份时间戳）：

```powershell
$DshHome = if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path $env:USERPROFILE ".dsh" }
$ProfileDir = Join-Path $DshHome "profiles\desktop"
$Stamp = "<填写备份时间戳>"

# 1. 恢复原 package.json
Copy-Item -Path (Join-Path $ProfileDir "package.json.bak.$Stamp") -Destination (Join-Path $ProfileDir "package.json") -Force

# 2. 恢复或移除全局 AGENTS.md
$AgentsBak = Join-Path $DshHome "AGENTS.md.bak.$Stamp"
if (Test-Path $AgentsBak) {
  Copy-Item -Path $AgentsBak -Destination (Join-Path $DshHome "AGENTS.md") -Force
} else {
  Remove-Item -Path (Join-Path $DshHome "AGENTS.md") -ErrorAction SilentlyContinue
}

# 3. 移除 handoff 技能
Remove-Item -Path (Join-Path $DshHome "skills\handoff") -Recurse -Force -ErrorAction SilentlyContinue
```

恢复配置文件后，在 `$ProfileDir` 重新执行一次安装同步（`pnpm install`）并重启 DSH 即可彻底还原。第 2 步备份的 `workspace.json` 与 `schedule.json` 仅在降级回退旧版 DSH 时才需要恢复。
