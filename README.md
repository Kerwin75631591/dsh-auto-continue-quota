# 自动延续执行（dsh-auto-continue-quota）

DeepSeek Harness（DSH）会话界面插件。它在输入框右下角的工具栏（发送按钮那一排）里加一个「自动延续执行」开关：打开后读取 OpenCode Go 的 **5 小时 / 周 / 月**额度窗口，找出当前已经用完的窗口（`status: rate-limited` 或 100%），按其中**最晚的重置时间**为当前会话创建一条**一次性自动化任务（Schedule）**——周限额用完就等周限额重置，不会被更早的 5 小时窗口重置误导；只有没有任何窗口受限时，才退回取最近的一次未来重置。打开期间开关上直接显示剩余倒计时（如「2时13分45秒后自动继续」），每秒刷新。计时到达时，由 Host 代码检查上一轮是否因额度或限流而终止——只有确实因限额终止，才会向模型投递一条「继续」消息；否则这条提醒在进入模型前就被丢弃，不会产生模型调用。

## 它解决的问题

限额撞上时，DSH 的当前轮次以错误结束，任务停在半路。用户通常需要盯着重置倒计时，等时间到了再手动发一句「继续」。这个插件把这个等待做成一次有状态的开关：

1. 打开开关 → 插件通过 Host 凭据服务复用在 `dsh-opencode-go` 里配置的 OpenCode Go 账号，请求额度接口 `GET {baseURL}/usage`。
2. 看 `rolling`（5 小时）、`weekly`、`monthly` 三个窗口是否受限：`status === 'rate-limited'` 或 `percent >= 100` 的窗口算受限。**有受限窗口时，取这些受限窗口中 `resetsAt` 的最大值**（几个窗口同时受限时必须等最晚那个恢复；例如周限额受限时等周限额重置，不是 5 小时的）。没有受限窗口时，才取三个窗口中 `resetsAt` 大于当前时间的最小值。然后创建一条只投递一次的 Schedule 任务（标题「自动延续执行」），目标就是当前会话。
   - **重置瞬间的边界保护**：如果受限窗口的 `resetsAt` 已经到达（`<= 现在`，例如 5 小时窗口刚重置但额度接口还没刷新），不再把该窗口丢掉后误选更远的月限额，而是把它视为「刚解锁」并安排约 2 秒后的立即检查（倒计时显示「即将自动继续」）；若没有任何受限窗口，但快照里某个窗口的重置时间已经是过去/无效，也不会跳远去等月限额。受限窗口缺少有效重置时间时拒绝创建任务，交给你稍后重试。
3. 预定时间到达时，Schedule 服务把提醒排进本会话的收件箱。在 `agent/pre-step` 瀑布里，插件查看会话最后一个已关闭轮次的 `turn/end`：
   - `reason.kind === 'error'` 且错误代码属于额度 / 限流类（`QUOTA`、`ACCOUNT_QUOTA`、`RATE_LIMIT`，或代码里含 `QUOTA` / `RATE_LIMIT` / `USAGE_LIMIT`，或 HTTP 状态 429）→ 把提醒改写成明确的「从已有进度继续，不要重做」消息，模型继续原任务。
   - 其他任何结局（正常完成、用户取消、max-tokens、其他类型的错误）→ 把这条提醒从这一步的输入中移除；如果该轮没有其他用户消息，DSH 直接把它收尾为已完成，**不调用模型**。
4. 开关状态不另存文件：「开着」等价于「存在本插件为这个会话创建、仍处于 active 状态的任务」。刷新页面或重启 DSH 后依然成立；任务一次性投递后自动结束，按钮也随之回到关闭。

## 安装

### 前置要求

- **DeepSeek Harness 0.3.x**（在 0.3.0-rc.4 上开发验证）；`package.json` 的 `engines.dsh` 声明 `^0.3.0-rc.4`。
- **`dsh-opencode-go` 插件 ≥ 0.7.3，已启用并至少有一个启用的账号**（API Key 已配置）。额度数据来自它的 `opencode-go` 设置；`package.json` 的 `peerDependencies` 也声明了 `dsh-opencode-go: >=0.7.3`。
- DSH 0.3.x 自带的 Host 服务 `webServer`、`settings`、`credentials`、`schedule` 必须可用（标准组合默认有；插件的 `inject` 会等待它们就绪）。
- 开关出现在 Desktop / Web 的会话输入框右侧工具栏中（槽位 `conversation.input.right`）。

安装方式：

- 在 DSH 的 **插件 → 添加插件** 里，填入本仓库的 GitHub 地址或本地目录；
- 或使用命令行：`dsh plugin --profile desktop add github:Kerwin75631591/dsh-auto-continue-quota`

安装后完全退出并重启 DSH，再打开任意会话，输入框右侧的工具栏里会出现「自动延续执行」开关。

## 使用

- **关闭 → 开启**：点击一次。按钮变亮，并在按钮上显示倒计时，例如「自动延续执行 · 2时13分45秒后自动继续」；超过一天显示「天 / 时 / 分」，一小时内显示「分 / 秒」，到点后显示「即将自动继续」，每秒刷新。把指针停在按钮上还能看到下次检查的绝对日期、时间以及窗口说明（例如「已开启，2时13分45秒后自动继续。下次检查 12/18 23:45（5 小时窗口重置后）」）。同时「自动化任务」页面里会出现一条名为「自动延续执行」的一次性任务。
- **再次点击**：关闭并删除这个会话里本插件创建的活动任务。
- **查看任务**：在「自动化任务」页面可以看到它；任务只投递一次。不要在页面里手动编辑指令、暂停或删除它：这些操作会让插件认不出自己的任务，或让开关自行变回关闭（状态以任务是否存在为准）。要调整或取消，请使用会话里的「自动延续执行」开关。
- **状态刷新**：开关每 20 秒重读一次状态，所以任务投递结束后按钮会自行关闭；出错时按钮变红并带「!」，悬停可看到错误原因，再点一次即可重试。如果刚在 DSH 里重载过插件或宿主，请按 Ctrl+R 刷新当前窗口让新的客户端代码生效。

### 什么时候会继续

只有「最后关闭的轮次是限额错误」这一种情况。常见例子：

- `QUOTA`（额度用尽）、`ACCOUNT_QUOTA`（账号欠费）、`RATE_LIMIT`（限流）——这些都会继续。
- 你在限额前主动点了停止（`aborted`）、正常完成（`completed`）、其它报错（`AUTH`、`INVALID_REQUEST` 等）——都不会继续，提醒被静默丢弃，不消耗模型调用。

「最后关闭的轮次」指预定时间到达、提醒即将进入模型前，会话里最近一次 `turn/end`。如果那之后你又发了消息并且正常结束，就会以这个新轮次为准，不再继续旧任务。

## 数据、权限与隐私

- Host 插件按需通过 DSH 的 `credentials` 服务解析 OpenCode Go 的 API Key，仅用来向配置的额度接口发只读 `GET /usage`；不落盘、不打印、不随 HTTP 响应返回，也不发给浏览器。
- 按钮的请求走 DSH 自带的 `webServer` 命名路由，保持默认的 `auth: 'required'` 并要求 owner Peer。
- 不创建自定义的会话事件类型，不改动 DSH 的会话日志格式；状态完全来自 DSH 的 Schedule 服务。
- 浏览器端只请求本插件自己的两个同源接口：`GET /api/auto-continue-quota/state`、`POST /api/auto-continue-quota/toggle`。

## 已知限制

- **一次性开关**：每次打开只安排「下一次能解除当前限额的额度重置」这一次检查。继续之后如果又撞到限额，需要再点一次开关；如果继续后刚好在下一个窗口又中断，也可以再开启。
- 如果到了预定时间你没有在等限额（最后轮次不是限额错误），任务会被消费并静默结束，开关自动变回关闭。
- 多账号的 `dsh-opencode-go` 配置里，插件使用第一个启用且能解析到凭据的账号的额度窗口。多账号的会话可能绑定在别的账号上；单账号不受影响。可以用插件配置项 `apiKeyEnv` 显式指定凭据引用（在宿主 `cordis.patch.yml` 的 `auto-continue-quota` 行）。
- 额度接口经 `fetch` 直连配置的 `baseURL`，不额外处理 OpenCode Go 插件自己的代理设置。
- 共有 5 小时、周、月三个窗口，它们是独立额度：插件读取额度快照，若当前有限制窗口（`rate-limited` 或 100%）就等这些窗口里**最晚**的重置；只在没有受限窗口时取最近一次未来重置。
- 插件不自行统计用量：是否受限完全按点击开关时 OpenCode Go `/usage` 返回的 `status` 与 `percent` 判断。如果上游把某个窗口标成 `rate-limited` 或 `percent >= 100`，插件会按该窗口处理，即使你认为没有触发该额度。

## 卸载与回滚

1. 在每个开启过开关的会话里点击关闭开关，或到「自动化任务」页面删除标题为「自动延续执行」的任务。
2. 在 **插件** 页面停用或卸载 `dsh-auto-continue-quota`；重启 DSH。
3. 插件的源码目录在工作区的 `dsh-auto-continue-quota/`，安装不会改动 DSH 安装目录。插件不写自己的状态文件，删掉即可。

如果停用插件时仍有未删除的自定义任务到点，提醒里带有插件内部标记；其原文会明确告诉模型「未被插件改写说明插件未生效，请忽略，不必继续」，因此不会把它当普通提醒自动续跑。不过仍建议停用前先关闭开关。

## 开发

- `index.js`：Host 半边——额度读取、Schedule 管理、HTTP 路由、`agent/pre-step` 判定。纯 Node 内置模块，无外部依赖。
- Host 半边声明 `inject = ['webServer', 'settings', 'credentials', 'schedule']`：Loader 会等这些服务就绪后才激活插件。没有它时，冷启动（例如重启 DSH 后第一次加载）`apply` 可能早于 `webServer` 存在，导致 HTTP 路由漏注册、界面拿到 404。
- `client.js`：浏览器半边——通过 `window.__ModuleLoader__.load` 注册 `conversation.input.right` 槽位（输入框右下角、发送按钮前的工具栏）里的 React 组件，不依赖 React 之外的库。
- `cordis.patch.yml`：bundle 补丁，插入 `auto-continue-quota` 行。
- `locale/*.json`、`icon.svg`：插件管理器的名称、说明与图标。

测试（Node 22+，无额外依赖）：

```sh
npm test
# 或分别运行
node test/smoke.test.mjs   # 21 项：Host 逻辑与路由处理器
node test/client.test.mjs  # 8 项：输入框开关组件状态机
```

- `test/smoke.test.mjs` 用模拟的 Host 上下文跑通额度读取、Schedule 创建/幂等/删除、HTTP 处理器、`agent/pre-step` 的保留/丢弃/改写，并专门使用 DSH 0.3 真实的 `Session.readEvents()` 形态（不再假设存在 `session.events`）。
- `test/client.test.mjs` 用轻量 hooks 渲染器加载真实 `client.js`，验证：挂载后请求 `state`、点击开启发 `toggle` 并显示倒计时且每秒递减、再点关闭、失败保持原状态并暴露错误、重试清除错误、非 JSON 响应提示、卸载清理监听。
- DSH 0.3.x 的 `settings.describe({ redactSecrets: true })` 是本插件读取 `opencode-go` 账号列表的方式；`config.resolveConfigByPackage()` 在 Desktop 组合里不可用，仅保留为兼容回退。

## License

MIT
