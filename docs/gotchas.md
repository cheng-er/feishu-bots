# 开发与验收记录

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
