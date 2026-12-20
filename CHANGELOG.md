# Changelog

## 0.8.3 — 2026-12-20

- feat: 设置页更新按钮增加阶段进度条：点击「新版本 vX」后按钮旁显示当前阶段（检查更新条件/安装位置、npm 下载安装、npm 失败后改试 GitHub、收尾）和百分比；成功为绿色 100%，失败为红色 100%，同时保留原有结果/错误文字。
- feat: `/mc-ops/update` 支持带 `progressId` 的更新任务（客户端随机生成，`POST` 仍在原请求中完成更新，`GET /mc-ops/update?job=<id>` 轮询阶段进度）；任务状态只在内存保留 30 分钟、最多 20 个，不写磁盘、不含凭据。未带 `job` 的旧 GET/POST 调用行为不变。

## 0.8.2 — 2026-12-20

- fix: 修复群里必须 `@小铜` 才能触发时「确认发布」死锁。qqbot 在部分版本/群 mention 形态下会把 `<@!appId>` / `<@openid>` 或 `@昵称` 留在可信消息正文开头；之前确认校验把整段正文与干净短句比较，导致 `@小铜 确认发布` 永远被判为不是确认；不 @ 又收不到消息。现在在可信正文解析和确认短句校验里只剥离最前面的 QQ mention 标记/昵称，再严格匹配确认词；普通聊天和「确认发布，但是我改主意了」仍不会通过。该归一化也覆盖所有带 @ 前缀的确定性短命令（投 2、撤票、投票结果等）。
- test: `test/group-poll.mjs` 增至 306 条断言，新增 `<@EFF…> 确认发布`、`@小铜-AIMC服务器助手 确认发布`、多 mention、反例（“算了不要发”/“确认发布，但是…”）以及带 mention 的可信消息解析与端到端确认创建覆盖；`npm run check` / `npm test` 通过。
- docs: README 更新 0.8.2 版本与 @ 确认说明。

## 0.8.1 — 2026-12-20

- fix: 兼容 **qqbot 0.5.3** 的群会话身份映射。0.5.3 的 session ID 是 `SHA-256("qqbot:<appId>:<scope>:<peerId>")` 确定性派生，正常会话不会生成 `~/.dsh-qqbot/model-prefs.json`，导致 0.8.0 在另一台 qqbot 0.5.3 机器上稳定报「读不到 QQ 群的会话映射」。0.8.1 在原有可逆、带备份、幂等标记的 qqbot 0.5.3 `dist/transport/inbound.js` 抓取钩子里升级 v2：继续写 `qq-keys.txt`，同时把 `sessionId → groupOpenid` 写入 `<server.dir>/ops/data/qq-poll-sessions/<sessionId>.json`；不改 profile 的 `node_modules` 源文件（仍使用既有 `.bak` 备份/可删标记方案）。旧钩子块保留并与 v2 块共存；新版本 qqbot 0.5.5 仍走只读 `model-prefs.json`。
- fix: 身份解析同时读取 `qq-poll-sessions` 钩子映射和 `model-prefs.json`，二者任一可用即可解析；同时命中但指向不同群、文件损坏或 sessionId 不符时 fail-closed。`ops/data/qq-poll-sessions` 也纳入私有状态读取保护目录；修正私有命令识别的过宽匹配，避免拦截普通源码检查命令。
- test: `test/group-poll.mjs` 增至 303 条断言，新增 qqbot 0.5.3 无 `model-prefs.json` 时从钩子映射解析、冲突/损坏/缺失 fail-closed、v2 钩子幂等升级与导入补齐等覆盖；`npm run check` / `npm test` 通过。
- docs: README 更新 0.8.1 版本、qqbot 0.5.3/0.5.5 两条会话映射路径、现场诊断结论与未验证项。

## 0.8.0 — 2026-12-20

- feat: 新增完全独立的「QQ 群意见投票」(`group_poll` 工具 + `ops/data/group-polls.json` + `groupPoll.*` 配置)：一个投票 2–12 个候选，可取普通单选，也可由发起人显式开启每人最多选 K 项（K 默认上限 5）；支持匿名汇总（默认）或公开投票人、参与门槛、说明、每人每天发起限流、同群并行额度。
- feat: 发起流程支持自然语言整理后的结构化参数 + 紧凑预览/确认，以及确定性短命令（`发起投票：标题｜选项1｜选项2｜…｜设置：…`、`投 2`、`投 1、3`、`改票 2`、`撤票`、`投票结果/看票`、`结束投票`、`取消投票`、`延期 30 分钟`、`确认发布`）。时间支持相对时长、今天/明天/明晚/中午、星期、完整日期和带偏移 ISO，全部按主机本地时区解释；缺年份/星期等推断、补默认值都会先出预览，缺字段/含糊/过期/过短/过远时追问或拒绝。重复消息/模型重试/重复工具调用有持久化幂等键，原投票仍进行中时不会创建两个；结束/取消后重新发同一句话视为新发起。确认动作还会校验当前可信入站消息本身是确认短句，模型不能只靠工具参数声称用户确认。
- feat: 计票确定性校验：严格绑定群 openid + 发送者平台身份（从 qqbot 只读会话映射和当前消息发送者前缀解析，不信任模型填写的 actor/openid）；私聊/转发/别群不可投；一人一票、发起人不自动投；单选/限定多选上下限、未知/重复/格式坏整张票拒绝；改票完整替换并回显旧→新、撤票不算参与、重复同选择不重复计数；并发投票和同群多活跃编号歧义处理。
- feat: 截止按持久化绝对 epoch 自动结算（不依赖后续消息，恰好在截止点及之后的票不计入）；睡眠/重启后恢复定时器并只结算一次。提前结束保留有效票、取消保留记录但作废且不宣布获胜、延期受全局最长有效期约束；仅发起人或 `owners.json` 服主可管理，拒绝不泄露 openid。单选平票并列、不破平；多选按票数排名同票同名次；百分比以参与人数为分母并标注「占参与人数」；门槛未达明确提示；匿名输出只含聚合，公开模式只展示清洗后的昵称。
- feat: 新配置命名空间 `groupPoll`（默认值：开启、允许普通成员发起、24 小时、30 秒–7 天、12 项/40 字/多选 5 项、不公开投票人、单群同时 1 个、每人每天 5 次、历史 100 条/90 天、确认 300 秒、公告限流 2 条/分钟和 100 条/天等；公告默认给群服互通留余量，两者仍各自计数），旧 profile 的 Schema 自动补默认值，不重置现有 `vote`/`weather`/`time`/`bridge` 或配置备份；HTTP 保存前后端做范围/交叉校验。设置面板新增中文「QQ 群意见投票」分组、范围与单位说明，保存后热生效。
- feat: 原子持久化（临时文件+完整写入+fsync+Windows rename 重试）与串行状态机，写失败保持旧内存/旧文件并返回未生效；损坏/截断/未知 schema/损坏确认去重记录先改名为 `*.corrupt-*.bak` 隔离再使用安全空态（无法隔离则停止写入）；启动恢复失败会退回可重试状态并退避重试。历史按每群最近 100 条且 90 天裁剪、进行中永不裁，草稿/出站/限流记录有界。仅到点自动结算的终局公告走持久化出站队列，复用现有 `QqApi` 主动消息接口、每群限流与 30 秒起指数退避重试；发送失败不改票、不丢票、不重算，同一终局公告不因重复定时器/结束/重启而重复入队或重发（极端网络确认后落盘前崩溃的 at-least-once 边界见 README）。出站队列上限 1000/群，裁剪后会和 `finalAnnouncement=pending` 对账补入。
- fix: 按代码审查加固身份与隐私：拒绝当前正文或昵称中伪造 qqbot 控制标记或多个 sender 边界；只接受当前轮唯一真人 `source.kind=user` 的 `user/message`（合成上下文不算、同轮多个真人消息 fail-closed）；DSH 的 `read`/`grep` 以及 `pwsh` 中直接、拆变量或通配读取 `group-polls.json`（含损坏备份）/`group-poll.log`/`ops\data` 私有目录的常见写法会被守卫拒绝（pwsh 白名单不是沙箱，不能把它当操作系统级隔离）；回执中的选项文字补 Markdown 转义、非法匿名参数文案纠正、带偏移 ISO 非法日期严格拒绝、非零秒截止时间回显到秒；`writeSync` 循环写完整缓冲。
- test: 新增独立离线 `test/group-poll.mjs`（297 条断言）并接入 `npm test` / `npm run test:group-poll` / `npm run check`；覆盖配置默认值与校验、文本清洗、时间解析与推断、短命令严格解析、预览确认/幂等、权限与限流、单选/多选整票拒绝、改票撤票重复票并发、跨群/多群/多活跃编号、平票排名门槛公开/匿名、到期边界/延迟/重启恢复/stale sending、发送失败退避与限流、写失败/启动失败重试/损坏隔离/历史裁剪、可信身份适配（含正文边界注入、合成上下文、同轮多消息）和 QqApi 脱敏。全部用临时目录、假时钟、假发送器、假身份；未调用真实模型/QQ/生产数据。旧 `test/v071.mjs` 改用系统临时目录并加 groupPoll schema 断言；旧 `mc-exchange` 纯函数/离线 SKIP 路径仍通过。
- docs: README 新增「QQ 群意见投票（独立，多选）」完整使用示例、命令、规则、隐私边界、配置表、存储/恢复、历史与未验证项，并更新版本横幅/功能点/安全模型/FAQ；版本号升为 0.8.0。
- 兼容性：不改 `mc_server` 的 `vote-*` 权限放行投票、`votes.json`、`vote.*`、天气/时间投票、`/mc-ai`、`/mc-exchange`、群服互通逻辑、`qqbot-hook.mjs` 或任何模组/服务端文件；权限守卫只为新工具 `group_poll` 加独立例外，并禁止 DSH 文件/命令工具读取群投票私有文件，不改变旧文件/旧工具策略；新增 `group_poll` 工具和 `groupPoll` 配置。当前本机 `dsh-qqbot 0.5.5` 没有公开无模型入站口，短命令也要 `@小铜` 触发并由模型转交工具（不修改 qqbot）；真实 QQ 群消息、重启 DSH、发布 npm/GitHub 未验证、未执行。

## 0.7.2 — 2026-11-23

- docs: README 补齐 v0.7.1 的内容——版本横幅更新到 0.7.1、新增「时间投票」功能点和「游戏内时间投票（默认关闭）」章节、配置表补 `ai.trustedPlayers`、`/ai` 章节补「白名单新玩家限制」说明、目录结构补 `test/v071.mjs`
- 代码与 0.7.1 完全一致（纯文档版本）

## 0.7.1 — 2026-11-23

- feat: 新增「游戏内时间投票」（`time.*`，**默认关闭**）：规则照搬天气投票——服主/控制台直接执行；玩家发起时在线人数 ≤ `directThreshold`（默认 2）直接生效，人多则在游戏聊天栏发起投票，其他玩家发「同意 / 反对」，发起人自动算 1 票，`rejectNeed` 票反对即作废，`timeoutSeconds` 到点过期，同一玩家 `cooldownSeconds` 内不能重复发起。由插件自己实现（读日志 + RCON），**不需要 mod 配合**
- feat: `mc_server` 新增 `time` 动作，arg 支持 `day` / `noon` / `sunset` / `night` / `midnight` / `sunrise` 以及中文（白天 / 中午 / 日落 / 夜晚 / 午夜 / 日出），也接受 0–24000 的 tick 数
- fix: **插件更新不再把用户配置重置成默认值**。三个改动：① 包内 `cordis.patch.yml` 不再写死 `config` 默认值（默认值只来自 Config schema）；② 每次保存/启动把当前配置备份到 `ops/data/config-backup.json`；③ 启动时若发现配置「完全等于 schema 默认值」而备份里有用户配置，自动用备份恢复；面板读不到配置条目时也用备份兜底，避免误把默认值写回去
- feat: 白名单新玩家限制（`ai.playtimeGate` 默认**开启**，`ai.minPlaytimeMinutes` 默认 60）：服务器开着白名单时，已绑定游戏账号但累计游戏时长不足门槛的玩家，可以正常和小铜聊天，但**不能让小铜执行任何服务器操作**（`mc_server` 的写操作、文件工具都拒绝；查询类动作放行）。时长从 `world/stats/<uuid>.json` 的 `minecraft:play_time` 读，按玩家绑定的游戏账号里时长最长的一个算。**服主豁免**：游戏名绑到 `owners.json` 里任何一个 QQ 的，不看绑定、不看时长，直接放行
- feat: 设置面板新增「白名单」分组（放在靠前的显眼位置）：显示当前是否开启、名单人数、是否强制踢人，并把「白名单新玩家 AI 限制 / 游戏时长门槛 / 免门槛游戏名」从 AI 分组挪到这里；同时新增「游戏内时间投票」和「游戏内 AI（/ai）」两个分组
- fix: 游戏时长门槛失效——名字→UUID 之前只查 `usercache.json`（滚动缓存，只留最近登录的几个人），老玩家/新号的号查不到就被当成「无法判断」放行。改成优先查 `whitelist.json`，再退回 `usercache.json` / `ops.json`\n- fix: **QQ 侧未绑定的号完全不受限**——`mc_server` 的时长拦截只查「已绑定」的 QQ，没绑定就直接放行。现在白名单开启时，**未绑定 / 查不到时长 / 时长不足** 三种情况都拦（服主仍豁免），提示文案按原因区分（未绑定 → 先用 bind-player；查不到 → 确认进过服）；判定写 `mc-ai.log` 的 `[gate]` 行\n- fix: **没绑定游戏名的号也能绕过门槛**——`/mc-ai` 请求里带 UUID，之前只用玩家名查时长，没绑定就查不到。现在优先按请求里的 UUID 直接读 `world/stats/<uuid>.json`，没玩过（或没有统计文件）就按 0 分钟算，未绑定玩家同样会被拦\n- fix: 时间投票的几个边界——`approveNeed=1` 时发起人一票立即通过（之前会等到超时）；游戏内广播失败时回滚投票并报错；投票词收紧为只认「同意 / 赞成 / ✓」和「反对 / 拒绝 / ✗」，避免正常聊天里的「好的」「1」「不行」被误计票
- fix: 拿不到在线人数（`players` 失败）时直接报错，不再当成 0 人从而绕过投票（时间、天气两条路径都改）
- fix: 游戏时长门槛填 0 时被当成 60——现在 0 就是关掉
- fix: 统计目录跟随 `server.properties` 的 `level-name`（不再写死 `world`），并兼容 1.12.2 的 `stat.playOneMinute`
- fix: `/mc-ai` 只有 uuid 是合法 UUID 时才按 uuid 读时长，否则退回按玩家名查，避免旧客户端被误判成 0 分钟
- fix: 配置备份剔除 `rconPassword` / `appSecret` / `clientApiKey`（备份在服务器目录里，玩家用 read 能看到）
- fix: 配置被重置后，面板 GET 会用备份顶回去；保存「全默认值」时不会覆盖非默认备份，避免误操作永久丢配置
- fix: `liveConfig` 补齐 `permissions` / `vote`，面板兜底时不会丢整段
- fix: 本机会话（`LOCAL-CONSOLE`）不做 QQ 时长门槛；游戏内 `/ai` 可直接用玩家名发起时间投票（不再要求先绑定 QQ）
- known: 仍未覆盖——QQ 群会话的文件类工具（`write`/`edit`/`present`）没有按 actor 做时长门槛（需要会话→QQ 映射）；`adapter=panel` 和非 Windows 下时间投票仍走本机 PowerShell，不可用；手动把所有配置改回默认后，启动时会被备份顶回去（无「用户主动重置」标记）（时间参数解析、游戏时长门槛、配置备份恢复），`npm run check` 覆盖
- 兼容性：`time.enabled=false`（默认）时行为与 0.7.0 完全一致；新增的 `ai.playtimeGate` 只在白名单开启且玩家绑定了账号时才可能生效
版本号对应 git tag `vX.Y.Z`。

## 0.7.0 — 2026-11-21

- feat: 新增 `POST /mc-exchange` 严格 JSON 接口（默认关闭），给配套 AIMCmarket 模组用。和 `/mc-ai` 共用同一个本地 HTTP 服务（`ai.port`，默认 8765），6 个 task：`ping` / `parse` / `news` / `report` / `prospectus` / `government`；成功 `200 {"ok":true,"data":{…},"elapsedMs":…}`，参数不合法 400，限流 429，模型或 JSON 修复失败 `200 {"ok":false,…}`
- feat: 新增配置 `exchange.enabled`（默认 `false`）/ `exchange.timeoutSeconds`（20）/ `exchange.maxPerMinute`（30）/ `exchange.maxContextChars`（20000），加进 Config schema 和手写设置页，保存后热生效
- feat: exchange 用独立会话 `mc-exchange:<task>` 和独立 system prompt（只输出 JSON + 该 task 的 schema），不污染小铜的玩家会话，也不把市场上下文带进 `/mc-ai`；这些会话屏蔽工具，模型只能回 JSON
- feat: 服务端 JSON 兜底——剥离 ```json 包裹、取第一个括号配平对象、`JSON.parse` 后按 task 做 schema 校验；失败把错误摘要发回模型重试一次。`message` 截断 200 字，`context` 按 `maxContextChars` 截断；task/intent/action 枚举、物品 id 形如 `minecraft:xxx`、数量 1–576、金额非负整数、政策参数边界（bp / ratio / days / amountCents / sectors / target）全部在服务端校验，不合规直接 `ok:false`
- feat: 全局限流（滑动 60 秒窗口）；日志写 `<服务器目录>\ops\data\mc-exchange.log`，记 task、耗时、是否做过 JSON 提取、成功/失败，不记玩家原话
- test: 新增 `test/mc-exchange.mjs`（纯 Node、无第三方依赖）：纯函数单元校验 + 本机接口矩阵；服务没起或 exchange 关闭时自动 SKIP 并输出 PASS/FAIL/SKIP 汇总；`npm run check` 纳入新文件
- docs: README 新增「AI 市场接口（AIMCmarket，默认关闭）」，配置表、目录结构、安全模型、FAQ 同步
- 兼容性：`/mc-ai` 的请求/响应/会话/限流/日志完全不变；`exchange.enabled=false`（默认值）时 `/mc-exchange` 返回 `404 {"ok":false,"error":"exchange disabled"}`，不建会话、不消耗 token，其余行为与 0.6.7 等价（除版本号）

## 0.6.7 — 2026-11-21

- docs: 同步 mcai 1.4.0——配套 mod / 插件新增 **Bukkit 附件桥接**：只装 Bukkit/Spigot/Paper 插件的服务器，装了 mcai-client 1.4.0 的玩家也能 `/ai screenshot`、`/ai file`（`mcai:bridge` 只传元数据，字节走插件自带 HTTP 上传端口，`plugins/mc-ai/config.yml` 配置）
- docs: 说明 `/mc-ai` 契约在 1.4.0 未变，本插件不需要升级；附件仍是 base64 附件数组，DSH 侧处理逻辑不变

## 0.6.6 — 2026-11-20

- docs: 同步 mcai 1.3.0 多平台发布——配套 mod 现在覆盖 Forge 1.12.2/1.20.1、NeoForge 1.21.1/26.x、Fabric 26.x，以及 Bukkit/Spigot/Paper 通用插件；/mc-ai 契约与 1.2.0 完全一致，插件无需改代码
- docs: 说明 Bukkit 版只有文字 /ai，截图/文件附件仅 Forge/NeoForge/Fabric 的选装客户端模组支持

## 0.6.5 — 2026-11-15

- fix: 小铜在 QQ 群里仍按旧记忆拒绝改天气——给所有 QQ 会话的 system prompt 注入「服务器操作能力」清单，明确**所有玩家都能用 weather 动作、不要回复只有服主能做**
- fix: 模型如果还是用旧习惯发 `cmd weather rain`，插件会把这条参数直接转成 weather 动作处理（玩家不再被 cmd 的服主限制拦住）
- fix: 工具参数对象是只读的，转天气时不再原地改写 `args.arg`（修掉 `Cannot assign to read only property 'arg'` 崩溃）
- docs: 旧会话历史里全是「只有服主能做」，如仍不生效可在群里发 `/new` 开新会话再试

## 0.6.4 — 2026-11-15

- feat: `mc_server` 新增 `weather` 动作——QQ 群里玩家也能让小铜改天气（用自己**绑定且在线**的游戏名执行 `execute as <游戏名> run weather <类型>`，走 mod 的在线人数/投票规则）；服主直接执行
- fix: 玩家在 QQ 群请求改天气不再被「只有服主能做」拒绝（之前只能走服主专属的 `cmd`；模型也拿到了明确的 weather 动作说明）
- docs: README 补充 QQ 侧天气用法（先 bind-player 绑定游戏名并在线）

## 0.6.3 — 2026-11-15

- feat: 游戏内天气投票——配套 mcai mod 1.2.0：玩家用 `/weather clear|rain|thunder [秒]` 改天气；在线 ≤ `directThreshold`（默认 2）直接生效，3 人及以上发起投票（`/vote yes|no|status`），默认 2 票同意通过、1 票反对作废、60 秒超时、60 秒发起冷却
- feat: 设置面板新增「游戏内天气投票」配置（开关 / 免投票人数 / 同意票 / 反对票 / 超时 / 冷却），保存后写到服务器 `config/mcai-weather.json`，mod 每次 `/weather` 都读这个文件，改完即时生效、不用重启
- docs: README 补充天气投票说明与配置项

## 0.6.2 — 2026-11-08

- feat: 群 openid 自动发现——插件加载时给 qqbot 的 `inbound.js` 打一个幂等抓取钩子（写 `ops/data/qq-keys.txt`），群友在群里 @ 一次机器人即可自动填好目标群，新装用户不用再手填 openid；qqbot 升级把钩子冲掉后，插件下次加载会自动重打（失败安全，不写坏 qqbot）
- feat: 没有目标群时，`bridge.log` / `bridge-state.lastError` / 设置面板都会提示「在群里 @ 一次机器人即可自动发现」

## 0.6.1 — 2026-11-08

- fix: 重装/升级插件后 `bridge.groups` 丢失导致群服互通沉默——群 openid 现在会持久化到 `ops/data/bridge-groups.json`；配置里 groups 为空时自动用「上次记住的群」，再退到「最近捕获的群」（`ops/data/qq-keys.txt`）
- fix: 群目标为空/自动恢复时写 `bridge.log`（`群目标：…（来源：config / remembered / captured）`），`bridge-state.json` 增加 `groups` 与 `groupsSource`，排查不再靠猜
- fix: `mc_server bridge-groups` 在 QQ 接口 404（不支持列群）时回退到本地记录/最近捕获的群，而不是直接报错
- docs: README/docs 说明群 openid 的自动记忆与恢复；设置面板「转发到哪些群」留空即自动

## 0.6.0 — 2026-11-08

- feat: 游戏内 `/ai` 支持附件——配套 Forge mod 1.1.0 可在请求里带 1 个图片或文件附件；`POST /mc-ai` 新增可选 `attachments` 数组，不带时行为和旧版完全一致
- feat: 图片附件解码校验后交给 DSH 的 `attachments.saveImages()` 归一化存储，消息里放 `{type:"image", attachment}` 让模型直接看图
- feat: 文件附件交给 `attachments.saveFile()` 落盘，消息里放 `{type:"file", attachment}`，由 DSH 投影成带只读保存路径的文本，agent 用文件工具读
- feat: 文本类小文件（≤100KB、UTF-8 可解码、常见文本扩展名或可打印比例高）直接把内容内联进 user message 文本块，不再依赖 agent 的文件工具；大文件/二进制仍落盘走 file 块路径投影
- feat: 附件校验——只接受规范 base64；图片 mediaType 仅 png/jpeg/webp/gif；图片 ≤ 8MB、文件 ≤ 16MB、总 ≤ 24MB；坏数据/超限返回 `{ok:false,error:"中文原因"}`，不崩、不建回合
- chore: `mc-ai.log` 记录附件概要（如 `[att 1 image/png 230KB]`），请求体加 40MB 硬上限
- docs: README 补充 `/mc-ai` attachments 协议、大小限制和安全说明（只监听 127.0.0.1；附件存进 DSH home 的 attachments 存储、目前不会自动删除；玩家本地上传的文件会发给 AI）

## 0.5.4 — 2026-11-07

- feat: 游戏内 AI 对话——配套 Forge mod 的 `/ai <内容>` 走本地 `127.0.0.1:8765/mc-ai`（只监听回环；按玩家 UUID 复用 `mc-ai:<uuid>` 会话，上下文连续，不占本机界面会话）
- feat: 新增 `ai` 配置（`enabled` / `port` / `timeoutSeconds`），改完立刻生效
- fix: 创建 agent 时带上默认模型路由（`agentDefaultModel.currentSelection()`）；恢复的老会话用 `agent.model.select()` 覆盖已失效的旧路由，重启 DSH 后不再出现「小铜没说话」
- fix: 会话已落盘时 `agents.create` 失败会回退 `agents.resume`
- fix: agent 回合出错时把真实原因写进 `mc-ai.log` 并回给 mod，不再静默吞成空回复

## 0.5.3 — 2026-11-07

- fix: 自更新兼容带空格的安装路径

## 0.5.2 — 2026-11-07

- docs: README 重构——顶部加 badges、一句话定义、版本行、「它解决什么问题」；末尾新增 7 条 FAQ
- chore: `package.json` 补 `author`，keywords 从 9 个补到 15 个
- chore: 新增 `CHANGELOG.md`

## 0.5.1 — 2026-11-07

- feat: 设置面板内置检查更新（npm 优先，失败回退 GitHub Releases）
- chore: 默认配置调整

## 0.5.0 — 2026-11-06

- feat: 群服互通合并窗口自适应（最近发言节奏 + 在线人数）
- chore: 死亡消息默认开、进出服消息默认关

## 0.4.1 — 2026-11-04

- chore: 声明 `engines.dsh`（宿主版本要求）

## 0.4.0 — 2026-11-04

- feat: 群服互通——游戏聊天直通 QQ 群（不经过 AI、不耗 token）

## 0.3.0 — 2026-11-02

- feat: 首个公开版本——`mc_server` 工具、权限守卫、人设注入
