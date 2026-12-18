# Fork changes（相对上游 0.5.0）

项目名：`dsh-moongate`（致敬上游 `dsh-approval-gate`；插件内部 `NAME` 已更名，数据目录仍为 `auto-approve` 以兼容旧配置）。

基线：`dsh-approval-gate@0.5.0`（npm）→ 上游 [moon09300731/dsh-approval-gate](https://github.com/moon09300731/dsh-approval-gate)，MIT。

本 fork 主要修改 `src/index.mjs`（host）与 `client.js`（浏览器端），并维护 `scripts/smoke.mjs`、`docs/releases/`、`FORK-CHANGES.md`、`package.json`（版本号）与 README；`cordis.patch.yml` 保持上游语义。

## 1. 兼容性修复（必须）

| 改动 | 位置 | 说明 |
| --- | --- | --- |
| Flash `reasoningEffort` 降级重试 | `src/index.mjs` `callFlash` | 中转/自定义 provider 不支持 `reasoningEffort: 'off'` 时，去掉该参数重试一次；否则判定全部失败、插件退化为全人工 |
| `permissionPresets.current(session)` | `src/index.mjs` 门控 | 适配 DSH 0.2.x API（上游用 `current(session.events)` 会抛错并静默回落人工） |
| 快照按钮统计修复 | `client.js` | 「清空全部」按全局快照数启用，而不是被本会话 0 条禁用；快照栏显示本会话 + 全部会话 |
| 重复事件 id 消歧 | `src/index.mjs` remember/forget | 热重载竞态会产生重复 event id，按 tool/mode/justification 内容消歧；前端行 key 改为 `id@ts` |
| 记住状态持久化 | `client.js` + `/api/auto-approve/events` | 事件接口返回 `remembered`，按钮状态以服务端为准，切窗口不再回退 |

## 2. 功能新增

| 功能 | 说明 | 验证 |
| --- | --- | --- |
| 真实工具参数判定（A） | 订阅 `session/event` 缓存 `callId → {name, arguments}`（每会话 400 条、最多 60 会话、单条 8KB），审批时用 `req.callId` 取实际参数，脱敏（api_key/token/secret/password/authorization/cookie/Bearer）并截断 4KB 后交给 Flash | 审计出现 `INPUT ... callArgs=xxxB`；无参数时回落 justification |
| 记住 / 取消记住 | 审批行「记住这次操作」写入白名单（路径优先，无路径用整句描述精确匹配）；「取消记住」删除；规则带证据事件 id | 实测 remember → 事件 `remembered=true` → forget → 规则删除 |
| 可写根目录信任 | `trustRoots` 配置一次，范围内操作直接放行（零点击） | `TRUST` 审计，未调用 Flash |
| 会话记忆 | 本会话人工批准过的同指纹操作再次出现直接放行 | `SESSIONMEM` 审计，无弹窗 |
| 跨会话晋升 | 同一指纹在多个会话确认后沉淀全局规则；要求路径指纹、无拒绝历史、意图信号（否则需更多会话） | `PROMOTE` / `PROMOTE-SKIP` 审计 |
| 签名毕业 | 操作归一化签名（工具+模式+目录/扩展名模式），人工确认达阈值且 ≥2 会话、≥2 个不同指纹、无拒绝历史、意图信号（否则 +1 次）后自动沉淀 | `GRADUATE` / `GRADUATE-SKIP` 审计；同目录不同文件命中毕业规则 |
| 负反馈 | 拒绝或「撤销改动」→ 删除对应学习规则/记忆并升级永久人工 | `NEGATIVE` 审计 |
| 规则元数据（P1） | `source/createdAt/hitCount/lastHit/disabled`；命中累加并落盘 | 命中后 `hitCount` 增加 |
| 规则库（P2，设置⑥） | 白名单/永久人工/信任目录/毕业进度统一管理；搜索、启停、删除、导出 JSON、证据复制 | 启停：停用后走 Flash，启用后命中 |
| 规则体检 | 泛词 contains、裸 mode、过宽 trustRoots；只警告 + 一键停用，并给收窄建议 | `commit` 规则被标记并给出建议 |
| 参数透明化 | 审批事件记录实际参数（脱敏截断 600B），审批视图显示「参数：…」 | 事件 507 含实际命令 |
| 拒绝计数升级（D） | 连续 3 / 累计 20 次拒绝 → `escalate` 事件 + 审计 `ESCALATE` + 审批视图红色「需人工介入」；批准后连续计数清零；批量计数可通过 API 查看/重置 | `/api/auto-approve/counters`、`counters-reset` 已验证 |
| 两段式判定（B） | 快筛 `ALLOW/REVIEW` + 复评；`twoStage`、`stage1Provider/stage1Model` 可配；默认关闭 | 默认 Flash 快筛对 danger-full-access 一律 REVIEW（无收益）；pro/gpt 覆盖调用失败（模型路由），保持关闭 |
| 自学习（默认开） | 从 Flash 累计 SAFE 判定毕业签名（`selfLearn`、阈值/会话/规则上限可配），无需人工确认；无拒绝历史才毕业，负反馈会删除 | 阈值 3/会话 1 下实测：3 次 SAFE 后生成规则，第 4 次命中规则跳过 Flash |
| 签名宽窄闸门 | `signatureTooBroad()`：目录部分先归一化（展开 `~`、消解 `..` 与 `//`、存在时 `realpath` 解决大小写与符号链接），再按「`~` 或 `/` 为根」的深度（不足 2 层：`~/*`、`/*`、`/tmp/*`）、家目录第一层隐藏目录（`~/.docker`、`~/.cargo`、`~/.gem`、`~/.android`、`~/.terraform.d` 等）与敏感清单（`~/.ssh`、`~/.dsh`、`~/.aws`、`~/Library`、`/etc`、`/private/etc`、`/usr`、`/opt`、`/Applications`、`/var/db`、`/var/log`、他人主目录等）拦截；自学习与自动毕业两条路径都拦，避免一条规则放行整个目录并绕过硬风险类目的人工闸门 | 审计 `SELFLEARN-SKIP` / `GRADUATE-SKIP ... 签名不可学习`（按签名+原因去重）；smoke 用例：`~/xxx.txt`（深度）与 `~/.dsh/profiles/x.txt`（敏感）各 3 次 SAFE 不毕业，`~/<project>/file.txt` 仍毕业，另有 `..`/`//`/大小写/符号链接/点目录的直接单测，并驱动 `recordSignatureApproval()` 断言 `GRADUATE-SKIP` 且不生成毕业规则 |
| 测试与 CI | `npm test`（node --check + smoke）；GitHub Actions 校验补丁可应用到上游 0.5.0；新增英文 README | smoke 可本地运行；CI 需 push 后验证 |
| 设置页 UI 排序 | 卡片顺序 ①→⑥；② 去掉重复筛选；⑤ 合并学习与自动学习；⑥ 行支持换行 | 客户端刷新后生效 |

## 3. 未采用 / 已移除

- **全局门控 global**：曾实现「所有 workspace-write 会话都接管」，按用户要求整段移除，恢复按会话手动选档。
- **输入层 prompt-injection 探针**：Claude Code auto mode 的输入层防御依赖 tool 结果内容，本插件拿不到该上下文，暂不做。
- **子代理 handoff 两端判定**：DSH 的 review worker 直接 danger-full-access，没有审批层，暂不做。
- **B 两段式默认开启**：实测收益不足，默认关闭；换更强/更合适的快筛模型可再评估。

## 4. 数据文件

`$DSH_HOME/auto-approve/`：

- `allowlist.json`：规则与配置（含新增字段）
- `learning.json`：确认制学习计数与样本（0.9.0 起不再读写）
- `memory.json`：会话批准记忆的跨会话累计 + 毕业进度（0.9.0 起不再读写）
- `audit.log`：判定审计（ALLOW/TRUST/SESSIONMEM/LEARN/GRADUATE/PROMOTE/NEGATIVE/ESCALATE/GUARD/…）
- `events.jsonl`：审批事件（供审批视图，含 remembered/args 等字段）
- `snapshots/`：自动放行前文件快照

## 5. 已验证场景（摘要）

- neutral 操作人工确认 3 次 → 第 4 次指纹命中自动放行并沉淀规则
- 无路径操作：整句描述匹配的记住/取消
- 重复 event id：按内容消歧后 remember/forget 正确
- trustRoots：范围内写入不调用 Flash
- 会话记忆：批准一次后同操作再次放行
- 签名毕业：同目录不同文件命中毕业规则
- 规则库启停：停用跳过、启用命中，`hitCount` 累加
- 拒绝计数 API：查询与重置
- 参数录入：事件与审批视图显示实际命令
- v0.8.0 回归：拒绝升级（ESCALATE）、跨会话晋升（PROMOTE）、自学习上限（SELFLEARN-CAP）三条生产零触发路径由 smoke 覆盖

## 6. 注意

- 本 fork 面向 DSH 0.2.x（实测 0.2.2-rc.1）；升级 DSH 后需重新验证 API。
- 学习/裁决依赖模型判定与用户批准历史，不能替代高风险场景的人工审查。
- 发布时保留上游 LICENSE 与署名，注明 "Based on moon09300731/dsh-approval-gate v0.5.0"。

## 7. v0.8.0 零使用路径裁剪

依据生产数据（`~/.dsh/auto-approve/`，2026-09-05 → 2026-11-20，其中 7 天窗口 2026-11-13T10:17Z–2026-11-20T10:10Z）做的最小删除；判定标准为「7 天里是否改变问人/放行结果」「是否有下游消费者」「删除是否破坏旧配置」。

| 路径 | 证据 | 动作 | 兼容性风险与处理 |
| --- | --- | --- | --- |
| Shadow 建议规则链路（`aggregateShadowSuggestions`、`'shadow-suggestion'` 来源、`/api/auto-approve/shadow-suggestions`、设置页「创建规则」按钮） | 10 周 289 条 `shadow-candidate` 全部来自 2026-11-14 一天（当天临时开启 shadow）；0 条被采纳为规则；分组键含 cwd/commandPattern/category，但 289 条候选带这两个字段的是 0 条，262 条互不相同的命令被并成一组；用被删实现重放生产 `events.jsonl` 只得到 1 条建议（`contains: domain/www`，来自 justification 被误当成路径的片段），即噪音而非可用规则 | 删除聚合函数、HTTP 路由与前端候选/建议 UI（CSS、state、fetch、按钮） | 无：shadow 模式本身、`wouldPath` 记录与按项目统计保留；历史 `shadow-candidate` 事件仍被 `project-stats` 统计 |
| guard-observe 事件记录（`guard-candidate`） | 84 条记录（2026-11-18/19/20），无任何决策消费者：`aggregateProjectStats` 显式跳过、决策构成/自动率全部排除，仅记录页展示；该模式本就不改变审批结果 | 降级为显式调试开关：`observeGuardCandidate` 不再写 `events.jsonl`，只在 `audit.log` 追加 `GUARD ... repeat/total/files sig=<掩码签名>` 行；`config.guard` 开关保留 | 历史 `guard-candidate` 事件仍可读、仍被 `project-stats` 忽略；`guard` 字段与开关语义不变，`allowlist.json` 无需迁移 |
| PROMOTE（跨会话晋升）、SELFLEARN-CAP（自学习规则上限）、ESCALATE（`denyEscalate*` 拒绝升级） | 代码均可达；10 周全库审计计数 PROMOTE 0 / PROMOTE-SKIP 0 / SELFLEARN-CAP 0 / ESCALATE 0（全库 `manual-rejected` 为 0，拒绝升级没有输入） | 保留并补 `scripts/smoke.mjs` 回归：3 次拒绝触发 `escalate` 事件 + 计数 API、2 个会话确认后 `learned` 规则、自学习达上限后不再新增并写 `SELFLEARN-CAP` | 无（不删除）；测试锁定语义，防止未来重构静默失效 |

## 8. v0.9.0 确认制学习整链移除

依据 2026-11-13 → 2026-12-05 的真实审计数据（`~/.dsh/auto-approve/`）整链删除，判定标准同 0.8.0：7 天内是否改变「问人/放行」结果、是否有下游消费者、删除是否破坏旧配置。

| 路径 | 证据 | 动作 |
| --- | --- | --- |
| 自学习（`selfLearn*`）、签名宽窄闸门、`SELFLEARN-SKIP` | 历史仅 3 次 `SELFLEARN`，生成 2 条规则（11-13、11-16），11-20 `selfLearnSessions` 1→2 时被停用，两规则合计命中 1 次（11-13）；宽签名闸门此后拦下全部候选（63 条 SKIP，末次 2026-12-05，hidden-dir / too-broad / sensitive） | 删除自学习、闸门、`memory.json` 的 `selfLearn` 段与设置页入口 |
| 会话记忆、跨会话晋升、签名毕业 | `SESSIONMEM` 5 次（末次 11-11），`PROMOTE` 0，`GRADUATE` 1 次（11-11），`memory.json` 44 条签名（36/6/2），6 条 count-2 因闸门先拒后计被冻结 | 删除 `memoryStore`/`rememberApproved`/`recordSignatureApproval`/`demoteLearned` 与 `memory.json` |
| 中立计数 + 语义复用（`semanticReuse`、`riskyThreshold`） | `SEMANTIC` 0，`SIMDIFF` 2（11-11）；全库人工拒绝 0 次，计数路径没有有效输入；80/592 中立批准后同类操作仍会再问 | 删除计数、SAME/DIFFERENT 验证与 4f 学习分支；中立一律人工 |
| 两段式 / stage1 | 默认关；`STAGE1` 0（近两周），末次 11-20；快筛模型无收益 | 删除 `twoStage`、`stage1Provider/Model` 与相关提示词 |
| 执行止损观察（`guard`） | 946 条 `GUARD` 审计行，无任何下游消费者；`guard-candidate` 早已被统计排除 | 删除观察器、设置卡与 `guard` 配置 |
| 人工拒绝升级 | 0 次人工拒绝 → 保留但改为无计数：拒绝时按指纹写入 `denyRules`，下次直接人工 | 保留（简化实现） |

保留并验证：Flash 判定、硬类别、DENY 关键词、白名单/记住、`trustRoots`、`projectTrust`、`denyRules`、`denyEscalate*`、Shadow、只读快速路径、快照、审计与仪表盘。旧 `allowRules` 中带 `category`/`signature` 的规则仍走「历史沉淀规则」分支生效。

## 3. v0.9.1：接口准入、确定性规则与读取性能（2026-12-13）

| 改动 | 位置 | 说明 |
| --- | --- | --- |
| 接口准入 | `src/index.mjs` `requestAdmission` / `guardRoute` | 12 个 `/api/auto-approve/*` 路由统一过同源准入：优先复用宿主 `connection.requestRejection`（Host/Origin 围栏 + 浏览器签名 cookie），服务缺失或判定抛错时 fail-closed（503/500），不再回落手写围栏。此前 `curl POST /rules` 可无鉴权写入 `danger-full-access` 规则并整类放行；现在无凭据请求 401 |
| 规则写入收紧 | `validateRuleEdit` | `danger-full-access` 只接受确定性约束：`commandPattern`+`cwdPrefix`、入参绝对路径 + `argsContains:true`、或 `signature`；自由文本 `contains` 一律拒绝（错误提示指向按钮） |
| 失败可诊断 | `withRetry` / `judgeWithFlash` / `FAILED` 审计 | 记录 `failKind`（timeout/exception）、重试次数与耗时；审计行追加 `attempts/kind/took ms/args 长度`，用于判断 Flash 超时率 |
| 记住写入确定性规则 | `/remember`、`matchRule` | `bash` 用命令+工作目录生成 `commandPattern`/`cwdPrefix`；`edit`/`write` 用入参绝对路径生成 `contains`+`argsContains`；都拿不到时报错，不再写 0 命中规则。`matchRule` 对 `argsContains` 规则要求工具匹配 + 入参**目标路径**等于该路径（不做全文子串匹配） |
| 读取优化 | `readAllEvents`、`audit`、`client.js` | `events.jsonl` 由全量重读改为按 inode+size 增量尾部读（含半行 carry）；`audit.log` 超 10MB 轮转保留 3 份；客户端事件轮询合并并发请求，提示条降到 3s 且隐藏页暂停 |

smoke 新增：无 Host / 非 loopback Host / 跨站 / 外域 Origin 四类拒绝断言；`danger-full-access` 规则缺 tool、自由文本、非布尔 `argsContains` 被拒，命令+目录与绝对路径被接受。

## 4. v0.9.2：堵住内容触发路径与并发污染（2026-12-13）

复核 v0.9.1 后发现 `argsContains` 仍用「整个工具入参串 `includes`」匹配：文件正文/old_string 里出现被记住的路径即可命中，模型可借可控内容让 `danger-full-access` 写操作走规则放行。v0.9.2 修正如下：

| 改动 | 位置 | 说明 |
| --- | --- | --- |
| 目标路径精确匹配 | `structuredTargetPaths` / `targetPathsForMatch` / `matchRule` | 只从入参结构化路径字段（`path`/`file_path`/`files[]` 等）取目标并 realpath 归一；`argsContains` 规则改为「目标路径 === 规则路径」，正文提到路径不再命中 |
| 记住不再猜路径 | `/remember`、事件记录 | 事件记录 `targetPath`（从结构化入参解析，单目标时），`/remember` 直接使用并经 `validateRuleEdit` 校验；不再从截断 600B 的 args 正则猜最长的类路径字符串 |
| 准入 fail-closed | `connectionAdmission` | 宿主 `connection.requestRejection` 缺失返回 503、抛错返回 500，删除 loopback 回落；与宿主可信 host/绑定地址判定完全一致 |
| 有效工作目录 | approval handler | 规则匹配与事件记录使用 `cd` 后的有效 cwd（`commandCtx.cwd`），不再一律用会话 cwd |
| 事件缓存截断可见 | `readAllEvents` / `/events` / `/project-stats` | 超过 20000 条截断时返回 `truncated`/`eventsTruncated`，不静默 |
| 客户端并发 | `client.js` | `fetchEvents` 返回数组副本（提示条与审查面板互不污染）、全量排序不改原数组、inflight 15s 兜底超时 |

smoke 新增：准入 200/401/403/503（缺服务、取服务抛错）/500（判定抛错）；正文提到记住路径不命中、目标路径命中自动放行；`/remember` 用事件 `targetPath` 生成 `argsContains` 规则。

## 5. v0.9.3：DSH 0.3 准入、配置可靠性与快照收紧（2026-12-13）

v0.9.2 之后复核发现：宿主升级到 DSH 0.3 后 `connection.requestRejection` 被移除，插件 12 个面板接口会全部 503；同时配置落盘、快照与事件文件还有一批可靠性问题。v0.9.3 修正如下：

| 改动 | 位置 | 说明 |
| --- | --- | --- |
| DSH 0.3 准入 | `connectionAdmission` / `requestAdmission` | 优先 `connection.admit()`（0.3 契约：返回 `{peer}` 放行、`{rejection}` 拒绝；两者皆无视为未准入 503），其次兼容 0.2 `requestRejection()`；宿主完全没有准入 API 时回落本地 loopback 围栏（Host 必须本地、拒绝 cross-site/外域 Origin）。读取服务抛错 500，不再全线 503。每请求实时取 `connection` 服务，不再在加载时冻结可用性 |
| 配置原子写 | `saveJson` / `saveConfig` | 临时文件 + rename 写入、文件 0600；返回布尔值，所有写路径（规则增删改、记住/忘记、命中计数、撤销降级、初始化）写失败时明确报错而不是静默 `{ok:true}` |
| 配置损坏不静默重置 | `readConfigFromDisk` / `normalizeConfig` / `reloadConfig` | 解析失败时隔离为 `allowlist.json.corrupt-<时间戳>` 并进入降级模式（自动审批全部转人工，`/rules` 返回 `degraded:true` + 原因）；修复配置后自动恢复。字段级校验：数组字段类型错误回退默认、空 `denyKeywords` 回退默认、`judgeTimeoutMs`/`trustRoots`/`judgeModel` 校验，避免坏值把安全策略清零 |
| 并发写不丢更新 | `reloadConfig` / `touchRuleHit` / `/remember` / `/revert` | 写入前重读磁盘、按稳定 id 定位规则；命中计数不再用旧内存整体覆盖别人刚写入的修改；`/revert` 先重读再追加降级规则 |
| `/setup` 原子写 | `ensureAutoApprovePreset` / `writeTextAtomic` | 写 profile 的 `cordis.patch.yml` 前先备份、临时文件 + rename、回读校验，失败自动回滚；仅在 `presets:` 块内识别 `auto-approve:`，注释里出现同名字符串不再误判「已配置」 |
| DENY 看真实入参 | approval handler | DENY 判定文本 = 工具名 + 理由 + 实际工具参数 + 命令意图；理由写得温和、真实命令是 `rm -rf` 时仍会拦下（审计行带参数字节数） |
| trustRoots 收紧 | `trustHit` | 只认结构化目标路径：`edit`/`write` 的入参目标（realpath）必须全部落在同一信任根内；`bash` 的命令目录必须在根内且在会话 cwd 内；理由文本提到根目录不再放行；拒绝把 `/`、家目录、`/Users`、`/tmp` 当作信任根 |
| 快照最小化 | `saveEventSnapshots` / `cleanupExpiredSnapshots` | 只抄会话 cwd 内文件，敏感路径（`.env`/`.netrc`/`id_rsa`/`.ssh`/`.aws`/`.pem` 等）跳过；目录 0700、文件 0600；超过 14 天自动清理；快照来源改为结构化目标路径，不再从 justification 正则猜 |
| 事件文件轮转 | `rotateEventsIfNeeded` / `recordApprovalEvent` | `events.jsonl` 超过 20MB 轮转为 `events.jsonl.<时间戳>`，保留 3 份；事件 id 惰性初始化，不再在加载时全量读盘 |
| 事件缓存短读 | `readAllEvents` | 只把真正读到的字节记为已消费，并发截断/短读不再静默丢事件；截断标记在重建缓存时重置 |
| 审批只答复一次 | approval handler | `await next()` 返回后标记已答复，外层异常不再二次调用 `next()`（避免同一审批被答复两次）；人工审批通道异常按拒绝处理 |
| 被拒规则写入 | 4d 中立类别分支 | 人工拒绝升级 `denyRules` 时检查写入结果，失败不再假成功 |
| `/diff` 相对路径 | `/api/auto-approve/diff` | 相对路径按「事件发生时的 cwd」解析，不再按插件进程 cwd；事件反查复用增量缓存，不再全量 `readFileSync` |
| `/revert` 规则 | `buildRevertRule` | 只生成能命中的确定性规则（命令+目录 / 结构化路径 / 旧指纹）；拿不到约束时不再生成 `tool+mode` 裸规则（那等于整类工具永久人工） |
| `/forget` 精确反查 | `/api/auto-approve/forget` | 按记住时的规则口径（命令+cwd / 结构化路径 / 旧指纹）三路匹配，只删该事件记住的规则 |
| 判定模型可配 | `judgeModel` / `resolveModel` | `allowlist.json` 或 `/rules` 的 `kind:'judgeModel'` 可指定 Flash 判定模型；默认仍跟随会话默认模型 |
| 版本与兼容 | `package.json` `engines.dsh` | 声明支持的 DSH 版本范围 |

smoke 新增：0.3 `admit` 放行/401/403/空对象 503、0.2 `requestRejection` 兼容、无准入 API 回落 loopback；配置损坏隔离 + 降级 + 恢复；`/forget` 精确删除；`judgeModel` 设置/移除；DENY 看真实参数；trustRoots 结构化目标；快照敏感跳过 + 0600；`/revert` 不生成裸规则；事件轮转。

## 6. v0.9.4：安装即用（bundle 自带权限预设）与重复实例退让（2026-12-16）

Windows Desktop 0.3.0-rc.2 排查发现：插件装上了、但 profile 没写 `auto-approve` 权限预设，会话权限下拉里根本没有「自动审批（Flash）」，插件里 `preset !== PRESET_NAME → next()` 使整条判定链路等于没启用（审批页还是空数据）。同时插件市场热挂载会让运行时出现两条 `dsh-moongate`，两边都监听 `approval/request` 抢答。v0.9.4 修正如下：

| 改动 | 位置 | 说明 |
| --- | --- | --- |
| 预设随 bundle 自带 | `cordis.patch.yml` | 在 bundle 补丁顶部按 id 覆盖 `dsh-base` 的 `permission` 行，config 给出与 dsh-base 相同的 3 个预设 + `auto-approve`（sandbox workspace-write / approval ask / 名称「自动审批（Flash）」）。`dsh-moongate` 在 `dsh.profile.bundles` 中排在 `@deepseek-ai/dsh-base` 之后，last write wins；安装并重启 DSH 即出现在会话权限下拉，无需再手改 profile。DSH 对 config 是整段替换不做深合并，dsh-base 的 permission 行只有 `presets` 一个键，替换后预设表完整 |
| 以运行时预设表为准 | `getSetupState` / `getRulesSnapshot` / `/setup` | 新增 `inRuntime`（`permissionPresets.names` 是否含 auto-approve，null=宿主未暴露）、`inProfile`（文本）、`needsRestart`（已写 profile 但运行时未加载）；`configured` 优先运行时。bundle 自带时不再误报「未配置」，`POST /setup` 在运行时已含该预设时直接返回 `already`，不再往 profile 写重复条目；`permissionPresets.names` 缺失时回落原文本判断（兼容旧宿主/测试桩） |
| 初始化卡片引导 | `client.js` | 未生效时自动展开「初始化权限预设」卡片；文案改为「预设通常随 bundle 自带，重启后在会话权限下拉选『自动审批（Flash）』」，区分未生效 / 已写入待重启两种状态；重启提示从「dsh web」改为「DSH（Desktop 退出重开）」，并提示重启后到下拉里选择预设 |
| 重复实例退让 | `instanceRegistry` / `isPrimary` / `canServeHttp` / approval handler | 以 `globalThis[Symbol.for('dsh-moongate.active-instances')]` 按 profile 目录登记实例；第一个加载的是 owner，后续实例不注册任何 web 路由（避免 duplicate route 报错）、不抢答 `approval/request`（直接 `next()`），只留一条 warning；owner 的 `ctx.effect` 清理时出队，下一个实例自动接管审批判定 |
| 文档 | `README.md` / `README.en.md` / `docs/releases/v0.9.4.md` | 安装步骤改为「重启 DSH → 下拉选『自动审批（Flash）』」；说明 bundle 预设的生效原理与两类需要兜底的情况（profile 自带 `permission` 行覆盖、DSH 改行名）；补充重复实例守卫说明 |

smoke 新增：运行时 `names` 含 auto-approve 时 `configured=true` 且 `POST /setup` 返回 `already` 不写 profile；`inProfile=true`+`inRuntime=false` 时 `needsRestart=true`；删除 `names` 后回落文本判断；第二个实例 `apply` 不注册路由、审批请求只 `next()` 一次且不调用判定；bundle `cordis.patch.yml` 含 permission 覆盖行、4 个预设与 dsh-moongate 插入行。

## 7. v0.9.5：0.3 宿主准入改走注入上下文，修复面板「未授权的请求来源」（2026-12-18）

用户反馈 DSH Desktop 0.3.0-rc.4 上「自动放行审批」面板打不开，显示 `加载规则失败：{"ok":false,"error":"未授权的请求来源"}`。实测（插桩 + HMR 重载）拿到 guard 内部异常：`Error: cannot get property "connection.authentication" without inject`（栈顶在 `Proxy.admit` → `dsh-client-connection/lib/index.js`）。原因是 cordis 的 traceable 代理把服务方法内部对 `this.authentication` 的读取记到调用方上下文上，要求调用方注入 `connection.authentication`，而插件主 `ctx` 没有、也不能静态加（0.2 没有该服务）。v0.9.5 修正如下：

| 改动 | 位置 | 说明 |
| --- | --- | --- |
| 动态注入调用上下文 | `apply()` / `admissionContext` | `ctx.inject(['connection', 'connection.authentication'], (admitCtx) => { admissionContext = admitCtx; return () => {...} })`；`connection.admit()` 改为 `admissionContext.get('connection').admit(...)`。仅 owner 实例注册注入（重复实例不写模块级引用，避免退场时清掉 owner 的 `admissionContext`）；dispose 时清空引用；0.2 上回调不触发，不影响启动 |
| 失败回落不 500 | `connectionAdmission` | 注入未就绪/拿不到 `connection` 时返回 `{applied:false}` 走本地 loopback 围栏（0.3 webserver 自身对该路由是 `required` 鉴权）；`rejection`/`peer`/`{}`/抛错 各分支语义不变 |
| 测试复刻代理语义 | `scripts/smoke.mjs` | `ctx.get('connection')` 返回的直连对象上 `admit()` 会抛 `cannot get property "connection.authentication" without inject`，只有 `ctx.inject` 派生的子上下文拿到真实 mock；新增断言检查 `apply()` 注入了 `connection` + `connection.authentication`。旧实现会让所有 0.3 admit 契约用例变 500 |
| 文档 | `docs/releases/v0.9.5.md` / `README.md` / `README.en.md` | 根因、修复与升级说明；安全边界补一句 0.9.5 的注入调用说明 |

smoke 新增/变更：`ctx.inject` mock + `injectedAdmissionContext` 断言；重复实例（`ctx2`）带 `inject` 但断言其未被调用（`dupInjectCalls === 0`）；原有 0.3 admit（peer/401/403/throw/{}）与 0.2 requestRejection 用例在"直连会抛 without inject"的 mock 下继续通过。
