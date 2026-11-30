# 开发与验收记录

- Paseo 0.18 的 antigravity 不会把 `ask_question` 转成待回答请求。插件在确认飞书发起的回合仍在提问后取消该回合，并把题目作为普通回复发出。用户的下一条消息按普通任务派发。

- F7、G6 或媒体声明文件在插件加载时读取：修改后要重载插件；Paseo 会在下一条消息之前自动重开旧 agent 会话，重新注入工具。运行中绑定变化（例如 F6 建群绑定、退群）造成的工具变化，要等 agent 下次打开时才生效。插件不主动调用 agent 的 reload，以免中断用户回合。宿主路径见工具送达调查报告中的 `agent-prompt.js:66`。

| 现象 | 根因 | 修复 | 怎么验证 |
|---|---|---|---|
| 宿主加载飞书 SDK 时读 __dirname 失败 | 宿主 eval 的 CommonJS 包没有模块目录，SDK 初始化同步探测版本文件 | 在唯一 runtime-loader 内为同步初始化暂设不可用路径，随即恢复 | C6 用宿主侧 require 构造 Client，C1-G4 检查版本探测路径 |
| 平台事件被确认，群里却无回复 | EventDispatcher 拍平事件并用 Symbol 标记类型，手工传对象漏掉了这一步 | 归一化识别 SDK 分发形状，FakeLark 用真实 dispatcher.invoke | D5-1 从外层 wire event 走到回群卡片 |
| 宿主看到入口导出的 class 为 undefined | Hermes interop 对模块导出做转换 | 类留在内部模块，服务入口只导出 default 函数 | D6 核对真实入口导出并执行贡献与清理 |
| 后台任务拿不到长期 PaseoApi | 回调上下文与插件注册上下文生命周期不同 | 插件在有凭据时通过公开 client 自建本地连接，cleanup 关闭 | D0 用合成端点核对连接和清理，D6 验证无凭据启动 |
| 中文旁边的 @ 键剥离不正确 | 正则的 `\b` 对中文无效，且短键可能是长键前缀 | 匹配归一化 mention 的完整键，保留相邻文字，长键优先 | 运行 tests/core 下 mentions 用例，检查中文相邻和重叠键 |
| 第二张卡限频后第一张也重发 | 只保存整条回复的结果，无法知道前面哪些卡已确认 | 逐张保存 cardsSent，每张使用稳定 cardUuid | D5-4 断言发送下标依次为 0、1、1 |
| 限频累计次数越界或第一次退避过长 | 未在上限终止，或用自增后的次数查退避表 | 先按旧 attempts 算延时，到 50 次进入终态 | B5-rate-limit-cap 与 B5-U1-backoff-before-increment-and-due |
| Windows rename 偶发 EPERM | 文件被其他进程短暂占用，直接替换会失败 | 在写盘层有限次重试可恢复的 rename 错误，最终失败向上传递 | 运行 tests/store 的 Windows rename 重试及失败保留原件用例 |
| 重启后已派发的回复消失 | sent 且 reply 为空的任务未被 resumable 选中 | 恢复这一状态，仅从原游标继续取回复 | D5-3 在这个断点重启，验证 send 只调用一次 |
| 多客户端并用时拿到别的回复 | 边界之后最后一条消息可能属于另一个请求 | 按请求标识定位 turnId，再取该回合的最后一段连续助手文本；静默窗口结束仍无法关联时发提示 | D1-canonical-paged-interleaved 和 D1-canonical-no-message-id |
| 同一回合的飞书回卡只有最后几个字 | provider 把助手正文拆成连续的 canonical 条目，逐条覆盖会丢失前文 | 按回合拼接最后一段连续助手文本，工具调用分隔正文，累计全文取最长段，跨页保留进度 | D1-S1 三项测试分别覆盖增量、工具调用和累计全文，D5-1 核对实际回群卡片 |
| 粘贴出来的有效码无法识别 | NFKC 保留部分零宽字符和分隔符 | 在候选码识别时去零宽并统一连字符 | U1-P4 逐字符用例和 F1-V17 |
| 第 501 个绑定在写盘时出错 | 配对转换与存档上限需同步 | 新增前返回 BINDING_LIMIT，换群与换人沿用已有名额 | P9-binding-limit 三例和 R1-binding-limit-notifies-and-preserves-code |
| 500 条锁记录满额后新群的首个失败消失 | 从含新群的集合淘汰会选中新群 | 加入新记录前从旧集合淘汰，优先最久未失败的未锁群，全锁时选最早解锁的群 | P9-evict 两例 |
| 退群事件丢失，绑定残留 | 可选 operator 格式异常使整个事件校验失败 | 单独解析 operator，异常或空串转 null | F1-V18 走 SDK 解绑；M1-R3 核对 null |
| 关闭连接后无法验证迟到投递 | FakeLark.close 清空了活动 dispatcher | 测试在关闭前捕获 dispatcher，关闭后再 invoke | M2-acks-without-handler-and-rejects-late-delivery-after-stop |
| 修改装配文件后范本行号失效 | 范本以精确行号定位示例 | 在原引用处保留真实入口，新增行为放入对应模块或函数 | D7-nine-sections-point-to-existing-code-and-checks |
| 锁期内绑定人发有效码可能进入任务正文 | P9 对锁期内绑定人返回 pass | 路由到建任务前识别仍有效的摘要，保留配对码，普通消息照常派发 | R0-R1-locked-owner-live-code-stays-out-of-jobs |
| Date.toString() 可解析，配对状态却未通过校验 | 核心会原样保留创建时间，长日期字符串超过存档限制 | 装配层使用注入 clock 的 ISO 字符串 | F1-V19 核对签发与到期时间，F1-V1 核对绑定时间 |
| 日志首行与提交号逐字比较失败 | 写日志时加了 UTF-8 BOM | 以无 BOM UTF-8 写入提交号和检查输出 | 读取日志原始字节并与 git rev-parse HEAD 核对 |
| 同一 App ID 换错 Secret 仍可通过验证 | SDK 默认 token 缓存只按 App ID 分区，多个 client 共享 | 为每个 client 建独立 DefaultCache，使用 SDK 获取新 token | F2-A-V1-A1-A2-A3-A4-A5-A8-secret-lifecycle 用已验证的同一 ID 触发 token 请求失败 |
| token 业务拒绝被当成网络故障 | 缺 tenant_access_token 时 SDK 将 code 写进普通 Error 的固定前缀；HTTP 失败则保留 Axios 错误 | 按阶段及状态分类，仅将封闭错误码交给 RPC | F2-A-V1-A2-token 系列与 info 系列使用真实 SDK 解析 JSON |
| 群名查询在列表返回后仍在占用连接 | 列表等待截止和后台请求取消属于两个生命周期 | 每次列表单独限时；会话停止时撤销 HTTP 请求、排队任务和列表等待 | F2-A-V1-A6-cache-ttl-partial-deadline-concurrency-and-abort |
| 派发结果不确定时，切换语言并重载后，同一 messageId 的重试正文发生变化 | 每次派发都按当前群消息语言重新拼接 inbound 前缀 | 首发和重试统一使用 en.inbound | F2-A-V1-A7-D2-same-key-same-body-after-host-reload 比对两次发送的 messageId 和完整正文；F2-A-V1-A7-language-applies-to-next-notice-and-fixed-reply 核对两种语言下的群内文案和英文前缀 |
| 测试另一应用后，连接页显示原应用 ID 和另一机器人的名字 | 测试成功就改写了共享的 botName | 仅为当前已保存的 App ID 更新名字，其他名字随本次测试返回 | F2-A-G1-test-name-belongs-to-saved-application |
| 宿主读取语言偏好一直未返回，连接停在 starting | 启动在建连前无限期等待读取结果 | 用会话时钟限时两秒，超时回退英文并保留订阅，stop 取消等待 | F2-A-G2-initial-read-deadline-updates-and-stop |
| 多个群名查询失败或被 stop 中止时，每个请求都输出诊断 | SDK 在 chat.get 的异常路径调用普通 client 的 logger | 群名查询复用本会话专用的静默 client | F2-A-G3-chat-errors-and-stop-aborts-are-quiet |
| 飞书成功返回空群名，一分钟后列表又发起查询 | 以名字是否为空判断请求成功 | 按请求结果选择缓存时长，成功空名也缓存十分钟 | F2-A-G4-empty-success-cached-for-ten-minutes |

- Hermes 检查只走客户端本地导入图。占位页只引文案，未接 RPC 时不会触达共享错误类；设置页接入契约后该类会被检出。错误类放在 server/core，确保纯配对逻辑也能引用，具体文案仍由客户端按错误码选择。
- Paseo 0.16.2 中服务端显示 running，不代表设置页可以渲染。addSettingsScreen 的安装级上下文含 RPC、Paseo API、翻译，但在实际 WebUI 中没有 agent 状态源，useAgents 报 “Plugin state hooks must run inside a plugin host”。仅编译客户端、验证注册或替身测试无法发现；必须在真实插件详情页挂载验证。 解决：通过服务端 handler 的 context.paseo.agents.list 分页查询，以普通 RPC 提供给设置页；合成 agent 已在真实选择器出现。

| 现象 | 根因 | 修复 | 验证 |
|---|---|---|---|
| 飞书网络被阻断，设置页却显示运行中 | SDK 的 start 发起异步握手后返回。网络错和端点返回 1000040343 都由 SDK 重试，首连时没有 ready 回调 | 监听当前 socket 的就绪、断线和失败回调，首连等待 15 秒再显示网络提示 | F2-C-C1-C3-real-sdk-blocked、internal-error 和 terminal 使用真实 WSClient 与本地 HTTP 桩 |
| App ID 格式错误，点击重新连接也没有报错 | SDK 检查 App ID 时静默返回，没有连接回调 | 启动、测试和保存前检查长连接格式，旧文件仍可显示和移除 | F2-C-C2-invalid-id-start-test-save 检查 FEISHU_AUTH、请求次数和磁盘内容 |

- 停机前已提交的异步 rename 可能在撤销临时文件的 EBUSY 退避期间完成，这是停机前已受理的写入；未完成清理期间继续持有租约，停机后不再发起新的发布。

- 新建机器人时，取消或到期会中止该次 SDK 轮询；SDK 结束且没有返回凭据后，本地操作才进入取消或过期终态。用户若先在飞书网页确认，随后取消或等待到期，飞书开放平台可能已经创建应用，而插件没有取得凭据及本地记录。可在确认应用归属后使用「导入」接回该应用；本地终态不证明远端没有应用。

- 回退旧版前先确认没有挂起的迁移诊断（`ownerUnion.migrate` / `pinConfig.migrate`）：启动迁移写入侧车失败时会记录诊断、保留根 `state.json` 遗留字段而不阻断新版兼容入口启动，并在下次启动时重试迁移；迁移完成前，根状态仍包含旧版不认识的字段，不能直接装回旧版读取。回退前按顺序确认两件事。第一，用 `paseo plugin logs feishu-bots --json` 查最近一次启动以来有没有这两条诊断；有的话，先重启插件一次，让它重试迁移，再查一遍。第二，打开插件数据目录（`secrets/` 所在的那一层）下的 `state.json`，确认 `verifiedFeishuIdentity` 里没有 `unionId`，`gCardInstances` 里也没有任何一项的 `pin` 是 `"needs_configuration"`。两项都满足，才可以装回 5b6fe20。

- 从 P023 起（新建机器人建好后读回飞书里的名字）的版本退回 3902412 或更早之前，先清掉新字段。P023 会在插件数据目录（`bots.v2.json` 所在的那一层）的 `bot-operations.v1.json` 里写 `presetName`、`nameCheckedAt`，旧版严格校验这份文件，见到不认识的字段就判存储损坏，所有子机器人都起不来，管家菜单也不能用。做法：先停插件，在插件源码目录跑 `node scripts/rollback-p023-strip.mjs <插件数据目录>`，再装回旧版。脚本只删这两个字段，删之前把原文件备份成 `bot-operations.v1.json.p023-backup-<时间>`，用临时文件加改名的方式写回；文件不存在或者没有这两个字段时什么都不做，退出码为 0；文件不是合法 JSON 时不改，退出码为 2。名字本身（`name`）保留读回的真实名字。测试见 `tests/store/p023-rollback-strip.test.mjs`，里面用 3902412 的 schema 做对照。

- 管家菜单发布与回退演练记录（M6c，测试应用 T，起点版本 `1.0.1` → 回退版本 `1.0.2` → 上线版本 `1.0.3`）：
  - **撤掉全部菜单时不能直接以「开启」状态保存空列表**：删除「新建机器人」「我的机器人」两项后若「菜单状态」仍为「开启」，点保存会报错「请至少配置一个菜单」；需将「菜单状态」切换为「关闭」再保存并发布（本次回退版本 `1.0.2`，保留原有 7 项事件与 `card.action.trigger` 回调不变）。
  - **关闭再重新开启菜单时的编辑器草稿回显**：在「关闭」后重新切回「开启」进入编辑态，界面可能回显之前保存过的菜单项草稿；重新配置时应先清理旧项或逐项确认，保存后刷新 `/bot` 并重新进入编辑态逐项核对「名称（textarea）」、响应动作「推送事件」及「事件 ID」，再创建版本发布（本次上线版本 `1.0.3`）。
  - **审核与生效时长不能把 T 推广到现网**：T 在仅所有者（及 5 人以内可用范围）条件下页面提示「本次发布免审核」，提交发布到显示「已发布」耗时约 7.6～8.2 秒；网页版端菜单生效页面标注「5 分钟内」，实测回退消失约 52 秒、上线出现约 119 秒。现网必须以创建版本和版本详情页实际显示的审核状态为准，需审核时等审核通过至「已发布」后再验证。

- 派发阶段（`dispatch === "pending"`）调用 `agent.snapshot` / `agent.tail` 抛出非连接类错误时，连续失败次数（`DISPATCH_MAX_ATTEMPTS = 8`）与 `sending` 阶段退避计数均保存在内存中，插件重启后从 0 重新计数（`docs` / `server/paseo/dispatch-errors.ts`）；而重启前已走 `failDispatch`（`dispatch === "failed"`）并完成失败回复发送（`reply.state === "sent"`）的任务不会再被 `resumable` 选中，也不会重发失败提示。

- 流式状态卡（`streaming: true`，当前仅测试路径使用，现网 `index.server.ts` 为 `streaming: false`）重启后进入 `keepsPreview` 终态（停止 / 中断 / 未送达失败）时，因不把已展示预览正文落盘，状态车道须区分「内存里有记录」与「内存里确认有已展示正文」：只有本会话创建或内存已确认正文的卡才关流式并整卡 `updateCardEntity` 撤掉停止按钮、保留正文与刷新时间行；重启后无记录或只有空记录（`hasBody === false`）时保留正文优先，只通过 `streamCardContent` 更新 `st` 元素的终态文字与时间（`HH:MM`），旧卡上的停止按钮可以保留（点按时因不在本进程 `liveStopCards` 内返回「这次回答已经结束」，零副作用）。验证见 `P025-S-R3` 与 `tests/cards/g2bc-collapse.test.ts` 的 `R5`/`R3b`/`V5`。
- P025-C 确认卡的路径越界校验与 `isLocal`：`@getpaseo/protocol` 的 `AgentSnapshotPayload` / `AgentListItemPayload` 目前不包含 agent 主机或远端标识（`host` / `serverId`），且插件通过 `connectLocalDaemon` 仅连接本机 daemon，因此无法从 SDK 快照字段区分远端 agent。`server/cards/approval-lane.ts`（`verifyApprovalPath`）保留 fail-closed 做法：对工作目录和目标路径均调用本机 `fs.realpath`（目标尚未创建时解析最近已存在上级目录再拼接剩余段），只要任一 `realpath` 失败或显式传入 `isLocal === false`，一律按越界高风险处理且不生成自动放行键；不为此修改持久化存储。
- 飞书表单容器里的组件不单独发回调，要即时联动的下拉放在表单外（见 `server/bots/setup-cards.ts` 与 `server/commands/settings.ts`；表单外回调不会带回未提交的输入框草稿，需在字段说明里提示先选下拉再填表单）。
