# opencode-context-editor

> 查看并编辑 OpenCode 每次发给模型的完整上下文：system / 对话轮次 / 工具 / 生成参数 / HTTP wire body，以及每会话持久化 Note。

**Status:** experimental · **Target:** OpenCode `2.4.3`（桌面实测 `v2.4.3-1`）· **Plugin SDK:** `@opencode/plugin@2.4.3` · **平台：仅考虑 Windows**。

## Features

- **单页 GUI，少按钮**：默认只有一张状态卡（状态点 + “下次发送”摘要 + 请求历史），“诊断”折叠到底部；没有多余页签和按钮。
- **编辑下次发送的上下文**：在“下次发送”里勾掉整轮对话（删除线）、禁用工具（置灰）、改生成参数；出现“应用修改 / 放弃”两个按钮，应用后对**下一次及之后每次**模型调用生效（声明式策略，跨进程、跨重启）。
- **请求历史内联展开**：点任意一次请求，行内展开当时的 system / messages / tools / options（assembled）或 HTTP wire body（wire），不跳页、不弹窗。
- **捕获以磁盘为唯一事实源**：钩子进程追加 ndjson + 内容寻址 body blob，任何应答 RPC 的进程读同一 per-user 目录，捕获状态不再依赖“哪个进程/实例活着”。
- **2s 轮询不打断操作**：复用数组引用、折叠/展开受控，刷新不会把已展开的折叠收回、不丢输入焦点。
- **Note 独立页签**：顶部“上下文编辑器 / 笔记”两个平行页签（magpie 风格）；笔记页支持多个命名 Markdown 文件（default / todo / …），可新建/切换/删除，编辑自动保存；开启后每次请求自动把非空笔记作为**末尾** system 块注入（`<session-note name="…">…</session-note>`，保持前缀缓存）；另提供 `session_note` 工具（list / read / write / append / edit / clear / delete，其中 edit 按 old_text→new_text 外科式替换中间行，无需整篇重写）让 AI 编辑同一批笔记。
- **日志可复制**：诊断里“复制日志”一键复制纯 JSON（含 hookCounts / storeRoot / 实例列表），便于排障与反馈。

## Install（Windows，本地目录）

OpenCode 的 `plugin add github:` 安装路径受上游 Bun 缺陷影响在本版本必失败，**请用本地目录安装**：

1. 把本仓库放到本地，例如 `C:\opencode-plugins\opencode-context-editor`。
2. 在该目录执行 `bun install && bun run build`（产出 `dist/gui-experimental.cjs`）。
3. 在**跑会话的那个 server** 的项目 `opencode.json`（或全局 `~/.config/opencode/opencode.json`）里加：
   ```json
   { "plugin": ["C:/opencode-plugins/opencode-context-editor"] }
   ```
   注意：插件要加在**实际跑模型调用的 server** 的配置里；桌面 sidecar 与项目 server 是不同进程，加错地方会出现“面板有、捕获 0”。
4. 重启该 server / 重新加载窗口，发一条消息触发模型调用，面板即有捕获。

## 存储与排障

- 存储根：`%LOCALAPPDATA%\opencode\context-editor\`（可用环境变量 `CE_STORE_DIR` 覆盖）。
  - `sessions/<sid>/requests.ndjson`、`messages.ndjson`、`systems.ndjson`、`bodies/<sha>.bin`、`policy.json`、`note.md`
  - 根目录 `logs.ndjson`、`instances.ndjson`
- “捕获 0 / captured=false”排查：看诊断的 `storeRoot` 与 `instances`；确认跑会话的 server 与应答面板的 server 读**同一个** storeRoot；确认该 server 的 `opencode.json` plugins 含本插件且加载后跑过模型调用。
- 走 WebSocket 流式的 provider 不经过 `http.request` 钩子（wire 为空），但 `context` 仍会捕获。

## Develop & verify

```bash
bun install
bunx tsc --noEmit
bun test                 # 纯函数单测（policy / ir）
bun run build           # 产出 dist/gui-experimental.cjs
```

本地浏览器预览（gitignored，不推送）：`preview/` 下 `build.mjs` + `index.html` + `entry.tsx`，用 mock RPC 驱动真实 `src/gui.tsx`，`python3 -m http.server 8799` 后访问。

## Layout

```
src/index.ts      插件入口：三个会话钩子 + RPC handlers + session_note 工具
src/policy.ts     纯函数：turnKey/applyPolicy/healPolicy/withNote（可单测）
src/ir.ts         wire body 解析/格式识别/无损往返校验
src/store.ts      磁盘 primary 存储（ndjson + 内容寻址 blob + note）
src/rpc.ts        RPC 契约（ContextEditor group）
src/gui.tsx       单页 Solid GUI（状态卡 + 内联展开 + 诊断）
src/build.ts      构建 dist/gui-experimental.cjs
test/             bun:test 单测
docs/             官方插件文档要点与行为合同
```

## License

MIT