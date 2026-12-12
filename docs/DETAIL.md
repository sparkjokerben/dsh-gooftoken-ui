# Gooftoken UI

Gooftoken 插件共用的 Web UI 库，提供两个表面：

- **history**：会话 UI 历史的唯一适配层。`dsh-rewind` 与 `dsh-actual-history` 只声明「这段历史意味着什么」，本库决定「原生视图怎么改」：折叠 surface、选择要隐藏的事件、生成原生压缩卡片、过滤轮次导轨。生产方不再接触原生事件类型，也不注册 Conversation Definition。纯客户端服务，不复制任何渲染器；压缩卡片仍是原生 `compaction` 节点。
- **toast**：输入框上方的底部浮层提示。生产方只提交已本地化的文案与可选按钮，渲染、计时、配色和声明位置都由本库负责。

## 为什么需要它

DSH 的 Conversation 组装器规定同一事件、同一 target 上只能有一个独占认领。两个插件各自隐藏就会相撞；而「哪些事件算被压缩、哪些算被重写、轮次是否只剩空壳、旧压缩卡片为什么还在」全部是原生层知识。把这些知识留在每个生产方，既重复又容易随 DSH 升级漂移。集中到本服务后，生产方只提交语义声明，适配只改一处。

## 服务 API

生产者 `inject: ['gooftokenUi']` 后：

```js
// actual-history：该会话是否显示模型实际可见的历史
ctx.gooftokenUi.history.setActualHistory(sessionId, enabled, { reveal })

// rewind：整体替换该生产方在这个会话上的语义效果；undefined 清除
ctx.gooftokenUi.history.setEffects('rewind', sessionId, {
  hideRanges: [{ start, end, surface }],   // 闭区间；surface 才隐藏压缩生命周期记录
  mirrors: [{ copySeq, originalSeq }],     // 仅模型可见的重放副本
  markers: [{ id, checkpointSeq, anchorSeq }],
})

// actual-history 的提示文案
ctx.gooftokenUi.history.hiddenCount(sessionId) // { getSnapshot, subscribe }
```

- 两个 setter 幂等，变化合并成一次重建；同一 owner 的 `setEffects` 是整体替换。
- `markers` 只负责语义：checkpoint 与它该出现的锚点。摘要文本、条数、token 数和卡片节点由本服务从会话日志读取并用原生形状生成。
- 无效的 range/mirror/marker 条目被忽略；参数类型错误会抛 `TypeError`。
- `reveal` 只由用户点击开启时传入：若已加载窗口只有压缩后的尾部，服务会向本地会话日志翻页，直到当前 surface 的替换区间完整加载，再收起被压缩的历史；刷新后恢复模式不翻页。
- `hiddenCount` 是实际历史当前隐藏的已加载消息数，供切换按钮显示。

## 底部提示（toast）

```js
ctx.gooftokenUi.toast.show({
  tone: 'success',            // neutral | success | error
  title: '已回退到第 3 轮之前',   // 已本地化
  body: '历史仍在日志中。',
  actions: [{ label: '撤销', onClick }],  // 可选
  holdMs: 4500,               // 可选；默认 4500，error 默认 7000
})
ctx.gooftokenUi.toast.dismiss()
```

- 由本库注册到 `shell.overlay`（id `gooftoken-ui.toast`）；生产方不注册 slot、不建计时器、不写 DOM。
- 位置固定在输入框上方 96px 居中，视觉沿用原生 toast：`--dsw-alias-toast-bg`、`--dsw-alias-toast-label`、`--dsw-alias-toast-action`、`--dsw-radius-lg`、`--dsw-shadow-lv3`；error 用 `role="alert"`，其余 `role="status"`。
- 同一时刻只有一个提示，后来的 `show` 覆盖前一个；到 `holdMs` 开始淡出，再过 1 秒卸载；`dismiss()` 立即清除。
- 鼠标悬停或键盘焦点落在卡片上时，倒计时与淡出动画同时冻结；移开/失焦后按剩余时间继续，因此指针停在上面时提示不会消失。
- 只跨越最终文案，因此本库不依赖 locale；各生产方继续用自己的词典。
- `actions` 渲染为正文下方的描边按钮：点击先执行 `onClick`，再立即关闭提示。卡片本身接收指针事件，固定层其余区域仍然穿透。
- 无效的 `actions` 条目（缺 label 或 onClick）被忽略。

## 适配规则

### surface 折叠

客户端读取每个会话已加载的事件窗口，按 `surfaceOp` 折叠：

- `append` 加入 surface；`replace` 用 `startSeq` / `endSeq` 替换闭区间。
- 替换区间被窗口头部截断时，仍隐藏窗口内落在区间的所有 surface 节点，并把替换节点插到窗口头部。分页加载与完整加载得到同一套结果，切换不必等整段历史加载完。
- 被替换遮掉的历史系统提示词节点与请求头不认领，保留原生提示词检查链。

### 实际历史模式

- 开启时若当前窗口只有压缩后的尾部，服务按 `headCut` 标记继续向本地日志翻页，直到最后一个替换区间完整（最多 8 页）；没有可隐藏内容且未见压缩时最多翻 3 页。翻页只读本地历史，不调用模型。

- 被替换掉的消息、配对的 `tool/call`、斜杠命令回执（`/compact` 由压缩卡片替代）一并隐藏。
- 某一轮不再有可见消息行时，连同工具卡片、轮次头部和停止提示一起隐藏；只剩提示词或替换记录的空壳不会留下。
- 当前 surface 上的压缩 checkpoint 由本服务生成原生 `compaction` 卡片，锚点取它在 surface 中的槽位（前一个存活节点之后），而不是 checkpoint 的日志位置。
- 被后续压缩覆盖的旧 checkpoint 连同手动 `compact` 回执一起隐藏，只保留当前 surface 的卡片；旧卡片不会残留在原日志位置。
- 模型 surface 上的内容行提交 `show`；`append` 来源的重放副本同时把它的原件交给认领，实际历史显示副本、默认转录按 mirror 隐藏副本。旧日志里替换型（`replace`）的 user 副本没有原生消息行可渲染，仍保留原件作替身。
- 恢复的压缩 checkpoint 副本按原生压缩卡片显示：锚点为副本自身序号，摘要优先取原 checkpoint 的 `compaction/summary`，取不到时从副本内容里的 `<compacted-summary>` 提取；默认转录里该副本随其他副本一起隐藏。
- 隐藏计数只统计实际历史认领的已加载被替换消息。

### rewind 效果

- `hideRanges` 内的所有事件隐藏；普通 span 保留压缩生命周期记录，`surface` span 一并隐藏它们。
- 宿主 questions UI 独占的回复永不隐藏。
- `mirrors` 中 `append` 来源的副本在原位显示、原件被认领隐藏；仅替换型 user 副本（旧日志的 rewind-replay 头）由原件作替身。旧日志把同一重放的多轮副本写在同一个 step 时，原生 assistant 节点会按 turn:step 折叠；服务沿 `rewind-replay-<seq>-` id 链找到最终原件，显示原件、隐藏副本（嵌套重放也适用）。同一 turn 还带 checkpoint 副本时，首个恢复轮次留在原位，后续轮次显示其原件，避免原生 assistant 节点把回复挤掉。恢复的 checkpoint 副本显示为压缩卡片。会话统计不计内部重放轮次。
- `markers` 覆盖同一 checkpoint 的实际历史槽位卡片；若该 checkpoint 已被隐藏，则卡片一并丢弃。

### 冲突与导轨

- 认领前向实时 Conversation registry 查询其他 Definition 的独占认领；已被别人认领的事件留给原生渲染。本服务自己的 Definition 以 `gooftoken-ui-` 开头，探测时跳过。
- Chat 导轨只修正 Host 的 `turnOutline` 投影，不替换组件：实际历史认领了某个 `turn/start`，或 rewind 的 `surface` span 覆盖它时，该轮从导轨移除。已加载轮次的原生项本身已与转录一致。
- 服务为每个 target 只注册一个 Definition，且只在有认领或卡片时安装；卸载时恢复 Session binding 与投影 face。

## 生命周期

服务订阅会话列表与每个 binding 的事件窗口；窗口变化、`setActualHistory`、`setEffects` 都触发该会话重算，并合并为一次 Definition 重装和导轨通知。生产方不调用 `invalidate()`，也不维护事件到会话的映射。

## English

The shared Web UI library for Gooftoken plugins. `history` is the single native-history adapter: producers declare semantic effects only (actual-history mode, hidden spans, replay copies, compaction markers); the library folds `surfaceOp`, claims the events the native transcript must not render, builds the native compaction card, keeps mirror/original stand-ins, probes foreign exclusive claims and filters the Chat `turnOutline` projection. `toast` is the shared bottom popup message: producers pass final localized text, tone and optional actions, and the library owns the `shell.overlay` registration, markup, tokens, timing and dismissal (one at a time, default 4500ms, errors 7000ms, fade then unmount).
