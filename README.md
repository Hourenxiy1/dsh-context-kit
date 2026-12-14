# dsh-context-kit

面向 **DeepSeek Harness (DSH)** 的上下文管理、安全热切接力与改前门禁插件套装，同时附带适合桌面办公用户的全局协作规范与工作区模板。

## 核心能力（三大插件）

通过 `cordis.patch.yml` 自动挂载以下三个子插件：

1. **`dsh-context-kit/context-monitor`（上下文水位监测）**
   - 实时跟踪当前会话的上下文占用、压缩提醒与轮次体量；
   - 在高水位或压缩临界点给出克制、可操作的换窗提醒，避免长对话越跑越慢或关键细节丢失。
2. **`dsh-context-kit/handoff`（安全热切与跨工作区派单）**
   - 提供 `session_handoff` 工具，将精炼后的交接文档与新窗口自动绑定；
   - 支持同工作区热切、跨工作区防撞车转派、新窗口自动置顶与原窗口自动让出置顶（默认保持未归档以便随时回看，也支持按需开启空闲延迟归档），方便无缝衔接下一阶段工作。
3. **`dsh-context-kit/go-guard`（施工前「开工」门禁）**
   - 支持 `strict` / `balanced` / `off` 三档模式（默认 `balanced`）；
   - 在未获明确「开工」指令前拦截对正式业务文件的直接修改，同时豁免 `_交接/`、`_backups/`、`.scratch/` 等安全区写入，先定方案再落盘。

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
