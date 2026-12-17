# 需求规格（EARS）

句式：Ubiquitous 无条件 / WHEN 事件驱动 / WHILE 状态驱动 / IF-THEN 异常处理 / WHERE 可选特性。
状态：✅ v0.1 已实现 · 🔜 规划中。目标运行环境 OpenCode 2.4.3。

## 一、捕获与可视化（CAP）

1. REQ-CAP-01【Ubiquitous】✅ 系统应通过 `session.hook("http.request")` 捕获每次发往模型供应商的出站请求，包括 URL、headers、完整 JSON body。
2. REQ-CAP-02【WHEN】✅ 当捕获到出站请求时，系统应根据 URL 路径与 body 结构判定其 wire 格式（Anthropic Messages / OpenAI Chat Completions / OpenAI Responses），并解码为统一中间表示（IR）。
3. REQ-CAP-03【IF-THEN】✅ 若请求格式无法识别，则系统应将该请求标记为 unknown，以原始 JSON 只读展示，不启用编辑。
4. REQ-CAP-04【Ubiquitous】✅ 系统应完整可视化请求的四类内容：system 全部块、messages 全部轮次与 parts（文本/图片/tool_use/tool_result/reasoning）、tools（名称/描述/Schema）、params（temperature、max_tokens、tool_choice、thinking 等）。
5. REQ-CAP-05【Ubiquitous】✅ 系统应为每个 system 块与每条轮次显示估算 token 数（字符估算，仅供相对比较）。
6. REQ-CAP-06【WHEN】✅ 当请求体存在 IR 未建模字段时，系统应在原始 body 视图中完整展示，不得静默丢弃。

## 二、无损保证（IR）

7. REQ-IR-01【Ubiquitous】✅ 系统应保证 `encode(decode(body))` 与原始 body 的规范化 JSON 完全一致。
8. REQ-IR-02【IF-THEN】✅ 若 round-trip 校验失败，则系统应将该请求标记为有损（lossy）并在 UI 显著标示。
9. REQ-IR-03【Ubiquitous】✅ 系统应以原始 body 为写回基底，仅覆盖实际修改的路径，未触碰字段原样保留。
10. REQ-IR-04【WHERE】✅ 在发布版本中，系统应附带覆盖三种 wire 格式的 round-trip 一致性测试且全部通过。

## 三、语义编辑（SEM）

11. REQ-SEM-01【WHEN】✅ 当用户删除某一历史轮次时，系统应以"该 user 消息至下一条 user 消息之前的全部消息"为最小删除单位，通过 `session.hook("context")` 在后续每次模型调用前剔除。
12. REQ-SEM-02【IF-THEN】✅ 若用户尝试删除当前轮（最后一条 user 消息），则系统应拒绝该操作并在 UI 禁用该项。
13. REQ-SEM-03【IF-THEN】✅ 若剔除后消息序列不含任何 user 消息，则系统应放弃本次过滤，按原始上下文发送。
14. REQ-SEM-04【WHEN】✅ 当用户禁用工具或覆盖生成参数时，系统应在语义层应用修改，由 OpenCode 重新序列化。
15. REQ-SEM-05【Ubiquitous】✅ 语义编辑应仅作用于发送视图，不得改写会话持久化历史；UI 应明示此边界。
16. REQ-SEM-06【WHEN】🔜 当用户编辑消息 part（改文本/删图片/删 reasoning）时，系统应在语义层替换对应 message 对象。

## 四、线上编辑（WIRE）

17. REQ-WIRE-01【WHEN】🔜 当用户修改语义层无法表达的字段（cache_control 断点、prompt_cache_key、provider 私有字段、headers）时，系统应在 `http.request` 钩子中以 patch 形式应用。
18. REQ-WIRE-02【Ubiquitous】✅ 编辑策略应为声明式规则，每次请求从原始上下文重放，禁止累积叠加（幂等性有单测覆盖）。
19. REQ-WIRE-03【WHERE】🔜 在用户新增无执行器的工具时，系统应警示调用将失败，并可选注册 echo 影子工具。

## 五、约束校验与自动修复（LINT）

20. REQ-LINT-01【WHEN】✅（语义层）编辑提交时系统应校验：当前轮保护、user 消息存在性、轮次键与工具名有效性。
21. REQ-LINT-02【WHEN】🔜（wire 层）当编辑产生可自动修复的违规（孤儿工具块/连续同角色/空块/断点超限）时，系统应自动修复并列出明细。
22. REQ-LINT-03【IF-THEN】🔜 若存在不可自动修复的违规，则系统应阻止应用并定位到具体节点。

## 六、Dry-run 与验证（DRY）

23. REQ-DRY-01【WHERE】🔜 在 OpenCode ≥ 2.4.4 环境中，系统应提供 dry-run：设置 `event.response` 直接应答，不产生真实供应商调用。（2.4.3 无此字段）
24. REQ-DRY-02【WHEN】🔜 当用户执行 dry-run 时，系统应展示编辑后的最终 body 及其与原始 body 的 diff。
25. REQ-DRY-03【Ubiquitous】✅ 系统应保证语义视图与策略重放结果一致（同一纯函数），wire 捕获提供最终真值对照。

## 七、来源追溯与 Diff（DIFF）

26. REQ-DIFF-01【WHEN】🔜 当请求经过钩子链后，系统应对比进入本插件时的 body 快照与最终出站 body，按 JSON Patch 分段展示差异。
27. REQ-DIFF-02【WHERE】🔜 在可获取其他插件修改信息时，系统应为每段差异标注来源。
28. REQ-DIFF-03【IF-THEN】🔜 若差异来源无法判定，则应标注"未知来源"而非猜测归属。

## 八、状态与持久化（STATE）

29. REQ-STATE-01【Ubiquitous】✅ 编辑策略应存储于磁盘 policy.json 与 server 侧 `ctx.storage`（双写），以 sessionID 为作用域，跨进程/多窗口共享。
30. REQ-STATE-02【WHEN】✅ 当策略写入时，系统应校验引用的轮次键/工具名仍存在，剔除失效引用。
31. REQ-STATE-03【WHEN】✅ 当会话发生 compaction 时，系统应清空该会话策略并广播变更。
32. REQ-STATE-04【WHEN】✅ 当任一窗口修改策略时，系统应通过 RPC `changed` 事件使其他窗口刷新（400ms 节流）。

## 九、界面（UI）

33. REQ-UI-01【Ubiquitous】✅ 系统应以 GUI 侧边**单页**面板（无页签）提供三个分区：「下次发送」内联编辑轮次/工具/System/参数/笔记；「请求历史」逐行内联展开详情（搜索、复制 JSON、有界 body 预览/加载完整）；「诊断」默认折叠展示日志与钩子计数。顶部以状态点+捕获计数 glanceable 呈现。静止态不含命令按钮（仅勾选框/折叠箭头/文字链）；「应用修改/放弃」条仅在有未提交编辑时出现，"清空全部编辑"文字链仅在有生效策略时出现。
34. REQ-UI-02【WHEN】✅ 当用户切换会话时，面板应响应式更新为新会话数据，不残留旧状态，并取消未决的笔记保存计时器。
35. REQ-UI-03【WHEN】✅ 当用户点击"应用修改"时策略才生效；禁止逐次勾选即时生效，以限制前缀缓存失效次数。笔记输入则防抖（≈700ms）自动保存并显示"保存中/已自动保存"，无独立保存按钮。
36. REQ-UI-04【WHERE】🔜 在大屏场景下提供全屏 overlay 入口。

## 十、安全与性能（SAFE）

37. REQ-SAFE-01【IF-THEN】✅ 若任何钩子回调内部异常，系统应捕获记录后放行原始请求，绝不允许因插件故障导致模型调用失败。
38. REQ-SAFE-02【Ubiquitous】✅ 系统应对展示与留存的 headers 脱敏（authorization / x-api-key / cookie 等掩码），快照与日志不得出现明文凭证。
39. REQ-SAFE-03【WHILE】✅ 在钩子执行期间，策略读取应命中内存缓存（写入时预热），避免高频 tool loop 下的重复存储 IO。
40. REQ-SAFE-04【Ubiquitous】✅ 请求记录应磁盘 primary 存储于 per-user 状态目录（Windows `%LOCALAPPDATA%\opencode\context-editor`），ndjson + 内容寻址 body blob + hash 去重；单 body 预览 2MB、完整读取 16MB、捕获上限 32MB，超限标记 truncated；不上传。

## 十一、成本与缓存提示（COST）

41. REQ-COST-01【WHEN】🔜 当编辑将改变请求前缀时，系统应基于最近响应的 cache_read token 数展示预计成本与首字延迟增量。

## 十二、兼容性（COMPAT）

42. REQ-COMPAT-01【Ubiquitous】✅ 系统应锁定 `@opencode/plugin@2.4.3` 精确版本，并在 README 声明兼容区间。
43. REQ-COMPAT-02【IF-THEN】✅ 若运行时事件字段形状与预期不符，系统应安全放行并输出诊断日志，不得抛错中断请求。

## 十三、跨进程与磁盘存储（XPROC）

44. REQ-XPROC-01【Ubiquitous】✅ 系统应以磁盘为捕获/策略/日志的唯一事实源：钩子进程只 append，GUI/RPC 进程只读，使不同 server 进程间可见同一会话数据。
45. REQ-XPROC-02【WHEN】✅ 当 RPC `getState/getWire/getRecord/getLogs` 被调用时，系统应从磁盘重建视图（最新 assembled 重建轮次/工具/system/options；body 按 hash 读 blob 并有界解压），不依赖本进程内存是否捕获过。
46. REQ-XPROC-03【WHEN】✅ 当 `setPolicy` 被调用时，系统应同时写内存缓存、磁盘 policy.json 与 ctx.storage，使另一进程的钩子下次 dispatch 能读到策略。
47. REQ-XPROC-04【WHILE】✅ 在 GUI 可见期间，系统应以 ≤2s 轮询 + `changed` 事件订阅刷新；隐藏时停止轮询。
48. REQ-XPROC-05【IF-THEN】✅ 若 body 带 content-encoding（gzip/deflate/br），系统应在读取时解压并有界截断，返回 truncated/fullBytes/moreAvailable 供 UI 提示"加载完整"。

## 十四、会话笔记（NOTE）

49. REQ-NOTE-01【Ubiquitous】✅ 系统应为每个会话维护**多份命名** Markdown 笔记（`notes/<name>.md`，名字由用户/AI 指定，缺省 `default`），存于 per-user 状态目录、仓库之外，跨重启持久；名字中的路径不安全字符应被 sanitise。
50. REQ-NOTE-02【WHILE】✅ 在自动注入开启期间，系统应在 `context` 钩子中把**每份非空笔记**按名字排序作为尾部 system 块（`<session-note name="…">…</session-note>`）附加到每次模型请求；尾部追加以保持前缀缓存不变。
51. REQ-NOTE-03【IF-THEN】✅ 若某份笔记为空/纯空白则跳过该块；若自动注入（总开关）关闭则不注入任何笔记块（no-op）。
52. REQ-NOTE-04【WHEN】✅ 当用户选择/新建/删除笔记、在编辑区输入（防抖自动保存）或切换自动注入时，系统应经 RPC `setNote`（带 name）/`deleteNote` 写盘并广播变更；GUI 与 AI 看到同一组笔记。
53. REQ-NOTE-05【Ubiquitous】✅ 系统应注册 `session_note` 工具（action=list/read/write/append/clear/delete，name 可选缺省 default），使 AI 能按名字读写当前会话笔记；工具以 `toolCtx.sessionID` 定位会话，写后广播变更。
54. REQ-NOTE-06【IF-THEN】✅ 若运行环境不提供 `ctx.tool.transform`，系统应跳过工具注册而不影响捕获与注入（guard）。
55. REQ-NOTE-07【WHEN】✅ 当笔记被注入时，系统应记录 `note.inject` 日志（含份数与总字节）并在装配快照中保留这些 system 块，供请求历史详情查看。
56. REQ-NOTE-08【IF-THEN】✅ 若存在旧版单文件 `note.md` 且 `notes/default.md` 尚不存在，系统应在首次访问时将其迁移为 `notes/default.md`（即使 `notes/` 已含其它命名笔记）；若 default 已存在则不覆盖。
57. REQ-NOTE-09【WHEN】✅ 当用户删除某份笔记时，系统应仅移除该文件并刷新列表与选中态，不影响其它笔记与总开关。

## 十五、上下文构成可视化（VIS，magpie 风格）

58. REQ-VIS-01【Ubiquitous】✅ 系统应按 magpie-context 的分层口径计算每次装配请求的 Token 构成：System / Tools / History（user+assistant 文本与 tool_use）/ Tool Results（tool-result 内容），四层之和等于该请求估算总量。
59. REQ-VIS-02【WHEN】✅ 当面板刷新时，系统应展示最新请求的分层堆叠条与图例、对标模型物理上限的水位条（>60% 黄、>85% 红），以及最近 60 次请求的增长趋势柱；compaction 以 ✂ 标记、单轮增量 >15k 以 ⚡ 标记。
60. REQ-VIS-03【WHEN】✅ 当用户点击趋势柱（非 compaction）时，系统应下钻展开对应请求详情；详情内每条消息显示 token 数、字符数与占本轮比例，并支持按 System/User/Assistant/Tool 角色筛选与单条复制。
61. REQ-VIS-04【Ubiquitous】✅ 系统应给出「Token 消耗源 Top」排行（按工具名聚合 tool-result 注入量，取前 5）；模型上限未知时水位条隐藏、仅显示已用总量，不得编造上限。
62. REQ-VIS-05【IF-THEN】✅ 若旧装配记录缺少构成字段，系统应在读取时按同一口径回算，保证趋势与堆叠条不因历史数据缺字段而空白。

## 验收闸门

任何版本回归必须先过：REQ-IR-01（round-trip 恒等）、REQ-SAFE-01（钩子永不抛错）、REQ-SEM-02/03（当前轮保护与 user 存在性保险丝）。