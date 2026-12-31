# dsh-moongate

[![](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)

**一个 Flash 判定 + 人工兜底的 DeepSeek Harness 审批门控：确定性规则优先，不确定的操作交给你，危险操作永远不自动放行。**

`dsh-moongate` 是 [`dsh-approval-gate@0.5.0`](https://github.com/suiyideali/dsh-moongate) 的 fork，数据目录与权限预设保持不变。

> 0.9.0 起移除了确认制学习整链（会话记忆、跨会话晋升、签名毕业、自学习、语义复用、两段式判定）与执行止损观察日志；保留下来的规则全部有确定性语义。详见 [v0.9.0 release notes](docs/releases/v0.9.0.md)。
>
> 0.9.3 修复了 0.9.2 在 DSH 0.3 上面板接口全线 503、配置写坏后静默重置、快照复制会话外文件等一批问题；详见 [v0.9.3 release notes](docs/releases/v0.9.3.md)。
>
> 0.9.7 修复了 DSH 0.4.1 上「审批」tab 与自动放行提示条消失的客户端注册问题，并把 `engines.dsh` 收紧为 `>=0.3.0-0 <0.5.0-0`；详见 [v0.9.7 release notes](docs/releases/v0.9.7.md)。

## 目录

- [它做什么](#它做什么)
- [安装](#安装)
- [配置权限预设](#配置权限预设所有安装方式都需要)
- [快速开始](#快速开始)
- [判定管道](#判定管道)
- [设置页](#设置页)
- [数据与文件](#数据与文件)
- [HTTP API](#http-api)
- [安全边界](#安全边界)
- [从 0.8 升级](#从-08-升级)
- [开发与测试](#开发与测试)

## 它做什么

DSH 默认在越界时把每个操作都弹给你确认。`dsh-moongate` 取中间路线：**确定性规则 + 模型判定 + 人工兜底**。它不会替你决定删除生产库，但会让 `git status`、项目内写文件、你已信任的目录这类操作不再打断你。

| 能力 | 说明 |
| --- | --- |
| **判定管道** | `DENY 关键词 → 永久人工 → 只读快速路径 → 项目信任 → 信任目录 → 白名单规则 → Flash（SAFE / 硬类别 / 中立）→ 人工` |
| **Flash 风险判定** | 安全类操作自动放行；硬类别（删除、凭据、远程/生产、系统、批量）与中立操作转人工；超时重试 1 次后 fail-safe 转人工 |
| **只读快速路径** | 严格只读的 `git status` / `gh pr view` / `ls` / `cat` / `grep` / `sed -n` 等首次安装即放行；仅限白名单程序、无管道/重定向/命令替换、路径在本次 cwd 内，不写规则/快照 |
| **白名单规则** | 按 tool / mode / 命令模式（+目录）/ 入参路径 / 说明关键字 / 操作签名匹配；审批页每行可「记住这次操作」，立即生效。`danger-full-access` 规则只接受确定性约束（命令+目录、入参**目标路径**、签名），不接受自由文本 |
| **项目信任** | 对指定项目根目录，放行项目内 `edit`/`write` 与已识别的 test/build 命令；`push`、越界路径仍转人工 |
| **信任目录** | 配置可写根目录，理由中出现的路径落在根内时直接放行（一次性配置，零点击） |
| **永久人工** | `denyRules` 命中即转人工；审批时点「拒绝」会自动把该类操作升级为永久人工规则 |
| **DENY 关键词** | 默认 29 条高危词（`rm -rf`、`force push`、`DROP TABLE`、`credential` 等）直接转人工，可增删 |
| **Shadow 观察** | 先记录「本可自动放行」的候选但仍转人工；候选不写规则、不生成快照，观察稳定后再关闭 |
| **审计与快照** | 每次判定写 `audit.log`；自动放行记录到 `events.jsonl`；越界写操作生成快照，规则库可查看证据事件 |
| **审批仪表盘** | 审批页提供统计卡、审批分布、7 天趋势、Top 工具、按项目/目录聚合、筛选搜索与时间线 |

危险类别（删除、凭据、远程/生产、系统、批量）**永不自动放行**。

## 安装

> **首选安装方式：在 DSH 应用内安装。** 不需要命令行；Desktop 用户直接从方式一开始。
>
> 0.9.4 起**安装即用**：`auto-approve` 权限预设随插件 bundle 自带，重启 DSH 后在会话权限下拉选择「自动审批（Flash）」即可；不需要再手改 profile 的 `cordis.patch.yml`。

### 方式一：在 DSH 应用内安装（推荐，Desktop 用这个）

1. 打开侧栏的 **插件** 页面。
2. 点 **添加插件** 旁的箭头 **选择添加插件方式**，选 **安装第三方插件**（直接点 **添加插件** 也会打开同一个对话框）。
3. 在包名输入框填入：

   ```text
   github:suiyideali/dsh-moongate
   ```

4. 点 **安装**；看到安装结果后点 **立即启用**，再按提示重载/刷新。
5. **重启 DSH**（Desktop 退出后重开），在会话的权限下拉里选择 **「自动审批（Flash）」**。
   预设随 bundle 自带，无需其它配置。如果下拉里没有这一项（或设置页「初始化权限预设」卡片提示未生效），按下面「配置权限预设」的兜底步骤一键写入即可。

> 对话框也接受 npm 包名、压缩包和本地绝对路径；这里用 Git 地址，所以不需要先发布 npm。Desktop 的 `desktop` profile 由应用托管，插件管理界面就是 Desktop 的正确安装入口。

### 方式二：用 CLI 安装（仅 CLI 管理的 profile）

```sh
dsh plugin --profile <profile> add github:suiyideali/dsh-moongate
```

发布到 npm 后也可以：

```sh
dsh plugin --profile <profile> add dsh-moongate
```

### 从上游迁移（Desktop 版）

1. 备份 `~/.dsh/auto-approve/`、profile 的 `cordis.patch.yml` 和 `pnpm-workspace.yaml`。
2. 在插件管理里禁用/移除 `dsh-approval-gate`；并从 `pnpm-workspace.yaml` 删除 `'dsh-approval-gate@0.5.0': ...` 这一行 `patchedDependencies`。
3. 安装 `dsh-moongate`，重启/重载后确认 profile 里只有这一条审批插件。
4. 数据目录仍为 `~/.dsh/auto-approve/`；已有规则直接沿用，`auto-approve` 权限预设保留。

> 不要同时启用 `dsh-approval-gate` 和 `dsh-moongate`，否则两个插件会同时抢 `approval/request`。

### 方式三：给上游包打补丁

如果你在用 CLI 管理的 profile，并且已经安装了上游 `dsh-approval-gate@0.5.0`，可以只应用完整 diff（`patches/`）：

```sh
dsh plugin --profile <profile> add dsh-approval-gate@0.5.0
cp patches/dsh-approval-gate@0.5.0.patch ~/.dsh/profiles/<profile>/patches/
# 在 ~/.dsh/profiles/<profile>/pnpm-workspace.yaml 增加 patchedDependencies 映射后：
cd ~/.dsh/profiles/<profile> && pnpm install
```

> 补丁方式保留上游包名与内部 id，适合已经安装上游的人；不要和 fork 包 `dsh-moongate` 同时安装。数据目录同为 `~/.dsh/auto-approve`。

## 配置权限预设（0.9.4 起通常已随插件自带）

0.9.4 起，插件的 `cordis.patch.yml` 按 id 覆盖 `dsh-base` 的 `permission` 行，把 `auto-approve` 预设随 bundle 带进 profile。因为 `dsh-moongate` 在 `dsh.profile.bundles` 里排在 `@deepseek-ai/dsh-base` 之后（当前官方 bundle 里没有排在它后面再改 `permission` 行的），组合时在 `dsh-base` 的 `permission` 行之后写入生效（DSH 的补丁语义是整段替换 `config`，不做深合并）。**安装并重启 DSH 后，会话权限下拉就会出现「自动审批（Flash）」。**

只有下面两种情况才需要手动兜底：

- 你的 profile 自己的 `cordis.patch.yml` 里也写了 `- id: permission`（profile 层在 bundle 层之后应用，会整段覆盖 bundle 自带的预设表，且里面没有 `auto-approve`）；
- DSH 版本变更导致 `dsh-base` 的这一行改了 id / 包名，bundle 补丁没对上（DSH 日志会有 patch warning）。

此时打开 **审批 → 设置 → 初始化权限预设**，卡片会自动展开并提示未生效，点 **一键配置权限预设**（写入当前运行的 profile，重启 DSH 后生效）；已生效时卡片显示「当前已生效 ✓」，「重新检查」不会重复写 profile。也可以手动把下面这段加进 profile 的 `cordis.patch.yml`：

```yaml
- id: permission
  name: '@deepseek-ai/dsh-permission-presets'
  config:
    presets:
      read-only:
        sandbox: read-only
        approval: ask
      workspace-write:
        sandbox: workspace-write
        approval: ask
      danger-full-access:
        sandbox: danger-full-access
        approval: never
      auto-approve:
        sandbox: workspace-write
        approval: ask
        name: 自动审批（Flash）
        description: Flash 判定 + 人工兜底：安全操作自动放行，危险操作转人工。
```

重启后，会话权限下拉出现「自动审批（Flash）」。写入/重载后需要重启 DSH（Desktop 退出后重开）才会重新组合权限预设表。

### 同一 profile 出现重复实例（插件市场热挂载）

从插件市场安装/切到 dsh-moongate 时，运行时的插件组合里可能同时出现两条 `dsh-moongate`（例如 `include:dsh-moongate` 与 `include:dsh-market:mkt-dsh-moongate` 的热挂载临时行）。0.9.4 起有单实例守卫：最先加载的实例是 owner，负责审批判定与面板接口；其余实例自动退让（只在日志里留一条 warning），不会抢答同一次审批，也不会因重复注册同一路径的路由而报错。owner 退出后，下一个实例自动接管审批判定（面板路由在实例加载时注册，不随接管补注册；接管者只管审批判定）。

> 0.9.4 的 bundle 补丁带 `permission` 行覆盖（不是纯 insert），DSH 插件市场无法把它当热挂载即时重放：从市场安装/启用 0.9.4 会转为「重启 DSH 后生效」，这是预期行为，不是安装失败。

## 快速开始

1. 在会话权限下拉选择 **「自动审批（Flash）」**——只对该会话生效，其他会话不受影响。
2. 正常干活：只读命令、项目内写入、已信任目录与白名单规则直接放行；Flash 判为安全的操作自动放行；不确定与危险操作弹窗给你。
3. 需要更可控时：
   - 审批页每行 **「记住这次操作」**：`bash` 按「命令 + 工作目录」写规则，`edit`/`write` 按入参目标路径写规则（正文提到该路径不算命中）；拿不到确定性指纹时直接报错，不会写一条 0 命中的规则。已记住可 **「取消记住」**；
   - **审批 → 设置 → ⑤ 规则库**：搜索、行内编辑、启停、删除、导出、复制证据事件；
   - **审批 → 设置 → ② 白名单 / ③ 永久人工**：手工维护确定性规则；
   - 项目统计行点「信任」：把当前项目加入项目信任。

## 判定管道

```mermaid
flowchart TD
  A[approval/request] --> B{DENY 关键词}
  B -- 命中 --> H[人工]
  B -- 否 --> C{永久人工 denyRules}
  C -- 命中 --> H
  C -- 否 --> D{严格只读且 cwd 内}
  D -- 是 --> E[自动放行 readonly]
  D -- 否 --> F{项目信任 / 信任目录}
  F -- 命中 --> G[自动放行 project/trust]
  F -- 否 --> I{白名单规则}
  I -- 命中 --> J[自动放行 rule]
  I -- 否 --> K[Flash 判定]
  K -- SAFE --> L[自动放行 flash-safe]
  K -- 硬类别 / 中立 --> H
  H -- 批准 --> M[allowed-once]
  H -- 拒绝 --> N[升级为永久人工规则]
```

- **DENY 关键词**：`denyKeywords` 子串匹配理由/参数，命中即人工（可增删）。
- **永久人工**：`denyRules` 支持 tool / mode / category / 说明关键字 / 操作签名；命中直接人工，不过 Flash。
- **只读快速路径**：`readOnly` 命令且所有路径在会话 cwd 内；`cd` 越界记为 `READONLY-OUTSIDE` 转人工。
- **项目信任**：`projectTrust` 根目录内放行 `edit`/`write` 与已识别 test/build 命令；bash 需命令意图可识别、且非 push/网络等。
- **信任目录**：`trustRoots` 只认结构化目标路径——`edit`/`write` 的入参目标（realpath 后）必须全部落在同一信任根内，`bash` 的命令目录必须在根内且在会话 cwd 内；理由文本里提到根目录不算数。
- **白名单规则**：`allowRules` 支持 `tool`、`mode`、`contains`、`category`（历史规则）、`signature`（历史规则）。
- **Flash**：只返回 `SAFE` / `RISKY:<类别>`；SAFE 放行，`RISKY:deletion|credential|remote|system|bulk` 与未知类别一律人工。
- **拒绝**：人工拒绝时按操作指纹生成 `denyRules` 规则（工具 + 模式 + 类别 + 指纹），下次同类操作直接人工。

## 设置页

审批页顶部粘性子导航：初始化 / 判定管道 / ① DENY / ② 白名单 / ③ 永久人工 / ④ Flash / Shadow / ⑤ 规则库。

| 卡片 | 内容 |
| --- | --- |
| 初始化 | 一键写入 `auto-approve` 权限预设；检测当前 profile |
| 判定管道 | 展示上面的顺序，含只读、项目信任、规则、Flash 的开关与说明 |
| ① DENY | 高危关键词增删；硬类别列表 |
| ② 白名单 | 规则增删改、按 tool/mode/关键字；「记住这次操作」写入这里 |
| ③ 永久人工 | `denyRules` 增删；拒绝时自动追加的规则也在这里 |
| ④ Flash | 判定超时（毫秒）；超时重试 1 次，仍失败转人工 |
| Shadow | 观察开关：记录候选但全部转人工；候选不写规则、不生成快照 |
| ⑤ 规则库 | 白名单 / 永久人工 / 信任目录三 tab；搜索、行内编辑、启停、删除、导出 JSON、证据事件 |

## 数据与文件

全部位于 `~/.dsh/auto-approve/`：

| 文件 | 内容 |
| --- | --- |
| `allowlist.json` | 配置 + `allowRules` / `denyRules` / `denyKeywords` / `hardCategories` / `trustRoots` / `projectTrust` / `shadow` / `denyEscalate*` |
| `events.jsonl` | 审批事件（auto / escalate / manual-pending / manual-approved / manual-rejected / shadow-candidate）；超过 20MB 轮转为 `events.jsonl.<时间戳>`，保留 3 份；按需增量读取，内存最多缓存最近 20000 条，超出时 `/api/auto-approve/events` 返回 `truncated:true` |
| `audit.log` | 逐条判定审计（DENY / ALLOW / PROJECT / TRUST / READONLY / RISKY / MANUAL / OUTCOME / DENYRULE / CONFIG / FAILED / DEGRADED …）；超过 10MB 轮转为 `audit.log.<时间戳>`，保留 3 份；判定失败记 `FAILED … attempts= kind= took=` |
| `snapshots/` | 自动放行写操作的内容快照（用于回滚与证据）：只抄会话 cwd 内、非敏感（`.env`/`id_rsa`/`.ssh` 等跳过）的文件，目录 0700、文件 0600，超过 14 天自动清理 |

0.9.0 不再读写 `learning.json` / `memory.json`；旧文件可以保留，不影响运行，也可以删除。

## HTTP API

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/auto-approve/rules` | 返回 `{ warnings, degraded, degradedReason, config, predefined, setup }`；配置损坏被隔离时 `degraded:true` |
| POST | `/api/auto-approve/rules` | `{ op, kind, value }`：set / add / remove / revert；数值类支持 `judgeTimeoutMs`、`denyEscalateConsecutive`、`denyEscalateTotal`；`kind:'judgeModel'` 可指定判定模型（`{provider,model}`，`remove` 恢复默认）。规则写入受校验：`danger-full-access` 需确定性约束 |
| GET | `/api/auto-approve/events?session=…` | 会话审批事件 |
| GET | `/api/auto-approve/project-stats` | 按 cwd 聚合的审批统计 |
| GET/POST | `/api/auto-approve/setup` | 检测 / 一键写入权限预设 |

## 安全边界

- **插件接口只服务本页**：所有 `/api/auto-approve/*` 路由经过宿主准入——DSH 0.3+ 用 `connection.admit()`（Host/Origin 围栏 + 浏览器签名 cookie；0.9.5 起由 `ctx.inject` 动态注入 `connection.authentication` 的子上下文调用，避免 cordis 代理把 `this.authentication` 读取记到插件上下文上抛 `without inject` → 面板全 403），DSH 0.2 兼容 `connection.requestRejection()`；两者都不可用时回落本地 loopback 围栏（仍拒绝跨站/外域请求）。`curl` 等无凭据请求返回 401/403，准入判定抛错返回 500，绝不裸放行。规则写入因此不能被网页或本地脚本跨站伪造。

- **危险类别永不自动放行**：删除、凭据、远程/生产、系统、批量，无论 Flash 返回什么。
- **拒绝从严**：提取不到指纹时，拒绝会拦掉同类全部操作。
- **fail-safe**：Flash 超时、异常、输出无法解析都转人工。
- **Shadow 无学习副作用**：观察期不写规则、不写计数、不生成快照。
- **快照最小化**：只抄会话 cwd 内、非敏感文件，文件 0600、目录 0700，超过 14 天自动清理；会话外文件（含凭据目录）不复制。
- **配置损坏不静默重置**：`allowlist.json` 解析失败时隔离为 `allowlist.json.corrupt-<时间戳>` 并进入降级模式（自动审批全部转人工），修复配置后自动恢复；写入走临时文件 + rename，避免写坏。

## 从 0.8 升级

0.9.0 删除了确认制学习整链与执行止损观察日志：

- 配置里的 `selfLearn*`、`sessionMemory`、`promotionSessions`、`graduation*`、`twoStage`、`stage1*`、`semanticReuse`、`riskyThreshold`、`guard` 不再读取（保留在文件里也不会生效）。
- 已有 `allowRules` 里带 `category` / `signature` 的历史沉淀规则**仍然生效**（管道里的「历史沉淀规则」分支），不会因为升级被删。
- `learning.json`、`memory.json` 不再读写；历史 `guard-candidate` 事件仍可读，但不再产生新事件。
- 行为差异：人工批准不再累计、不再晋升/毕业；同类操作每次都会询问，除非你「记住这次操作」或配置规则/信任。

## 开发与测试

```sh
npm test
```

`npm test` 会做 `node --check` 并在临时 `DSH_HOME` 里跑 `scripts/smoke.mjs`（模拟 DSH ctx、真实 HTTP 路由与审批回调），覆盖 Shadow、规则命中、只读路径、项目信任、永久人工、拒绝升级与 API。

仓库内另有 `docs/releases/` 记录各版本变更，`patches/` 提供上游包的完整 diff。
