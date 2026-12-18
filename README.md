# opencode-context-editor

OpenCode v2 插件：把**实际发送给 LLM 的上下文**完整可视化，并可编辑——删除某轮对话让后续请求不再携带它、禁用工具、覆盖生成参数；同时在 HTTP 出口捕获最终线上请求体，做到"所见即所发"。

> 目标版本：**OpenCode 2.4.3**（`@opencode/plugin@2.4.3`）。插件 API 处于 beta，其他版本不保证兼容。

## 功能

- **两个平行页签**：侧栏并列「上下文编辑器」与「会话笔记」。编辑器页顶部一个状态点 +「已捕获 N 次请求」，正文三个分区——「下次发送」（即将发出的上下文，内联编辑）、「最新完整请求」（单个统一请求的可读结构视图）、「诊断」（默认折叠）；静止时零按钮，只有勾选框与折叠箭头，仅当存在未提交编辑时才出现「应用修改 / 放弃」。笔记页为独立卡片，不再挤在编辑器折叠里。两页共用同一份捕获状态与 2s 轮询，切换不重复请求、不丢编辑态。
- **内联编辑（下次发送）**：轮次勾选剔除/恢复整轮（user + 其后的 assistant/tool 消息一起处理，绝不拆散工具调用配对）；工具芯片逐个开关；System 块、生成参数 JSON 折叠查看与编辑。
- **最新完整请求（统一可读视图）**：不再罗列 context/primary 两行 raw JSON，而是把最新一次装配（语义）与其关联的出站（wire，经 assembledID 链接）合并成**一张统一请求卡**默认展示：System 分块折叠（Markdown 渲染）、消息按角色渲染——text 走 Markdown、tool-call 显示工具名+输入、tool-result 显示工具名+输出（长内容折叠），摘要行不再空白；工具芯片展开可见描述+**输入 schema**；options 一小块 JSON；出站独有的 url/format/脱敏头/真实字节/lossless 收进「出站细节」折叠；原始 JSON 降级为「查看原始 JSON」折叠+一键复制。历史导航弱化为构成卡趋势柱点选 + 上一条/下一条/回到最新，不再整屏罗列。超大 wire body 先给 2MB 预览、可加载至 16MB。
- **所见即所发逐字节对照**：统一请求卡内一个「与实际出站逐字节对照」折叠——把编辑后（生效）语义按厂商格式重拼为预测 body，与捕获的真实出站 body 规范化后逐字节比对。完全一致显示绿色 ✓；否则给出「N 处内容出入 · M 处 SDK 附加」徽标并逐路径列差异（仅预测有／仅实际有／值不同，附两侧取值）。SDK 附加字段（stream／缓存标记／id／生成参数）标灰属预期，内容级出入标红才需关注。对照随当前策略实时重算，剔轮/禁工具后立即反映；出站被截断或格式不可预测时明确提示，不会误报一致。
- **上下文构成可视化（magpie 风格，生效口径）**：参考 magpie-context 的呈现——顶部「上下文构成」卡给出分层 Token 堆叠条与图例（System 紫 / Tools 蓝 / History 绿 / Tool Results 橙）、对标模型物理上限的水位条（绿/黄/红）、逐请求增长趋势柱（✂ 标记 compaction 突降、⚡ 标记单轮激增 >15k），点趋势柱即把统一请求卡切换到该次请求。**构成/水位/Top 消耗源按当前策略生效后实时重算**（对语义副本套用 policy 再 compose），勾选剔轮/禁工具立即反映，与真正将发送的内容同口径；趋势柱保留各次落盘时的历史口径。另附「Token 消耗源 Top」排行。数据全部来自本插件已捕获的装配/出站记录与 token 估算，不依赖外部日志解析。
- **会话笔记（Note，多文件，独立页签）**：参考 opencode-notes 并扩展为**每会话多份命名笔记**（`notes/<name>.md`，名字自取，缺省 `default`；旧版单文件 `note.md` 自动迁移）。开启自动注入后，每份非空笔记按名字排序作为尾部 system 块（`<session-note name="…">…</session-note>`）附加到每次模型请求（尾部追加，不破坏前缀缓存）；笔记页以芯片切换笔记、＋新建命名、**重命名**（目标已存在则拒绝、不覆盖）、输入防抖自动保存（无保存按钮）、文字链删除；笔记框**撑满页签剩余高度**，并以「编辑 / 预览」一个链接切换——预览为内置轻量 **Markdown 渲染**（标题/列表/代码块/引用/链接，先转义防 XSS），编辑为等宽 textarea；AI 也可通过 `session_note` 工具 list/read/write/append/edit/clear/delete 按名字编辑同一组笔记，其中 edit 为外科式 old_text→new_text 替换（匹配须唯一，或 replace_all 全替换），改中间行无需整篇回写。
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

重启 OpenCode Desktop，会话侧边栏出现 **上下文编辑器** 与 **会话笔记** 两个平行标签页。TUI 无 GUI 面板（server 侧策略与捕获仍然生效）。

## 使用

1. 发起一次模型调用后面板即有数据（捕获自钩子并落盘，插件加载前的历史请求不可见）。
2. 「下次发送」分区直接勾选编辑轮次/工具；出现「应用修改 / 放弃」条时点**应用修改**才生效——刻意不做逐条即时生效，避免每勾一次就废掉一次前缀缓存。
3. 切到「会话笔记」页签：点芯片切换笔记、＋新建输入名字回车创建、**重命名**输入新名字回车（重名拒绝）、输入即自动保存（防抖）、文字链删除当前笔记；「编辑 / 预览」切换 Markdown 渲染与原文编辑，笔记框撑满剩余高度；勾选"自动注入"后每次请求都会带上所有非空笔记；AI 亦可用 `session_note` 工具按名字编辑同一组笔记。
4. 「最新完整请求」卡默认展示最近一次请求的可读结构：展开消息看工具调用/结果、展开工具看 schema、展开「出站细节」看 url/头/字节；展开「与实际出站逐字节对照」看预测与真实出站是否逐字节一致、差异在哪；用上一条/下一条或点构成卡趋势柱切换历史请求；「查看原始 JSON」折叠里一键复制合并后的 semantic+wire。
5. 「诊断」折叠展开看钩子计数/实例/存储路径与日志；有生效策略时出现"清空全部编辑"文字链一键重置。

## 已知限制

- OpenCode 2.4.3 的 `http.request` 钩子没有 `event.response`，**dry-run 不可用**（2.4.4 起开放，见 roadmap）。
- wire 层编辑（headers、cache_control 断点、provider 私有字段）尚未开放，v0.1 只读。
- 轮次键优先用消息 id，无 id 时退化为内容哈希；compaction 会重置策略。
- token 数为字符估算，仅供相对比较，不是计费口径。
- 快照**磁盘 primary**：Windows 下存于 `%LOCALAPPDATA%\opencode\context-editor\`（per-user 目录，天然隔离），ndjson 记录 + 内容寻址 body blob + hash 去重；钩子进程只 append、GUI 进程只读，跨进程可见。重启不丢（保留策略可后续加 retention）。

## 开发

```bash
bun install
bun test          # 61 个单测：三格式 round-trip / 外科补丁 / 策略重放与自愈 / 多笔记注入与迁移 / 笔记外科 edit 与重命名 / markdown 渲染 / magpie 构成与上限 / 预测重拼与逐字节对照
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