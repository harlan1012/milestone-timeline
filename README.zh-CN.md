# 里程碑 · Milestone Timeline

[English](README.md) · **简体中文** · [下载最新版](https://github.com/harlan1012/milestone-timeline/releases/latest)

**同时开了四个 AI 会话，哪个还在跑，哪个在等你？** 里程碑把当前工作区的进度放在 Orca 右侧栏。专心写代码，等任务需要你确认时再切回对应的对话。

![里程碑右侧栏。四个示例会话分别显示书签同步、夜间模式、书单导入和封面校对的进度。](assets/cover.png)

## 什么时候用

### 并行开发，先处理需要你的会话

Codex 在同步书签，Claude Code 已经完成夜间模式，Grok 正等你决定如何合并重复书目。Antigravity（agy）的封面校对已完成 **1/2**，尺寸核对完了，正在检查书名是否被裁切。看一眼「待确认」，就知道该先处理哪件事。[查看多会话示例](assets/sessions.png)

### 任务分给了几个 Agent，找出还没做完的部分

给书架加全文搜索，索引已经建好，界面和测试还在并行。展开主任务就能看到每个子 Agent 的进度、最近操作和用时，省去逐个追问的时间。

![全文搜索的三个子 Agent。索引已完成，界面和测试正在进行。](assets/agents.png)

### 隔天接手，找回上次的进度

阅读周报的数据准吗？切到「全部轮次」回看[前两轮计划](assets/history.png)，确认已经排除了后台停留时间，就可以接着画趋势图。

## 侧栏里能看到什么

- **自动跟进计划**　按会话展示里程碑和子任务，标出已完成、进行中和待办步骤。支持 Claude Code、Codex、Grok 和 Antigravity（agy）。
- **看清卡在哪一步**　展开[离线阅读的当前计划](assets/plan.png)，能看到缓存规则已定，断网加载还在验证。agy 的步骤还会标出失败和跳过，后续提问另起一轮。
- **没写计划也能看**　有可核实的 Orca 事项时显示关联事项，否则展示当前任务和可用的最近操作，例如「读取文件」「运行测试」。
- **按需看时间和消耗**　分别开关阶段用时和估算 Token。记录中提供模型和推理档位时，也会一并显示。

## 开始使用

Windows、macOS 和 Linux 使用同一个安装包，需要 Orca 1.4.312 或更高版本和 Git。打开[社区市场页](https://orca.dev/plugins/harlan1012/milestone-timeline)，点击 **Open in Orca**。在应用内找不到时，进入「设置 → 插件 → 所有插件」，清除筛选并刷新目录，再搜索 `milestone-timeline`。

也可以在终端安装指定版本。Linux 请将命令开头的 `orca` 换成 `orca-ide`。

```sh
orca plugin install harlan1012/milestone-timeline@v0.5.5
```

核对权限并按 Orca 提示确认信任。打开工作区右侧栏的旗帜标签 **Milestones · 里程碑**，会话进度会自动更新。第一次使用，可以试试这条提示。

> 请把离线阅读拆成缓存、断网加载、恢复联网验证三步，先列出计划，每完成一步就更新状态。

侧栏跟随 Orca 的界面语言。中文环境显示简体中文，其他语言环境显示英文。任务标题和会话内容保留原文。若切换语言后未立即生效，请重新加载面板或重启 Orca。面板只读，确认或修改任务仍在原会话中进行。支持读取本机 agy 命令行和 Orca 原生会话的结构化计划。记录缺失或无法确认归属时，面板可能只显示摘要。Token 为估算值，不能用于结算。

## 权限和隐私

**会话数据只在本机处理。** 里程碑以只读方式访问下列数据库、索引和日志，不写入这些数据源，也不通过网络上传数据。面板仅在本地存储可用时保存「时间」和「消耗」两个开关的设置。

Orca 的 `workspace:read` 和 `agent:read` 权限用于获取当前工作区、会话列表和运行状态。插件以 `trusted-worker` 模式运行，拥有当前用户的本机权限。这两项 API 权限不限制进程的文件访问。

| 本机数据源 | 用途 |
| --- | --- |
| `~/.claude`、`~/.codex`、`~/.grok`、`~/.gemini/antigravity*` | 从匹配的会话日志和本地数据库读取用户请求、助手回复、工具调用和用量，展示计划、子任务和进度。 |
| Orca 的 `agent-session-domain.db`、`orca-profile-index.json` 和 `profiles/<id>/profile-state.db` | 从 `agent_session_records` 和 `journal_chat_state` 匹配当前工作区的会话和标题，结合当前配置识别主聊天。 |
| Orca 的 `bot-items.sqlite` 和 `orchestration.db` | 核实关联事项及子 Agent 的派发关系。已确认的子任务可能位于另一个工作区。 |
| Orca 的 `agy-sessions/<hash>/brain/…` 和已核实的 `GEMINI_HOME` 会话目录 | 读取 Antigravity 会话日志。找不到日志文件时，从 `agent-session-domain.db` 的 `journal_items` 读取该会话的用户消息、计划更新和 Antigravity 事件，还原步骤。 |

**Orca 内部数据目录**　插件优先使用宿主通过 `ORCA_USER_DATA_PATH` 指定的当前配置目录，读取上表中的 Orca SQLite 数据库、JSON 索引和会话日志。宿主未指定时，使用对应桌面系统的默认位置。

- Windows　`%APPDATA%\orca`
- macOS　`~/Library/Application Support/orca`
- Linux　`$XDG_CONFIG_HOME/orca`，未设置时为 `~/.config/orca`

无法确认关联时，插件保留宿主提供的标题或任务摘要。待 Orca 公开的 Host API 提供相应数据后，我们会改用这些 API。

截图均使用示例数据。[许可](LICENSE)
