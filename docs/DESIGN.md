# 历史适配机制

面向插件维护者。服务接口与合并规则见 README。

## 为什么集中

DSH 的 Conversation 组装器规定同一事件、同一 target 上只能有一个独占认领。多个插件各自隐藏会相撞，而「哪些事件算被压缩、哪些算被重写、轮次是否只剩空壳、旧压缩卡片为何仍在」属于原生层知识。集中到本服务后，生产方只提交语义声明，适配只改一处。

## surface 折叠

读取每个会话已加载的事件窗口，按 `surfaceOp` 折叠：`append` 加入 surface，`replace` 用 `startSeq`/`endSeq` 替换闭区间。替换区间被窗口头部截断时，仍隐藏窗口内落在区间的 surface 节点，并把替换节点插到窗口头部，分页加载与完整加载结果一致。被替换遮掉的历史系统提示词节点与请求头不认领，保留原生提示词检查链。

## 实际历史模式

- 开启时若窗口只有压缩后的尾部，按 `headCut` 标记向本地日志翻页，直到最后一个替换区间完整（最多 8 页）；无可隐藏内容且未见压缩时最多翻 3 页。只读本地历史，不调用模型。
- 被替换的消息、配对的 `tool/call`、斜杠命令回执一并隐藏；某轮不再有可见消息行时，连同工具卡片、轮次头部与停止提示一起隐藏。
- 当前 surface 上的压缩 checkpoint 生成原生 `compaction` 卡片，锚点取它在 surface 中的槽位，而非日志位置；被后续压缩覆盖的旧 checkpoint 连同手动 `/compact` 回执一起隐藏。已结束的压缩不再渲染自己的生命周期记录，只留卡片；仍在进行的压缩保留进度行。
- `append` 来源的重放副本把原件交给认领：实际历史显示副本，默认转录按 mirror 隐藏副本。旧日志里替换型 user 副本没有原生消息行，仍以原件作替身。
- 恢复的 checkpoint 副本按原生压缩卡片显示，摘要优先取原 checkpoint 的 `compaction/summary`，取不到时从 `<compacted-summary>` 提取。
- 隐藏计数只统计实际历史认领的已加载被替换消息。

## rewind 效果

- `hideRanges` 内事件全部隐藏；`surface` span 一并隐藏压缩生命周期记录，普通 span 保留。
- 宿主 questions UI 独占的回复永不隐藏。
- 同一重放的多轮副本落在同一 step 时，原生 assistant 节点会按 `turn:step` 折叠；服务沿 `rewind-replay-<seq>-` id 链找到最终原件，显示原件、隐藏副本。同一 turn 带 checkpoint 副本时，首个恢复轮次留在原位，后续轮次显示原件。会话统计不计内部重放轮次。
- `markers` 覆盖同一 checkpoint 的实际历史槽位卡片；checkpoint 已被隐藏时卡片一并丢弃。

## 合并规则

1. 规范隐藏（rewind span 或实际历史的遮蔽）优先于 marker。
2. marker 优先于 mirror 隐藏。
3. mirror 隐藏只被实际历史的 `show` 取消。
4. 指向已隐藏 checkpoint 的 marker 一并丢弃。
5. 生产方显式 marker 覆盖同一 checkpoint 的实际历史槽位卡片。
6. 实际历史认领了某个 `turn/start`，或 rewind 的 `surface` span 覆盖它时，该轮从导轨移除。

## 冲突与导轨

- 认领前向实时 Conversation registry 查询其他 Definition 的独占认领，已被别人认领的事件留给原生渲染。本服务的 Definition 以 `gooftoken-ui-` 开头，探测时跳过。
- Chat 导轨只修正 Host 的 `turnOutline` 投影，不替换组件。

## 生命周期

- 订阅会话列表与每个 binding 的事件窗口。窗口变化、`setActualHistory`、`setEffects` 均触发该会话重算，合并为一次 Definition 重装与导轨通知。
- 每个 target 只注册一个 Definition，且只在有认领或卡片时安装；卸载时恢复 Session binding 与投影 face。

## toast

- 注册到 `shell.overlay`（id `gooftoken-ui.toast`），生产方不注册 slot、不建计时器、不写 DOM。
- 固定输入框上方 96px 居中，沿用原生 toast 变量；error 用 `role="alert"`，其余 `role="status"`。
- 同一时刻只有一个提示，后来的 `show` 覆盖前一个；到 `holdMs` 淡出，1 秒后卸载；悬停或聚焦冻结倒计时。
- `actions` 渲染为正文下方描边按钮，点击先执行 `onClick` 再关闭；无效条目被忽略。
