# opencode-context-editor

OpenCode v2 插件：把**实际发送给 LLM 的上下文**完整可视化，并可编辑——删除某轮对话让后续请求不再携带它、禁用工具、覆盖生成参数；同时在 HTTP 出口捕获最终线上请求体，做到"所见即所发"。

> 目标版本：**OpenCode 2.4.3**（`@opencode/plugin@2.4.3`）。插件 API 处于 beta，其他版本不保证兼容。

## 功能

- **请求列表（Requests，默认页）**：参考 prompt-logger 的磁盘 primary 架构，按时间倒序列出每次装配（context）与每次出站（http）请求，含 kind/model/消息数/字节数/截断标记；支持搜索与 kind 过滤；点开查看完整 system/messages/tools/options（装配）或脱敏头+wire body（出站），一键复制 JSON，超大 body 先给 2MB 预览、可加载至 16MB。
- **上下文面板（Context）**：按轮次列出当前会话发送视图，勾选/取消即剔除/恢复整轮（user + 其后的 assistant/tool 消息一起处理，绝不拆散工具调用配对）；工具逐个开关；system 块全文查看；生成参数 JSON 编辑（temperature、maxTokens、topP 等及任意 provider 选项）。
- **请求原文面板（Wire）**：捕获每次出站模型请求的最终 JSON body、URL、脱敏请求头，标注 wire 格式（Anthropic Messages / OpenAI Chat / OpenAI Responses）与无损校验结果，按 primary / compaction / title / generate 区分请求类型。
- **会话笔记（Note）**：参考 opencode-notes，每会话一份 Markdown 笔记存于仓库之外（`note.md`）。开启后作为**最后一个 system 块**（`<session-note>…</session-note>`）自动附加到每次模型请求（尾部追加，不破坏前缀缓存）；GUI 可编辑/保存/复制/开关，AI 也可通过 `session_note` 工具 read/write/append/clear 同一份笔记。
- **安全边界**：编辑只作用于发送视图，**永不改写会话历史**；当前轮永不可删；过滤后无 user 消息时自动放行原始上下文；钩子内部异常一律吞掉放行，绝不因插件故障打断模型调用。
- **自愈**：compaction 后自动清空失效策略；写入时剔除已不存在的轮次键与工具名。

## 工作原理

```
会话编排器装配上下文
   │
   ▼
context 钩子 ──── 记录语义快照 → 应用策略（剔轮/禁工具/参数覆盖）
   │                策略持久于磁盘 policy.json + ctx.storage，每次 dispatch 从原始上下文重放（幂等）
   ▼
AI SDK 序列化为厂商 wire 格式
   │
   ▼
http.request 钩子 ── 捕获最终 Request → 三格式解码为 IR → round-trip 无损校验 → 磁盘 ndjson + body blob
   │
   ▼
供应商 API
```

两条不变量：

1. **声明式重放**：持久保存的是编辑规则而非修改结果，`最终请求 = f(原始上下文, 策略)`，f 为纯函数，tool loop 高频触发也不会累积漂移。
2. **无损准入**：`encode(decode(body)) == body`（规范化 JSON 逐字节相等）才认定该请求可编辑；写回以原始 body 为基底只覆盖被触碰路径，未建模字段原样透传。v0.1 的 wire 层为只读观测，写回通道留给后续版本。

**跨进程（桌面端关键）**：OpenCode Desktop 的 GUI 运行在独立进程，其 RPC 固定打到桌面自带 sidecar；而跑会话 agent 循环、触发 context/http 钩子的可能是另一个 server 进程。内存共享跨不过进程边界，因此捕获/策略/日志一律以磁盘为唯一事实源：钩子进程 append ndjson+blob，GUI 进程经 RPC 读盘（2s 轮询 + 事件订阅），编辑写回 policy.json 供钩子进程下次 dispatch 读取。

## 安装

> ⚠️ 已知 OpenCode 缺陷：`opencode plugin add github:...` 在部分构建（Bun 编译的二进制，含 Windows 桌面端）上对**任何**插件都会失败，报 `NpmInstallFailedError: git dep preparation failed`，伴随 `Unrecognized flag: --force/--cache/--prefer-offline ... in command opencode`。原因是 OpenCode 内置 npm 在准备 git 依赖时把 `process.execPath`（opencode 自身）当 npm 子进程调用，opencode 拒绝这些 npm 参数并非零退出。**这不是本插件的问题。** 请用下面的本地目录方式安装。

方式一（推荐，可靠）：本地目录。仓库已含构建好的 GUI bundle，克隆后无需 build：

```bash
git clone https://github.com/logo749/opencode-context-editor.git
```

在全局配置 `~/.config/opencode/opencode.json(c)`（Windows 为 `%USERPROFILE%\.config\opencode\opencode.json(c)`；桌面端只读 `opencode.json(c)`，不读 `cli.json`）的 `plugins` 数组加入克隆目录的**绝对路径**：

```jsonc
{
  "plugins": ["/absolute/path/to/opencode-context-editor"]
}
```

Windows 示例：`"plugins": ["C:\\Users\\<you>\\.config\\opencode\\plugins\\opencode-context-editor"]`。

方式二：从 npm 安装（若已发布到 npm，registry 路径不走 git 准备，可避开上述缺陷）：

```bash
opencode plugin add opencode-context-editor
```

方式三（不推荐）：`opencode plugin add github:logo749/opencode-context-editor` —— 受上述 OpenCode 缺陷影响，多数构建会失败。

重启 OpenCode Desktop，会话侧边栏出现 **上下文编辑器** 标签页。TUI 无 GUI 面板（server 侧策略与捕获仍然生效）。

## 使用

1. 发起一次模型调用后面板即有数据（捕获自钩子并落盘，插件加载前的历史请求不可见）。
2. **Requests** 页签浏览/搜索每次请求，点开看完整上下文或 wire body，复制 JSON；超大 body 点"加载完整"。
3. **Edit** 页签勾选编辑，点 **应用** 生效——刻意不做逐条即时生效，避免每勾一次就废掉一次前缀缓存。
4. **Note** 页签写/改本会话笔记，勾选"自动注入"后每次请求都会带上；AI 亦可用 `session_note` 工具编辑同一份笔记。
5. **Log** 页签看钩子计数/实例/存储路径，定位"未捕获"问题；**重置** 清空该会话全部策略。

## 已知限制

- OpenCode 2.4.3 的 `http.request` 钩子没有 `event.response`，**dry-run 不可用**（2.4.4 起开放，见 roadmap）。
- wire 层编辑（headers、cache_control 断点、provider 私有字段）尚未开放，v0.1 只读。
- 轮次键优先用消息 id，无 id 时退化为内容哈希；compaction 会重置策略。
- token 数为字符估算，仅供相对比较，不是计费口径。
- 快照**磁盘 primary**：Windows 下存于 `%LOCALAPPDATA%\opencode\context-editor\`（per-user 目录，天然隔离），ndjson 记录 + 内容寻址 body blob + hash 去重；钩子进程只 append、GUI 进程只读，跨进程可见。重启不丢（保留策略可后续加 retention）。

## 开发

```bash
bun install
bun test          # 30 个单测：三格式 round-trip / 外科补丁 / 策略重放与自愈 / note 注入
bun run typecheck
bun run build     # vite + @opencode/plugin/gui/vite 官方预设 → dist/gui-experimental.cjs
bun run watch     # 改动即热重载所有窗口的 GUI
```

需求规格（EARS 格式，含实现状态）见 [docs/REQUIREMENTS.md](docs/REQUIREMENTS.md)。

## Roadmap

- wire 层补丁编辑 + lint 自动修复（孤儿工具块 / 角色交替 / cache 断点重排）
- dry-run（≥2.4.4，`event.response` 直接应答）
- 钩子链 provenance diff（标注每段 body 差异的来源插件）
- 缓存失效成本预估（基于 usage.cache_read 反推）

## License

MIT