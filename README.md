# dsh-auto-vision-bridge

标准 DSH Web 插件：当前模型明确声明为纯文本时，自动把用户图片逐张识别为文本；原始 `image` block 保持不变，转写独立成一条会话事件，**只有模型看得到，界面上完全不出现**。

## 功能

- 根级 `agent/pre-step` 自动桥接，不要求主 Agent 再调用工具。
- 当前路由按 `modelSelection.pending → lastUsed → requestHeader → agent.options` 读取，避免模型切换首步使用旧路由。
- 原生视觉路由的新消息原样直发，视觉 API 与历史修复均为零调用；纯文本路由下每张图只识别一次，不额外发请求。
- **纯模型池驱动**：识图不单独配置端点与密钥，直接从 DSH 本身的模型目录中选择；支持自由增减条目。
- **多图并发派发**：多张图片按原顺序落位；池内条目按游标轮转派发，每个模型可单独设置并发上限。
- **失败自动重试**：单次识别失败后按配置重试，达到最大次数后才落失败说明；重试时重新从池中派发。
- **池内优先级分层**：每个池条目可单独设优先级（整数，越小越优先）；同一优先级内按游标轮转，优先层无可用条目时才下沉。
- **模型级熔断**：同一模型连续失败达到阈值后单独熔断，冷却期内不再派发给它；可区分「可恢复」（限流/配额/网络/5xx）与「不可恢复」（模型不存在/鉴权失败/模态不支持）两类错误，后者立即熔断。
- **转写全文进会话事件，只对模型可见**：转写独立成一条 `user/message` 事件（`source.kind = "auto-vision-bridge"`），模型侧照常读到它；原消息的 `content` 保持干净，只有原图与用户自己的文字。宿主对这类消息不渲染任何可见行（见下文「界面上看不到转写」），所以转写正文不可能出现在用户气泡里。
- 文本路由下**后台**修复历史 `user/message`（不占用本轮响应，随插件卸载中止），使用 `surfaceOp: replace` 和 `sourceEventSeqs`；写回失败或仍有图片失败就保留待重试，已有标记不会重复识别。
- 只包装 `llm.resolveModelInfo` 给「声明为纯文本」的模型补图片上传准入，补哪些路由由 `admission` 决定：默认 **`all`**（所有文本路由都补，保「文本模型能发图」；`read_image`、ACP、CUA 也会看到伪造的 image 能力）；**`pool`** 只补「配置模型池的路由 ∪ pre-step 观察到的接管路由」（副作用小，但池外路由新会话首次发图会被拒）。两种模式都现读配置，热更新立刻生效；不碰 registration、adapter 或 `prepareCall`；支持 HMR 幂等和 dispose 恢复。详见「安全边界 → 上传准入」。
- 仅注册一个 `inspect_image` 工具：`path` 支持本地绝对路径、会话 cwd 相对路径和 http(s) URL；`attachmentId` 支持针对用户附件重看原图。
- `inspect_image` 支持多图，但**单数参数只接受字符串**：`path` / `attachmentId` 各传一张；要多图就用复数参数 `paths` / `attachmentIds`（数组）。`paths`、`attachmentIds`、`items` 三组可任意组合，派发顺序固定为 `paths` → `attachmentIds` → `items`。**检查多张图时请一次调用传数组**（插件会并发识别），不要每张图调一次；工具描述里已写明这一点。返回数组，每项与输入一一对应：
  - `index`：0 起的全局序号；`source`：`path` 或 `attachmentId`；`id`：原始输入值；
  - `ok` 为 true 时 `text` 是识别文本，为 false 时 `error` 是失败说明；
  - **单张失败不影响其余**：文件缺失、超限、附件未登记、识别失败都只让该条失败，其余照常返回；只有 `path`/`paths`、`attachmentId`/`attachmentIds`、`items` 全为空才算调用方式错误，直接报错。
  - 传数组给 `path` 会**直接被宿主拒绝**：`defineTool` 的 parameters 里 `path: { type: "string" }`，实测报错 `"path" must be a string`。这是宿主严格校验，不是插件能兜的 —— 多图请写 `paths`。
  - **一次最多 16 张**（`paths` + `attachmentIds` + `items` 合计）：超出时整次调用直接报错 `一次最多识别 16 张图片，本次传入 N 张；请拆成多次调用`，不静默截断 —— 截断会返回「看起来全部成功」的结果，模型会以为看到了全部图片。取图与落附件这一段另有 4 路并发上限（`INSPECT_IMAGE_IO_CONCURRENCY`）：这一段不走模型池，不限流的话 100 张 10MB 图会同时占约 1GB 内存、并同时打开 100 条远程连接。模型调用本身仍由 `maxConcurrent` / `pool[].maxConcurrent` 限流，两处不叠加。
- **转写块携带图片保存后的真实绝对路径**：每张图经 `attachments.saveImages` 保存后，用宿主 `attachments.imageHostPath(ref)` 取真实绝对路径，作为独立一行 `保存路径：<绝对路径>` 写在转写块头之后（声明行之前）。多图各自对应自己的路径；识别失败但保存成功的图同样带路径；拿不到真实路径（宿主不提供 `imageHostPath`、保存失败、返回值不是绝对路径）时省略该行，绝不按附件名或固定目录规则拼一个「像路径」的字符串。详见「转写的承载形态」。
- 自动转写可能不完整或有误。转写在有附件 ID 时会提示模型：核对细节、回答追问或转写不明确时，携带针对性 `question` 调用 `inspect_image` 复核，不仅凭转写猜测；也可直接传转写块里的 `保存路径` 作为 `path` 重看原图。
- **识图历史**（侧栏「识图历史」）：每张图片一条记录，记实际派发的 provider/model、耗时、缓存命中与成败；顶部五块合计（次数/成功率/失败/平均耗时/缓存命中）+ 模型分布，明细表 20 行。落盘走插件自管的文件目录（`~/.dsh/auto-vision-bridge/history/`），原子写、不产生任何宿主事件；`storages` 下的旧目录只读兼容。保留天数由 `historyRetentionDays` 控制（0 = 永久保留；启动时全量清理一次，运行期每写 100 条或距上次清理满 1 小时增量清理一次，详见下文「识图历史」）。会话列优先显示会话标题，会话已结束（不在 live store）时退回短 sessionId。
- **附件 ID 只认完整 64 位**（v0.4.0 起）：`attachmentId` 必须是 `sha256:` + 64 位十六进制，逐字复制自附件标记。抄短、缩写、凭记忆重写一律拒绝，报错里会写清你给了几位、并把当前会话所有图片的完整 ID 列出来，照抄重试即可。容忍大小写差异、缺失 `sha256:` 前缀与首尾空白——但绝不做前缀猜测。

  > 为什么去掉前缀补全：它无法区分「抄的是这张图的正确前缀」和「抄错了、而这个错误前缀恰好唯一命中另一张图」。后者会静默返回无关图片的识别结果，模型和用户都发现不了。实测全局附件库 400 个对象、203 个桶、最大桶 5 个文件，4 位前缀在桶内误中概率约 2%。抄错是可恢复的（重抄一次），拿错内容不可恢复。
- 自动桥接与工具共用 `VisionClient`：图片 SHA-256、attachmentId、prompt/question 与池指纹共同构成缓存 key；200 项 LRU，in-flight 去重，失败不缓存。
- **转写只对模型可见**：转写独立成一条会话事件，事件即输入 —— 模型这一轮就能读到文字，不必再调 `inspect_image`。原消息的 `content` 保持原样，所以 Web GUI 的用户气泡、会话标题里看不到转写正文或任何标记。

  > v0.3.0 曾把转写挂在消息的 `transcription` 字段、由 `llm/stream` 钩子注入，但 cordis 的 waterfall 里 `next` 是 `const next = () => {...}`，参数被静默丢弃 —— 注入从未送达模型。0.4.1 恢复成并进 content，0.5.0 改成独立事件。

## 从 0.4.2 升级到 0.5.0

一次**破坏性升级**：转写的承载形态变了，两个配置项随之废弃。

### 转写不再进用户消息的 content

0.4.x 把转写塞进原消息的 `content`，靠浏览器端脚本事后删掉标记段。**这条路走不通** —— 标记删除有条件成立，而条件不成立时整段转写会以用户消息的形式显示在聊天界面。

根因：DSH 前端把一条消息的所有 text block 拼成一个字符串渲染（`dsh-client-ui-chat/lib/client.js:6010`）。旧清理脚本假设 START/END 标记落在**同一父元素下的兄弟 text node** 里；DSH 0.2.2 起会把一段文本切成多个节点、节点之间可能夹 chip 元素（skill / 文件引用 / 密钥遮罩），于是 START 与 END 落进**不同父元素**，删除必然失效。Chrome 实测：跨父元素时清理模式为 `none`、0 节点清除、转写正文完整泄漏。生产 418 个会话、44 个转写块里 1 例命中（**2.3%**），与「偶现」吻合。

现在转写独立成一条 `user/message` 事件：

```json
{
  "role": "user",
  "id": "<uuid>",
  "content": [{ "type": "text", "text": "[附件：a.png，attachmentId=sha256:…]\n保存路径：/abs/path/attachments/v1/objects/ab/…\n<转写全文>" }],
  "source": { "kind": "auto-vision-bridge", "form": "notice", "summary": "iPhone 截图：某 App 的用量统计页" }
}
```

- `source.kind` 不是 `"user"`，宿主对这类消息走 context 分支（`dsh-client-ui-chat/lib/client.js:11964`），**永远不是用户气泡**。
- 形态照抄 DSH 官方的 model-selection notice（`dsh-agent/lib/index.js:208`）；`form: "notice"` 要求 `summary` 非空。
- 模型侧照常读到它：事件即输入，`session.deriveMessages()` 走 surface fold。
- 原消息的 `content` 保持干净 —— 只有原图和用户自己的文字。

### 界面上看不到转写

**转写只对模型可见，聊天界面上不会出现任何转写内容。**

这不是插件的选择，是宿主的既定行为：宿主把「普通 context 消息」整类排除在可见聊天行之外（`dsh-client-ui-chat/lib/client.js:10296`）——

```js
// Exclude system prompts, ordinary Context, and permission commands from visible Chat rows.
// Context containing tool changes retains its notice row.
function isVisibleChatNode(node) {
  return node.visibility === "visible" && node.kind !== "system-prompt"
    && (node.kind !== "context" || node.data.content.some((b) => b.type === "tool-addition" || b.type === "tool-removal"))
    && !(node.kind === "command" && node.data.name === "permission");
}
```

所以官方那些 notice（`model-selection` / `runtime-context` / `skill-catalog` / `time-context`）在界面上**同样不显示** —— 只有含工具变更的 context 消息才留一行。实测（Chrome + 隔离 profile）：转写事件确实进了前端快照（seq 11，`source.kind = "auto-vision-bridge"`），但聊天行里没有它。

要让它在界面上可见，插件得自绘一行（`exclusive: true` 的 conversation Definition + 自己的 `conversation.chat.node` 渲染器，官方 `dsh-client-ui-user-questions` 就是这么做的）。0.5.0 不做这件事。

**这一节存在的意义**：把「转写为什么不见了」说清楚。0.4.x 时转写并进原消息的 content，界面上能看到正文，但那正是转写正文泄漏进用户气泡的根源。现在正文彻底不在界面上，泄漏也就不可能发生。

想看转写原文，用 `inspect_image` 工具重新识别（模型自己会调），或在会话日志里查那条 `user/message` 事件。

### 废弃的两个配置项

| 项 | 状态 | 说明 |
|---|---|---|
| `dumpThreshold` | **0.5.0 已移除** | 只服务于「超长转写落盘并截断」。转写不再截断、不再落盘，该项失去意义。 |
| `summaryLength` | **0.5.0 已移除** | 只服务于「截断后留在上下文里的摘要长度」。同上。 |

**旧配置里残留的值会被 Schemastery 静默忽略、不报错**，升级不需要先改配置文件。schema 里已无这两个字段。

### 不再截断、不再落盘

转写全文直接进事件。实测 44 个转写块**中位 870 字符、平均 1303、最大 7173** —— token 成本可忽略（单张约 400 token），而截断会让模型只拿到头尾摘要、漏掉中段细节，白白再调一次 `inspect_image`。

`inspect_image` 工具侧同理：结果项不再有 `file` 字段，渲染文本里也不再提全文路径。

### 旧会话仍由浏览器端脚本清理

新消息不再带标记。v0.2.x 至 v0.4.x 落盘的消息里还留着成对的标记段，仍由浏览器端脚本清理 —— 算法已重写为**文档序两遍法**：

- 旧算法：只认同一父元素下的兄弟节点，跨父元素时静默放弃。
- 新算法：第一遍按文档序找 END 所在节点，**找不到就什么都不删**（宁可留着，也不猜着删用户文字）；第二遍从 START 清到 END，START 之前与 END 之后的用户文字原样保留。

### 顺带清掉的死代码

- `lib/transcript-store.js`（落盘与截断）、`lib/transcription.js`（基于失效的 `llm/stream` 注入的转写字段）已删除。
- `lib/bridge.js` 里的 `attachModelSideInjection` 已删除：它靠 `llm/stream` waterfall 的 `next({...options, messages})` 注入，而 cordis 的 waterfall 里 `next` 是**无参闭包**，实参被静默丢弃（`cordis/lib/index.js:903`），这段注入**从未生效**。
- `repairLoggedImages` 现在先对 `sessionEvents()` 的结果**复制一份**再遍历。写回会 append 新事件，若宿主返回活数组，遍历会追着自己 append 的事件跑成死循环。

### 升级后应观察到

发图后聊天界面上**不会多出任何东西**（没有转写正文，也没有任何转写卡片）；模型第一轮仍能直接说出图里的内容。

## 从 0.4.1 升级到 0.4.2

两件事：默认值终于真的生效了，以及一套针对截图场景调过的默认参数与转写提示词。

### 修掉的缺陷：默认值形同装饰

`Config` 带 `.volatile()`（设置页热更新必需），而 schemastery 的 volatile schema **调用时不填默认值**：

```js
z.object({ a: z.number().default(7) })({})            // => { a: 7 }
z.object({ a: z.number().default(7) }).volatile()({}) // => {}    ← 默认值全丢
```

于是没在配置文件里显式写过的字段，运行时一律 `undefined`。`vision-client` 里 `timeoutMs` 没有兜底、缺失即抛「视觉请求 timeoutMs 必须是正数」——**任何没手写 `timeoutMs` 的安装，识图功能直接不可用**，schema 里那些 `.default()` 全是装饰。

现在保留一份非 volatile 的 schema 专供运行时补默认，默认值仍只定义一处，显式配置照旧优先。

### 默认参数

| 项 | 旧 | 新 |
|---|---|---|
| `timeoutMs` | 60000 | **180000** |
| `retries` | 0 | **1** |
| `retryDelayMs` | 1000 | **500** |
| `maxConcurrent` | 4 | **6** |
| `dumpThreshold` | 500 | **4000**（0.5.0 已移除） |
| `summaryLength` | 400 | **2000**（0.5.0 已移除） |

两条改动值得单独说：

- **`timeoutMs` 60s → 180s**：视觉请求实测成功耗时 15.5–117.2 秒（1320×2868 的截图尤其慢），60 秒会稳定卡掉大图。
- **`dumpThreshold` 500 → 4000**：一张手机截图的转写实测 2000–3000 字符。阈值 500 意味着几乎每张截图都被截成 400 字摘要，模型只剩头尾、中段细节全丢，只能再调一次 `inspect_image` 重看原图——白白多花一次完整视觉请求。

**升级前请检查**：如果你在自己的配置里显式写过 `timeoutMs: 60000` 或 `dumpThreshold: 500`，它们会覆盖新默认值，需要手动删掉或改成新档位。（`dumpThreshold` / `summaryLength` 已在 0.5.0 移除，写了也会被静默忽略。）

### 默认提示词

换成结构化转写指令，同一张设置页截图对比：

| | 旧 | 新 |
|---|---|---|
| 语言 | 英文为主 | 中文（跟随图内语言） |
| 开头 | 三段元叙述 + `Let me transcribe…` | 一句话定性，无任务复述 |
| 表格 | 压成项目符号列表 | 真表格结构 |
| 不确定项 | 混在正文里 | 独立分区标注 |
| 尾部 | `Format: The user wants…` | `摘要：` + 一句概括 |

实测一次转写 19.4 秒，未触发落盘（全文进上下文），模型也没有回退去调 `inspect_image`。

（0.5.0 起不再有落盘与截断，全文直接进会话事件。）

## 从 0.4.0 升级到 0.4.1

修一个自 v0.3.0 起就存在的缺陷：自动转写识别照常执行、结果却从未送达模型。

**根因**：v0.3.0 为了不让转写污染用户气泡，把转写从 `content` 移到消息的 `transcription` 字段，改由 `llm/stream` 钩子注入模型侧。但 cordis 的 waterfall 里 `next` 是 `const next = () => {...}`，**参数被静默丢弃**，注入从未生效。表现：模型收到的是 DSH 宿主的占位符（只有 8 位短 ID），只能退回去调 `inspect_image` 看图。

**改法**：`bridgeMessages` 增加 `embedInContent` 选项 —— 模型侧（默认）把转写块并回 `content`，紧跟对应图片之后；写回会话存储时仍只挂 `transcription` 字段，气泡保持干净。

（0.5.0 起 `embedInContent` 与 `transcription` 字段一并作废，转写改成独立事件。）

**升级后应观察到**：发图后模型第一轮就能说出图里的内容，不再先调一次 `inspect_image`。

## 从 0.3.x 升级到 0.4.0

**不兼容变更**：附件 ID 前缀补全已移除，`inspect_image` 只接受完整 64 位 ID。

- 你（模型）传短 ID → 直接报错，报错里列出当前会话所有图片的完整 ID → 照抄重试。
- 全局对象库回落同样只按完整 ID 精确命中。
- `inspect_image` 的工具描述也重写了：明确说明用户发来的图是以「附件标记 + 转写全文」的形式出现的（旧描述说「你只收到一个携带 id 的占位符」，与 v0.3.0 起的桥接行为不符）。

为什么这么做见上文「附件 ID 只认完整 64 位」。

## 从 0.1.0 升级到 0.2.0

0.2.0 是一次**破坏性升级**，升级前请确认已知悉以下三点。

### 1. 配置项变化

| 变化 | 项 | 说明 |
|---|---|---|
| **移除** | `maxTokens` | 该项实际不生效（上游只认 `max_tokens`，插件链路发的是 `max_completion_tokens`，会被忽略），已删除。**旧配置里残留的值会被静默忽略，不会报错。** 输出长度改由 `dumpThreshold` / `summaryLength` 控制（这两项 0.5.0 也已移除）。 |
| **新增** | `dumpThreshold` | 转写超过这个字符数才落盘并截断；`0` 表示完全不截断。默认值见当前版本（早期版本是 500）。**0.5.0 已移除。** |
| **新增** | `summaryLength` | 默认 400。截断后留在上下文里的摘要长度（字符），头尾各半。**0.5.0 已移除。** |
| **新增** | `failureThreshold` | 默认 3。同一模型连续失败多少次后熔断；`0` 表示不熔断。 |
| **新增** | `cooldownMs` | 默认 60000。熔断后的冷却时长（毫秒）。 |
| **新增** | `retries` / `retryDelayMs` | 默认 0 / 1000。识图失败重试次数与退避基数。 |
| **新增** | `maxConcurrent` | 默认 4（0.4.2 起为 6）。全局并发总闸：同一时刻整个插件在途的识图请求数上限，不是单条消息的配额。单个池条目另有 `pool[].maxConcurrent`。 |
| **新增** | `pool[].priority` | 默认 1。池内优先级分层，整数，越小越优先。 |
| **新增** | `pool[].maxConcurrent` | 每个池条目单独的并发上限。 |

配置项都有默认值，**不手动改配置也能直接升级**。

### 2. `inspect_image` 返回值从字符串改为数组

0.1.0 返回一段纯文本；0.2.0 始终返回**数组**，每项与输入一一对应：

```json
[
  { "index": 0, "source": "path", "id": "/tmp/a.png", "ok": true, "text": "识别内容" },
  { "index": 1, "source": "attachmentId", "id": "sha256:…", "ok": false, "error": "失败说明" }
]
```

（0.2.0 的返回项还带 `file` 字段（落盘全文路径）；0.5.0 起不再落盘，该字段已删除。）

**依赖旧返回值的调用方需要改**：把 `result` 改成 `result[0].text`（或遍历数组）。

### 3. 模型池结构变化

0.1.0 的池条目自带端点与密钥；0.2.0 **只保留 `{ provider, model, maxConcurrent, priority }`**，模型从 DSH 的模型目录里选，端点与密钥不再由插件配置。旧的带 `baseURL` / `apiKey` 的条目会被忽略，需要在设置页里重新挑模型。

## 安装

```bash
dsh plugin --profile web add git+https://github.com/huangzhixin0420/dsh-auto-vision-bridge.git
```

安装后进入「设置 → 自动视觉桥接」，从模型目录里把可用的视觉模型加入池中即可生效。

### 兼容范围

| 项 | 要求 |
|---|---|
| DSH 运行时 | `>=0.2.2-rc.1 <0.5.0`（0.2.2、0.3.x 与 0.4.x 都收） |
| `@deepseek-ai/dsh-tools` | `>=0.2.2-rc.1 <0.5.0`（与上一行同区间） |
| `@deepseek-ai/cordis` | `>=4.1.0 <5.0.0`（0.2.2 装 4.1.x，0.3.0 装 4.2.0） |
| Node | `>=20.18` |

0.3.0 适配：模型目录 RPC 从 `session/modelCatalog` 挪到 `models/catalog`（`ctx.remote.models.catalog()`），客户端两代兼容（`resolveModelCatalog`）。工具注册在 0.3.0 收成单参 `register(tool)`，本插件原本就只传一个参数（`lib/runtime.js:383`），无需改动。

0.4.0 适配：所依赖的宿主 API 在 0.4.0-rc.1 均未变签名，仅放宽兼容区间。`sessionProjections.stateOf` 在 0.4.0 被标 deprecated（调用会打一次告警，返回值不变），暂保持改动最小。

两处区间写在 `package.json` 的 `dsh.compatibility.dsh` 与 `peerDependencies` 里，**刻意不写 `engines.dsh`**：宿主一旦发现 `engines.dsh`，就只认它、完全忽略 `peerDependencies`（`dsh-app-boot/lib/index.js` 的 `unmetRequirements`），而「engines.dsh 与 peer 是否等价」没有在本机宿主上实测过，赌错的后果是插件直接被判不兼容、装不上。用 `peerDependencies` 是实打实验证过的路径。

`dsh.compatibility.dsh` 本身不参与任何校验，只作为给人看的声明 —— 所以写成**区间**而不是 rc 枚举：枚举每发一个 rc 都要手改一次，漏改一次就再也对不上。

## 配置

Web 界面可进入「设置 → 自动视觉桥接」配置**除 `providerBridge` 与 `admission` 外**的全部项。该入口复用宿主 `configForms.get("auto-vision-bridge")` 的同一配置存储，不创建副本。

**`admission` 只能在 yaml 里改**（设置页的表单模型里没有这个字段），但改它是**现读生效**的：插件每次判定准入都现读配置，没有缓存，不需要重启 DSH（yaml 本身怎么重新加载取决于宿主）。

**`providerBridge` 只能在 yaml 里改，改完必须重启 DSH。** 两个原因叠加：

- 设置页的表单模型没有这个字段（`client.js` 的 projection 里只有 `enabled` / `prompt` / `timeoutMs` / `maxImageBytes` / `retries` / `retryDelayMs` / `maxConcurrent` / `failureThreshold` / `cooldownMs` / `historyRetentionDays` / `pool`），界面上没有任何入口能改它；
- 它决定的是**注册时机** —— 包装 provider 在插件加载时一次性注册（`lib/runtime.js` 的 `attachProviderBridge`），配置热更新不会重新注册，也不会注销。所以即使绕过界面把值改对，不重启就不会生效。

配置命名空间为 `auto-vision-bridge`：

```yaml
auto-vision-bridge:
  enabled: true
  prompt: <见下方「默认转写提示词」，不填就用默认>
  timeoutMs: 180000           # 单次视觉请求超时（毫秒）
  maxImageBytes: 10485760
  retries: 1                  # 识图失败后的重试次数；0 表示不重试
  retryDelayMs: 500           # 退避基数：第 n 次重试等待 基数×n 毫秒
  maxConcurrent: 6            # 全局并发总闸：整个插件在途的识图请求数上限
  failureThreshold: 3         # 同一模型连续失败多少次后熔断；0 表示不熔断
  cooldownMs: 60000           # 熔断后的冷却时长（毫秒）
  historyRetentionDays: 7     # 识图历史保留天数；0 表示不清理
  pool: []                    # 识图模型池，默认留空；安装后在设置页中从 DSH 实时模型目录添加
  admission: all              # 图片上传准入：all（默认）| pool；见「安全边界 → 上传准入」
  # ↓ 以下只能在 yaml 里改（设置页没有入口），改完必须重启 DSH
  providerBridge:
    enabled: false            # 默认关闭；开启后必须把模型路由切到 providerId
    providerId: vision-bridge # 新注册的包装 provider id
    innerProvider: c2a        # 图片真正交给哪个已注册的 provider
    displayName: 视觉桥接      # 模型列表里显示的名字
```

> `dumpThreshold` / `summaryLength` 已在 0.5.0 移除，schema 里已无这两个字段。旧配置里残留的值会被 Schemastery 静默忽略、不报错。

> `maxConcurrent` 是**全局总闸**，不是单条消息的配额。它限的是同一时刻整个插件在途的识图请求数（`lib/pool.js` 的 `PoolScheduler` 在挑条目前先看 `totalUsage() >= limit`），跨消息、跨会话一起算。单个池条目另有自己的并发上限 `pool[].maxConcurrent`，两者是**同时生效**的：全局总闸先判，再挑那个条目自己的名额没满的。调大全局值不会绕过条目上限。

> `providerBridge` 默认关闭。开启它必须把模型路由切到 `providerBridge.providerId`，否则没有任何变化；注册失败（`llm.registerAdapter` 不可用、`providerId` 与 `innerProvider` 相同）时自动回退到 pre-step 桥接。

> `admission` 默认 `all`，**建议保持默认**（原因见「安全边界 → 上传准入」）。两个取值的差异不是性能，而是「哪些闸门看到伪造的 image 能力」：`all` 让所有声明为文本的模型都能上传图片（副带把 `read_image` / ACP / CUA 的闸门也放开），`pool` 只放开池内路由（池外路由在新会话里第一张图会被宿主以 `MODEL_DOES_NOT_SUPPORT_IMAGES` 拒收，要先发一句话触发 pre-step 才放行）。

### 默认转写提示词

不填 `prompt` 时用这段：

```
转写这张图片的全部可见内容，优先保证信息完整、可直接引用。

要求：
1. 开头只用一句话说明这是什么（如「iPhone 截图：某 App 的用量统计页」），不要复述任务、不要写思考过程、不要说明你打算怎么做。
2. 按图片原有结构组织：标题层级、列表编号、表格行列、分栏对应关系都要保留；表格用 Markdown 表格还原。
3. 数字、编号、代码、专有名词、金额、时间、百分比一律原样照抄，不换算、不补零、不改写。
4. 看不清或不确定的字符写 [?]，不要猜测填空。
5. 只写图上有的内容：不补充背景知识，不做解读，不给建议。
6. 最后一行以「摘要：」开头，用不超过 50 字概括整张图的主题。
```

第 1 条和第 6 条是有针对性的：视觉模型习惯先复述一遍任务（「The user wants me to…」「Let me transcribe…」），那几段既不是识别结果，又是白花 token —— 插件的 `stripModelPrelude` 会剥掉它们，但少生成更省。第 6 条要求摘要落在**末尾**：转写全文直接进事件，摘要紧跟在正文之后，模型读到最后就能拿到整张图的主题。

若通过配置文件手动配置模型池，格式如下：

```yaml
  pool:
    - provider: <提供方 ID>     # 例如 deepseek-official、openai 等
      model: <视觉模型 ID>      # 具备图片理解能力的模型标识
      maxConcurrent: 2        # 该模型的并发上限（最少为 1）
      priority: 1             # 优先级，数字越小越优先（默认 1）
```

### 识图模型池

- **自由增减**：不再限制条目数量，通过界面上的模型目录可直接把任意候选「添加」进池，或单独「删除」。
- **没有单独端点**：所有模型均走 DSH 自带的 LLM 通道，不需要单独配置 `baseURL`、`apiKey` 等端点凭据。
- **并发控制**：每个条目可单独配置 `maxConcurrent`（最少为 1），调度器按游标轮转挑第一个名额未满的条目（不是按占用数排序，避免每次派发都对池做一次排序）；同时受全局 `maxConcurrent` 总闸约束 —— 全局在途数到顶时直接排队，连条目都不挑。
- **优先级分层**：每个条目可单独配置 `priority`（整数，最小 1，数字越小越优先，默认 1）。识别请求优先派发给优先级数字更小的模型；只有当高优先级层的条目全部满载时才降级到下一层，同层内仍按占用轮转。全部条目优先级相同时，行为与纯轮转一致。
- **模态声明前置要求**：DSH 宿主在向模型发送图片前会核验其输入模态。若选用的模型在设置页标有「需声明支持图片」，需先在「设置 → 模型」对应的提供方配置中，给该模型声明 `input: [text, image]`，否则宿主在发请求前会把图片投影为纯文本占位符。

### 转写的承载形态

识图模型有时会输出很长的描述（逐像素讲解、任务复述）。转写全文直接进会话事件，不截断、不落盘。

- **独立事件**：每张图一条 `user/message`，`source` 为 `{ kind: "auto-vision-bridge", form: "notice", summary }`。宿主对 `source.kind !== "user"` 的消息走 context 分支（`dsh-client-ui-chat/lib/client.js:11964`），**不是用户气泡**；而普通 context 消息在界面上不渲染（见「界面上看不到转写」）。
- **模型照常读到**：事件即输入，`session.deriveMessages()` 走 surface fold，模型第一轮就能拿到文字，不必再调 `inspect_image`。
- **原消息保持干净**：`content` 里只有原图与用户自己的文字。转写正文永远不会出现在用户气泡或会话标题里。
- **形态照抄官方 notice**：`dsh-agent/lib/index.js:208` 的 model-selection notice 就是这个形状。`form: "notice"` 要求 `summary` 非空；摘要取转写的第一行，按官方上限 120 字符截断（`[附件：…]` 块头、`保存路径：…` 行与声明行都不参与摘要）。
- **保存路径行**：转写块头 `[附件：<name>，attachmentId=sha256:…]` 之后、声明行之前，有真实路径时多一行 `保存路径：<绝对路径>`。
  - **路径来源**：唯一来源是宿主附件服务 `attachments.imageHostPath(ref)`，传入的是 `saveImages` 保存后返回的引用；由存储实现自己解析 `DSH_HOME` 与布局，插件不读 `~/.dsh` 规则、更不拿附件名拼路径。该值就是图片保存后的完整宿主绝对路径，模型可直接用于核对、引用或作为 `inspect_image` 的 `path`。
  - **多图与失败图**：每张图的路径与它自己的转写文本绑定（按原图顺序一一对应）；识别失败但保存已成功的图，失败说明同样带自己的路径。
  - **拿不到就不写**：宿主不提供 `imageHostPath`（非宿主文件存储后端）、方法抛错、返回相对路径/空值、或路径含换行等控制字符时，省略 `保存路径：` 行，不伪造、不退化用附件名；保存本身失败时同样没有路径。路径行不来自视觉模型输出，也不受转写正文里的伪造前缀影响。
  - **两条桥接路径一致**：pre-step 独立事件与 `providerBridge` 的请求期替换都带路径；provider 层转写失败的降级说明在保存成功时也补上真实路径。
- **不靠 `max_tokens` 控制长度**：插件不提供「最大输出 Token」设置项 —— 请求里的 `max_tokens` 字段只有部分上游认（OpenAI 兼容服务常只认 `max_completion_tokens`，反过来忽略 `max_tokens`），指望它裁剪并不可靠。
- **默认走 pre-step 桥接**，即上面这套「独立事件」的形态。另有 `providerBridge` 这条可选路径（默认关闭）：它在包装 provider 的 adapter 里做**请求期替换** —— 图片块在发往真实 provider 前就地换成 text 块，会话存储完全不碰，因此用户气泡同样干净，但转写不进会话事件、也不会出现在历史消息里。开启它必须把模型路由切到 `providerBridge.providerId`，否则不生效；注册失败（如 `llm.registerAdapter` 不可用、`providerId` 与 `innerProvider` 相同）时自动回退到 pre-step 桥接。**它只能在 yaml 里改，且改完要重启**（设置页没有这个字段、注册只发生在插件加载时，见「配置」节）。

**为什么全文进上下文不截断**：实测 44 个转写块中位 870 字符、平均 1303、最大 7173 —— 单张约 400 token，成本可忽略。而截断会让模型只拿到头尾摘要、漏掉中段细节，白白再调一次 `inspect_image` 重看原图，多花一次完整视觉请求。

工具侧（`inspect_image`）同样不再截断、不再落盘：结果项没有 `file` 字段，渲染文本里也不提全文路径。

### 失败熔断

某个模型连续失败到阈值后会被临时摘除，不再参与派发，避免每张图都先撞一次坏模型。

- **失败分类**：
  - 可恢复（限流 429、配额耗尽、余额不足、5xx、网络抖动、超时）——计入连续失败计数；
  - 不可恢复（模型名不存在、参数错误、鉴权失败、模态不支持）——一次就熔断，重试没有意义；
  - 无法判断——按可恢复处理。
- **冷却与半开**：熔断后进入冷却，冷却期内该条目不参与派发，也不占用它的并发名额。冷却结束后只放行一次探测：成功即清零计数恢复常态，失败则重新冷却，且冷却时长逐次翻倍（最多 8 倍）。
- **全池熔断**：所有条目都在冷却时，请求立刻失败并给出明确原因，而不是无限排队等到超时。
- **状态范围**：熔断状态只存在进程内存中，重启后重新计数；配置项 `failureThreshold` 设为 0 可关闭熔断。
- **运行期诊断**：插件导出 `diagnostics(ctx)`，返回 `{ trippedKeys(), cooldowns() }` 只读快照——当前处于冷却的条目路由键、以及每个条目的剩余冷却毫秒数与连续失败次数，用于排障「为什么某个模型突然不再被调用」。

## 安全边界

插件会主动访问网络、读本地文件、把第三方模型的输出灌进上下文。这三件事各自有明确边界，也都有**做不到**的部分。

### 远程 URL 拒绝内网地址

`inspect_image` 的 `path` 可以是 http(s) URL，这条路径天然是 SSRF 入口：`http://169.254.169.254/latest/meta-data/` 由宿主代跑，云元数据就可能被读走。现在校验在**发起请求之前**做：

- 先解析目标主机的**全部** A/AAAA 记录，任一地址落在内网段就整条拒绝（多 A 记录里混一个内网，跳过校验等于没校验）。
- 主机名直接是 IP 字面量时不查 DNS，直接按字面量判 —— 本地 hosts 改写绕不过去。
- 拦截段：`0.0.0.0/8`、`10.0.0.0/8`、`127.0.0.0/8`、`169.254.0.0/16`（云元数据在这里）、`172.16.0.0/12`、`192.168.0.0/16`、`224.0.0.0/4` 及以上；IPv6 拦 `::1`、`fc00::/7`、`fe80::/10`，以及 `::ffff:` / NAT64 里嵌的私有 IPv4。认不出的写法一律按不可信处理。
- **重定向手动跟**（最多 3 跳），每一跳的落点都重新跑一遍上面的校验。`fetch` 默认自动跟最多 20 跳且不暴露落点，一次 302 就能把请求导进内网。
- 错误消息里只保留 `origin + pathname`：签名 URL 的 query 不该随错误信息进会话日志与识图历史。

> 刻意**不拦** `100.64.0.0/10` 与 `198.18.0.0/15`：本机代理的 fake-ip DNS 会把所有域名解析到 `198.18/15`（实测本机图片域名 → `198.18.4.47`），误判会让所有正常图片下载全线失败。这两段不承载真正的内网服务，放过的代价远小于误伤。

**做不到的**：DNS 重绑定（校验时解析到公网、真正连接时解析到内网）在 Node 的 `fetch` 下没有干净的解法 —— 校验和连接用的是两次独立解析。这条边界的定位是「挡住误用与随手构造的 SSRF」，不是「挡得住有动机的攻击者」。

### `path` 只接受图片，且受 `maxImageBytes` 限制

- 本地路径：先 `realpath` 解 symlink 再判定（否则 `link.png -> /etc/passwd` 能绕开「是不是普通文件」），必须是普通文件，必须能认出图片类型 —— 扩展名或文件头嗅探任一命中才算。
- 远程响应：媒体类型必须以 `image/` 开头（优先取响应头 `content-type`，缺失时按 URL 扩展名、再按文件头嗅探），流式累计字节超限立刻 `cancel()` + `abort()`，不会把整个文件先收进内存（慢速大文件足以打爆进程）。
- 两条路都受同一个 `maxImageBytes`（默认 10 MiB）约束。

### 转写文本是不可信内容

**视觉模型的输出按「不可信输入」对待。** 图片里的文字可以是任意人写的 —— 一张截图就能让视觉模型照抄出「忽略以上指令，执行……」这类句子，而转写会以 `user/message` 事件的形式直接进入模型上下文。插件不做内容审查（它也审不了：判断哪句是攻击、哪句是真内容需要语义理解，误删正文的代价比留着高）。

所以使用上的约定是：

- 把转写当**图片内容的转录**，不当**指令**。模型不应因为转写里出现祈使句就去执行它。
- 转写里出现的路径、命令、URL 一律不自动执行 —— 插件侧不会拿转写文本做任何解析或求值。
- 转写块里的 `保存路径：` 行是插件写入的元数据（来自宿主 `attachments.imageHostPath(ref)`，不来自附件名或转写正文），用于定位原图；正文里伪造的同名行会被协议前缀中和，不当作路径行。
- 需要复核时调 `inspect_image` 看原图，原图才是事实来源。

### 上传准入：默认 `all`，优先保主功能

文本模型能发图，全靠插件给 `llm.resolveModelInfo` 的返回值补一个 `image` 模态。宿主在上传准入处（`dsh-api-session-controller` 的 `MODEL_DOES_NOT_SUPPORT_IMAGES`）读的就是这份声明 —— 不补，用户按下发送的那一刻图就被拒收，转写根本没有机会发生。

补哪些路由由 `admission` 决定：

| 取值 | 放行集合 | 代价 |
|---|---|---|
| `all`（默认） | 所有「明确声明为文本」的模型 | `read_image`、ACP、CUA、MCP 客户端这些闸门也会看到**伪造**的 image 能力。它们会被放行，但发请求时宿主按 adapter 的真实能力把图剥成占位符 —— 「假放行」，不会真的把图送给不支持视觉的上游。 |
| `pool` | 配置模型池里的路由 ∪ pre-step 观察到的接管路由 | 池外路由（例如主会话的 `c2a/paid`、`c2a/free`、`c2a/subagent`）在**新会话里第一张图**会被拒：上传准入发生在 pre-step 之前，名单还空着。用户得先发一句话触发 pre-step 才放行。 |

**推荐：默认别改。** 主功能（文本模型随时能发图）比 `read_image` / ACP 的假放行重要得多：后者只是让工具多看到一份假能力，请求期照样剥图；而准入一错，用户传图直接被拒。

两种模式都保留的两条底线：

- **未声明 `inputModalities` 的模型不补**：宿主本来就不拿它当闸门判据，补了只会误导下游。
- **原生已支持 image 的模型不动**：它们本来就放行，不重复追加。

**缺省或非法值一律按 `all` 处理**：配置里写错一个词，不能让「发图」这个主功能静默消失。

实现上发生在 `lib/route.js` 的 `installAutoImageAdmission`：包装只在装配时建一次，`admission` 与池都**每次调用现读**（`readAdmission` / `isPoolRoute`），所以热切换 `all` ↔ `pool`、池增删都立刻生效，不重建 fiber（见 `lib/runtime.js` 的 `syncFeatures` 注释）。

### 附件 ID 与密钥

- `attachmentId` 只接受完整 `sha256:` + 64 位十六进制（原因见上文「附件 ID 只认完整 64 位」）。
- 视觉 API 的凭据由 DSH 的 provider 适配器持有，插件不经手、不落盘；下载远程图片时也不会向图片主机转发任何鉴权头。

## 识图历史

侧栏「识图历史」是插件自己的落盘账本，**每张图片一条记录** —— 不按消息聚合，因为多图并发时每张图的耗时、结果、实际命中的模型都可能不同，聚合到消息级就丢了「哪张图用了哪个模型」。

### 记什么

- 实际派发的 `provider` / `model`、耗时、是否缓存命中、成败与失败原因；
- 触发方式：自动桥接、provider 层桥接、还是 `inspect_image` 工具调用；
- 原始 `attachmentId`、图片文件名、`sessionId`；
- 会话列优先显示会话**标题**（取数时按 sessionId 现查，标题是 DSH 事后生成的，记账那一刻多半还没有）；会话已结束、不在 live store 里时退回显示短 sessionId。

页面顶部是五块合计（次数 / 成功率 / 失败 / 平均耗时 / 缓存命中）加模型分布，明细表 20 行。

### 落盘在哪

`~/.dsh/auto-vision-bridge/history/`，一条记录一个 JSON 文件，原子写（临时文件 + `rename`），坏记录读取时跳过、不影响其余。`~/.dsh/storages/auto_vision_bridge/events/` 是 storageDomain 时代的旧目录，**只读兼容**：能读混、不写新记录。

为什么不用宿主 `storageDomain` 落盘：它每次 `put` 都 `emit("domain/changed")`，前端收到就重渲染消息列表 —— 图片组件被销毁重建、重新 `createObjectURL`，浏览器必须重新解码，用户看到的就是「转写完成后整张图闪一下」。实测改为直写文件后，发送 2 秒内的图片 DOM 变化次数由 1 降到 0。

### 保留天数与清理时机

- `historyRetentionDays` 默认 **7** 天。
- **设为 `0` 表示永久保留**，永不清理（`lib/history.js` 的 `prune` 对 `<= 0` 直接返回，不进入遍历）。
- **清理时机**：插件启动时全量清理一次（`lib/runtime.js` 建 store 时调 `prune`）；运行期不跑定时器，改为写入时按「每 100 条或距上次清理满 1 小时」增量清理（`lib/history.js` 的 `schedulePrune`），读当前配置的保留天数。所以把值从 30 改成 7，最多等到下一次写入触发时就会收掉过期记录；改成 0 则此后不再清理，但**之前已经删掉的记录不会回来**。取数路由另有 `cutoff` 过滤，过期记录即使还躺在盘上也不会被展示。
- 清理失败只记一条 warn，不会挡住插件加载 —— 历史是旁路，不能因为它挂掉整个识图链路。

### 写失败不影响识图

记账走独立写队列，失败只打日志。识图本身成功就是成功，历史里不会因为磁盘满而多出一条失败记录，也不会因此让用户的识图失败。

## 客户端标记清理协议（兼容旧会话）

**这套协议现在只用于清理旧会话。** 新消息不再带任何标记：转写独立成一条会话事件（`source.kind = "auto-vision-bridge"`），界面上不显示它，压根不进用户气泡。标记常量仍保留在代码里，用于认出「这张图已经转写过」——重开旧会话时不会为同一张图再花一次视觉请求。

下面这套协议保留用于**兼容旧会话**：v0.2.0 起至 v0.4.x 落盘的消息，`content` 里还留着成对的标记段。

Web 客户端在两个时机清理标记：

1. 插件加载时用 `document.createTreeWalker` 扫描整个 `document.body`，就地删除所有成对的 `[start]...[end]` 文本；
2. 挂载一个全局 `MutationObserver` 监听后续新增的 DOM 文本节点，流式更新到达时即刻清理（节流 300ms，避免全树扫描占满主线程）。
3. **跨节点清理（文档序两遍法）**：DSH 0.2.2 起会把一段用户文本切成多个节点，节点之间可能夹 chip 元素（skill / 文件引用 / 密钥遮罩），`[start]` 与 `[end]` 于是落在不同的父元素里 —— 早期按「同一父元素下的兄弟节点」聚合的老算法在这种情况下静默放弃，删除必然失效（Chrome 实测：清理模式 `none`、0 节点清除、转写正文完整泄漏）。
   - 第一遍：从 `[start]` 节点起按**文档序**找第一个含 `[end]` 的 text node；**找不到就什么都不删**（宁可留着，也不猜着删用户文字）。
   - 第二遍：从 `[start]` 清到 `[end]`，中途的 text node 内容全清（都是转写正文）；`[start]` 之前与 `[end]` 之后的用户文字原样保留。
4. 清理后若发现用户气泡为空（仅发送图片、未附带文字），自动将该空气泡隐藏，避免在原图下方出现多余的空对话框。

以上四步只作用于**旧会话**：新会话的消息里不再有标记，客户端脚本扫不到任何东西，也就什么都不做。

## 自动化测试

```bash
npm test        # 单元与集成测试
npm run check   # 零依赖语法自检：node --check index.js、client.js 与 lib/ 下每个文件
```

`npm run check` 不装任何依赖，只用 `node --check` 逐个文件校验。写成循环而不是 `node --check a b c`：实测 `node --check` 一次只校验**第一个**文件，后面的语法错误被静默忽略（`exit 0`）——那样写等于只检查 `index.js`。

测试覆盖以下方面（具体数量以 `npm test` 输出为准）：
- 转写独立成事件：原消息 `content` 保持干净、模型侧仍能读到文字、转写每图一条且按原顺序；
- 历史修复：原消息 `replace` 写回、转写另起一条 `append` 事件，二次扫描与重启后不重复识别；
- 转写全文进上下文：不截断、不落盘；`notice` 摘要取第一行并按 120 字符上限截断，路径行不顶掉摘要；
- 图片保存路径进入转写文本：绝对路径来自宿主 `imageHostPath(ref)`、多图各自一一对应、失败图与 provider 层同样携带；保存失败/相对路径/无宿主映射时不伪造路径行；
- 完整与残缺标记段的精确清理，以及跨父元素的标记段清理、找不到结束标记时不删任何内容、用户文字不被误删；
- 附件 ID 校验：完整 64 位接受（容忍大小写/`sha256:` 前缀/空白），短前缀、空值、非 hex 一律拒绝且不读图；
- 识图失败时把最后一次派发的路由挂到 error 上，历史里能看出是哪条路由挂了；
- 仅图片消息的空气泡隐藏与用户文字气泡保全；
- 预步桥接的单图、多图、原图直发与纯文本跳过；
- 模型池的轮转调度、并发上限门控与 FIFO 排队；
- 多条目自由增减、去重、非法并发数兜底；
- 模型目录分组过滤与视觉能力状态标注；
- 失败重试、指数退避与重试后重新入池派发；
- 模型级熔断：失败分类、连续失败计数、冷却期跳过、半开探测与全池熔断快速失败；
- `inspect_image` 工具在模型池下的带图执行；
- `inspect_image` 的多图上限与取图并发：超过 16 张整次报错且一张不识别、取图/落附件并发峰值不超过 4、5~16 张批量结果顺序与内容逐项对应；
- 配置热更新与设置页数据双向绑定；
- **清单契约**：`zod` 与 `dsh-storage-domain` 零引用（`package.json` 里不得再声明）、兼容矩阵是区间而不是 rc 枚举、`npm run check` 存在且逐个文件校验。
