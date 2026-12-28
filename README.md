# dsh-context-kit

面向 **DeepSeek Harness (DSH)**（兼容 **v0.2 / v0.3 / v0.4**）的上下文管理、安全热切接力与改前门禁插件套装，同时附带适合桌面办公用户的全局协作规范与工作区模板。

## 核心能力（三大插件）

通过 `cordis.patch.yml` 自动挂载以下三个子插件：

1. **`dsh-context-kit/context-monitor`（全链路防爆窗与上下文水位监测，v1.2.0+ / v1.3.0）**
   - 采用 **比例 × 绝对上限双封顶**（`min(窗口 × 比例, 绝对上限)`），适配 128k / 200k / 1M（如 DeepSeek 长窗）等不同窗口；DSH v0.4.0 官方 `compaction-basic` 默认大压缩门槛已调整为 `min(90%, 窗口 - 32k)`（不再扣减输出上限，按 `1M = 1,048,576` tokens 计约 `944k`，按 `1,000k` 计为 `900k`；旧版与 `dsh-live-compact` 默认为 `80%`），默认红灯强刹（`75% / 350k`）在 128k 窗与官方门槛齐平（约 `98k`）、在 200k–1M 窗及物理兜底线（`750k`）均稳定早于官方门槛；
   - 支持 **执行期 Tier 1 黄灯 → Tier 2 红灯强刹 → Tier 3 大窗物理兜底刹车**、用户覆盖缓冲、压缩瘦身自动复位、官方大压缩重布防与跨进程文件锁原子写；
   - 内置 **子代理独立防爆**（v1.3.0 适配 DSH v0.4.0 精准隔离 `side` 与 `rewind` 非子代理会话——`go-guard` 授权也不再在主窗与 `side`/`rewind` 窗间隐式继承；低水位零写盘静默、达线一次性黄灯、官方大压缩标注 `[已触发压缩 N 次]` 交回父主控换新分身），并修正 **轮前闲置提示** 避免误报缓存转冷；
   - 完整架构与阈值对照表见 [`docs/ANTI_OVERFLOW_DESIGN.md`](docs/ANTI_OVERFLOW_DESIGN.md)。
2. **`dsh-context-kit/handoff`（安全热切与跨工作区派单，v1.3.0 适配 DSH v0.4.0 多目录工作区 v3）** + **桌面端自动跳窗与顶部回跳**
   - 提供 `session_handoff` 工具，将精炼后的交接文档与新窗口自动绑定；v1.3.0 支持 DSH v0.4.0 `resolveBySession` 与 `environments.mainDirectory` 解析，兼容同主目录多工作区隔离及 `resolveByPath` 异常兜底；
   - 支持同工作区热切自动跳转新窗口（`autoSwitch` 默认 `true`，可按需关闭）、跨工作区防撞车转派（默认不打断当前窗口）、新窗口自动置顶与原窗口自动让出置顶（默认保持未归档以便随时回看）；
   - 区分 **「先热切」（只读待命）** 与 **「热切开工」（服务端双钥匙授权直接落盘）**：仅当父窗口确有真实用户开工/明确换窗续做指令时才允许 `autoExecute: true` 解锁新窗口，未经授权一律自动降级为只读预热；
   - 通过内置 Web 客户端扩展（`dsh-context-kit/client`），在接力新窗口顶部栏自动呈现「上一窗口」一键回跳按钮，并在发起过热切或跨工作区派单的窗口顶部栏自适应呈现「下一窗口」单跳按钮或下拉菜单（以`热切`/`派单`标签区分，父/子窗口已归档或不存在时自动置灰提示）。
3. **`dsh-context-kit/go-guard`（施工前「开工」门禁）**
   - 支持 `strict` / `balanced` / `off` 三档模式（默认 `balanced`）；
   - 在未获明确「开工」指令（或经服务端双钥匙验签的热切直接开工授权）前拦截对正式业务文件的直接修改，同时豁免 `_交接/`、`_backups/`、`.scratch/` 等安全区写入，先定方案再落盘，且支持随时喊停复锁。

## 配套模板

- [`templates/AGENTS.global.md`](templates/AGENTS.global.md)：适合非编程桌面用户的全局行为规范（改前先备份到 `_backups/`、先讲人话定方案再开工、严禁编造未核实数据、适时热切新窗口）。
- [`templates/skills/handoff/SKILL.md`](templates/skills/handoff/SKILL.md)：标准 `handoff` 技能定义，指导 Agent 自动写好交接单并调用 `session_handoff`。
- [`templates/workspace-hub/`](templates/workspace-hub/README.md)：多任务工作区目录组织模板与通用交接单模板 `HANDOFF_TEMPLATE.md`。

## 快速安装

- **小白一键安装（推荐）**：直接把仓库里的 [`DSH上下文管理一键安装指南.md`](DSH上下文管理一键安装指南.md) 发送给你的 DSH，回复 **「按这份指南帮我自动安装」** 即可（支持在线下载 Release 包与离线 `.tgz` 传包两种方式，无需提前安装 Git / Node.js / Python）。
- **安装验收**：
  ```bash
  node scripts/verify-install.mjs --dsh-home ~/.dsh --profile desktop --check-dump
  ```

## 开发、合规扫描与打包

- 运行全部离线单元测试：
  ```bash
  npm test
  ```
- 运行公开仓库隐私与编码合规扫描（无 BOM、零个人敏感信息、零密钥/内部链接）：
  ```bash
  npm run privacy-scan
  ```
- 生成并校验发布压缩包（`.tgz` + SHA-256）：
  ```bash
  npm run pack:release
  ```

## 许可协议

[MIT](LICENSE)
