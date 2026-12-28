/**
 * dsh-approval-gate — 自动审批（多级判定）持久插件 v3
 *
 * 挂在审批瀑布（approval/request）最前：当会话权限预设为 auto-approve 时，
 * 按「DENY → 白名单 → denyRules → flash（SAFE/硬类别/中立）→ 人工裁决」管道判定越界请求。
 *
 * 设计目标：最小人工介入。人工只出现在两类场景：
 *   1. 必须人工确认：DENY 危险词、硬风险类别（deletion/credential/remote/system/bulk）
 *   2. 中立操作（neutral）：Flash 判不出 SAFE 与硬风险时一律转人工；
 *      拒绝过的操作升级为永久人工规则（denyRules），同类不再重复询问。
 *
 * v0.9.0：移除零产出的学习/观察栈（自学习、会话记忆、跨会话晋升、毕业、
 *   中立计数、语义复用、两段式判定、止损观察）；判定语义与 0.8.0 关闭这些开关时一致。
 *
 * DSH 审批触发点：命令在沙箱内被拒后，模型带 sandbox_permissions 重试，
 * 触发 approval.request，reason 固定为：
 *   `escalate sandbox to <mode>: <justification>`
 * 其中 mode 仅两级：workspace-write（写工作区，可回补）/
 * danger-full-access（任意文件/系统，危险）。
 *
 * flash 判定协议（v3）：输出 `SAFE` 或 `RISKY:<category>`
 *   category ∈ { deletion, credential, remote, system, bulk, neutral }
 *   硬类别（前五个）→ 直接转人工；neutral（中立）→ 计数放行，第 N 次转人工裁决。
 *
 * 超时/失败处理：AbortController + signal 传给 llm.stream（可取消），
 *   超时或失败重试 1 次，仍失败 → 转人工（fail-safe）。
 *
 * 数据文件（跨部署统一放到 DSH_HOME 下，node_modules 可能只读）：
 *   $DSH_HOME/auto-approve/allowlist.json  配置（denyKeywords/allowRules/denyRules/hardCategories/…）
 *   $DSH_HOME/auto-approve/audit.log       审计（追加式）
 *   $DSH_HOME/auto-approve/events.jsonl    审批事件（记录页）
 *   $DSH_HOME/auto-approve/snapshots/      自动放行前的文件快照（可撤销）
 */
import { readFileSync, writeFileSync, existsSync, appendFileSync, mkdirSync, readdirSync, statSync, rmSync, realpathSync, renameSync, openSync, readSync, closeSync, chmodSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, basename, dirname, isAbsolute, sep } from 'node:path'

const NAME = 'dsh-moongate'  // 包/仓库更名；数据目录仍为 auto-approve 以兼容上游
const DSH_HOME = process.env.DSH_HOME || join(homedir(), '.dsh')
const DATA_DIR = join(DSH_HOME, 'auto-approve')
const ALLOWLIST_PATH = join(DATA_DIR, 'allowlist.json')
const AUDIT_PATH = join(DATA_DIR, 'audit.log')
const EVENTS_PATH = join(DATA_DIR, 'events.jsonl')

// ---- 请求准入：插件路由不经过宿主 /api 传输，必须自行校验来源与浏览器会话 ----
// DSH 0.2 的 connection 暴露 requestRejection(req)；0.3 起改为 admit(request)（PeerAdmission）。
// 两者都要支持；宿主两者都没有（或读取服务抛错）时才回落到与宿主一致的 loopback-only 围栏，
// 绝不能因为缺服务就直接放行，也不能因为缺某个旧方法就把面板打成 503（0.9.2 的回归）。
const LOOPBACK_IPV4 = /^127(?:\.\d{1,3}){3}$/
function parseAuthority(value) {
  if (typeof value !== 'string' || value === '') return undefined
  try { return new URL('http://' + value) } catch { return undefined }
}
function isLoopbackAuthority(authority) {
  const name = authority.hostname
  if (name === 'localhost' || name === '[::1]') return true
  return LOOPBACK_IPV4.test(name) && name.split('.').every((part) => Number(part) <= 255)
}
let warnedConnectionFallback = false
// DSH 0.3+ 的 connection.admit() 内部会读 this.authentication；cordis 的 traceable 代理把这次读取
// 记到「调用方上下文」上，要求调用方注入 connection.authentication。用插件主上下文（inject 列表里
// 没有它）直接调 admit 会抛 `cannot get property "connection.authentication" without inject`，
// 被下面的 catch 当成 500 → 面板所有请求都变成 403「未授权的请求来源」（0.9.4 的回归）。
// 所以 apply() 里用 cordis 的动态 inject 拿一个声明了该服务的子上下文来调 admit；0.2 宿主没有
// connection.authentication 服务，回调不会触发，但也不影响插件启动。
let admissionContext = null
function connectionAdmission(api, req) {
  let connection
  try {
    connection = api && typeof api.get === 'function' ? api.get('connection') : undefined
  } catch (error) {
    // 服务读取本身失败 = 宿主异常：宁可拒绝（500），也不降级成裸放行
    console.warn(`[${NAME}] 读取 connection 服务失败，拒绝该请求`, error)
    return { applied: true, rejection: 500 }
  }
  if (!connection) return { applied: false }
  if (typeof connection.requestRejection === 'function') {
    // DSH 0.2 契约
    try {
      const rejection = connection.requestRejection(req)
      return { applied: true, rejection: typeof rejection === 'number' ? rejection : undefined }
    } catch (error) {
      console.warn(`[${NAME}] connection.requestRejection 抛出异常，拒绝该请求`, error)
      return { applied: true, rejection: 500 }
    }
  }
  if (typeof connection.admit === 'function') {
    // DSH 0.3+ 契约：admit 复用 Host/Origin 校验 + 已注册的凭据校验器（浏览器会话 cookie）。
    // 必须经动态注入过 connection.authentication 的上下文调用（见 admissionContext 注释）；
    // 注入还没就绪或拿不到 connection 时回落到宿主 webserver 自身的鉴权 + 本地 loopback 围栏。
    const caller = admissionContext
    let admitConnection
    try {
      admitConnection = caller && typeof caller.get === 'function' ? caller.get('connection') : undefined
    } catch (error) {
      console.warn(`[${NAME}] 读取注入上下文的 connection 服务失败，拒绝该请求`, error)
      return { applied: true, rejection: 500 }
    }
    if (!admitConnection || typeof admitConnection.admit !== 'function') return { applied: false }
    try {
      const admission = admitConnection.admit({
        headers: (req && req.headers) || {},
        method: req && req.method,
        url: req && req.url,
        socket: req && req.socket ? { destroyed: req.socket.destroyed === true } : undefined,
      })
      if (admission && typeof admission.rejection === 'number') return { applied: true, rejection: admission.rejection }
      if (admission && admission.peer) return { applied: true, rejection: undefined }
      // 既没有 rejection 也没有 peer：视为未准入
      return { applied: true, rejection: 503 }
    } catch (error) {
      console.warn(`[${NAME}] connection.admit 抛出异常，拒绝该请求`, error)
      return { applied: true, rejection: 500 }
    }
  }
  return { applied: false }
}
function requestAdmission(api, req) {
  const headers = (req && req.headers) || {}
  const deployment = connectionAdmission(api, req)
  if (deployment.applied) return deployment.rejection
  // 宿主没有可用的准入 API：回落本地 loopback 围栏（与宿主 --trusted-host 默认策略一致）
  if (!warnedConnectionFallback) {
    warnedConnectionFallback = true
    console.warn(`[${NAME}] connection 无准入 API，回落本地 loopback 围栏`)
  }
  const hostUrl = parseAuthority(headers.host)
  if (hostUrl === undefined || !isLoopbackAuthority(hostUrl)) return 403
  if (headers['sec-fetch-site'] === 'cross-site') return 403
  const origin = headers.origin
  if (origin !== undefined) {
    let originUrl
    try { originUrl = new URL(origin) } catch { return 403 }
    if (originUrl.host !== hostUrl.host) return 403
  }
  return undefined
}
// 所有插件路由统一经此注册：先过准入，再交给业务 handler。
function guardRoute(api, registration) {
  const handler = registration && registration.handler
  return api.webServer.register(Object.assign({}, registration, {
    handler: async (req, res) => {
      const rejection = requestAdmission(api, req)
      if (rejection !== undefined) {
        try {
          res.writeHead(rejection, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
          res.end(JSON.stringify({ ok: false, error: '未授权的请求来源' }))
        } catch { /* 连接已断开 */ }
        return
      }
      return handler(req, res)
    },
  }))
}

// ---- events.jsonl 增量读取：只读尾部新增字节，避免每次请求全量解析数 MB ----
// 事件 id 单调递增且文件只追加，因此缓存已解析事件、按 inode+size 判断是否要补读即可。
let eventsCache = { ino: -1, size: -1, events: [], carry: '' }
const EVENTS_CACHE_MAX = 20000
// 事件缓存被截断时对外暴露标记：统计/增量游标只覆盖最近 N 条，不能假装看全了
let eventsCacheTruncated = false
function readAllEvents() {
  let st
  try { st = statSync(EVENTS_PATH) } catch {
    eventsCache = { ino: -1, size: -1, events: [], carry: '' }
    return eventsCache.events
  }
  if (st.size === eventsCache.size && st.ino === eventsCache.ino) return eventsCache.events
  // 轮转/截断/被替换：整个重读
  if (st.ino !== eventsCache.ino || st.size < eventsCache.size) {
    eventsCache = { ino: st.ino, size: 0, events: [], carry: '' }
    eventsCacheTruncated = false
  }
  const start = eventsCache.size
  let chunk = ''
  let read = 0
  try {
    const fd = openSync(EVENTS_PATH, 'r')
    try {
      const len = st.size - start
      if (len > 0) {
        const buf = Buffer.allocUnsafe(len)
        while (read < len) {
          const n = readSync(fd, buf, read, len - read, start + read)
          if (n <= 0) break
          read += n
        }
        chunk = buf.subarray(0, read).toString('utf8')
      }
    } finally { closeSync(fd) }
  } catch { return eventsCache.events }
  const lines = (eventsCache.carry + chunk).split('\n')
  const carry = lines.pop() // 末尾不完整行留到下次
  const parsed = []
  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try { parsed.push(JSON.parse(trimmed)) } catch { /* 跳过坏行 */ }
  }
  let merged = eventsCache.events.concat(parsed)
  if (merged.length > EVENTS_CACHE_MAX) {
    merged = merged.slice(-EVENTS_CACHE_MAX)
    eventsCacheTruncated = true
  }
  // size 只推进到「本次真正读到的字节」：短读（并发截断/竞争）时不把未读区间标记为已消费。
  // 末尾残行由 carry 保存，下次从 size（残行之后）继续读，不会重复解析也不会丢事件。
  eventsCache = { ino: st.ino, size: Math.max(start, start + read), events: merged, carry }
  return merged
}

// 该事件是否已能被某条 allowRule 命中（供界面按钮还原「已记住」状态）。
// 复用 matchRule 的唯一判定逻辑，避免「记住」与「命中」两套规则口径漂移；
// 只考虑带确定性约束（tool/contains/commandPattern/signature）的规则，内置 mode 级默认规则不算「记住」。
function isRemembered(ev) {
  if (!ev || !ev.tool) return false
  const commandCtx = ev.commandPattern ? { pattern: String(ev.commandPattern), cwd: String(ev.cwd || '') } : null
  const targetPaths = ev.targetPath ? [String(ev.targetPath)] : []
  const candidates = (config.allowRules || []).filter((r) => r && r.disabled !== true &&
    (r.tool || r.contains || r.commandPattern || r.signature))
  return Boolean(matchRule(candidates, ev.tool, ev.mode, undefined, ev.justification, commandCtx, { targetPaths, argsText: ev.args }))
}
const SNAPSHOTS_DIR = join(DATA_DIR, 'snapshots')
// 插件运行在哪个 profile，就写到哪个 profile 的补丁层。Desktop 的 profile 是
// `desktop`，但旧代码硬编码成 `web`，导致“一键配置权限预设”写错文件、下拉框
// 永远看不到 auto-approve。
// Desktop 主进程由 Electron 启动时不会把 profile 注入环境变量，只把 profile
// 目录作为 argv 传入，所以还要从 argv 里识别 `.../profiles/<name>`。
function detectProfileDirFromArgv() {
  for (const arg of process.argv.slice(2)) {
    if (typeof arg !== 'string' || !isAbsolute(arg)) continue
    if (!arg.split(sep).includes('profiles')) continue
    try { if (existsSync(join(arg, 'package.json')) || existsSync(join(arg, 'cordis.patch.yml'))) return arg } catch {}
  }
  return null
}
function envProfileDir() {
  if (process.env.DSH_PROFILE_DIR) return process.env.DSH_PROFILE_DIR
  if (process.env.DSH_PROFILE) return join(DSH_HOME, 'profiles', process.env.DSH_PROFILE)
  return null
}
const PROFILE_DIR = envProfileDir() || detectProfileDirFromArgv() || join(DSH_HOME, 'profiles', 'web')
const PROFILE_PATCH_PATH = join(PROFILE_DIR, 'cordis.patch.yml')
const PROFILE_NAME = process.env.DSH_PROFILE || basename(PROFILE_DIR)

// 快照限制：单文件 ≤256KB、每事件 ≤5 个文件
const SNAPSHOT_MAX_BYTES = 256 * 1024
const SNAPSHOT_MAX_FILES = 5
const SNAPSHOT_TTL_MS = 14 * 24 * 60 * 60 * 1000
const SNAPSHOT_FILE_MODE = 0o600
// 命中即不落盘：凭据/密钥类文件即使被当作目标写，也不应复制进快照目录
const SENSITIVE_PATH_RE = /(^|\/)(\.env(\.[^/]+)?|\.netrc|\.npmrc|\.pypirc|credentials(\.json)?|id_(rsa|dsa|ecdsa|ed25519)(\.pub)?|.*\.(pem|key|p12|pfx|keystore))$|(^|\/)\.ssh(\/|$)|(^|\/)\.aws(\/|$)|(^|\/)\.gnupg(\/|$)/i

/** 按 cwd 聚合审批事件（只统计已落地的结果；历史无 cwd 的事件归入“未知目录”） */
function aggregateProjectStats(events) {
  const buckets = new Map()
  for (const ev of Array.isArray(events) ? events : []) {
    if (!ev || !Number.isInteger(ev.id)) continue
    const kind = String(ev.kind || '')
    if (kind === 'manual-pending') continue
    // P0 止损观察不是审批决策，不能稀释按项目的自动率
    if (kind === 'guard-candidate') continue
    const cwd = typeof ev.cwd === 'string' ? ev.cwd.trim() : ''
    const key = cwd || '\u0000unknown'
    let b = buckets.get(key)
    if (!b) {
      b = { path: cwd, name: cwd ? cwd.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || cwd : '未知目录', total: 0, auto: 0, approved: 0, rejected: 0, escalate: 0, shadow: 0, lastTs: 0 }
      buckets.set(key, b)
    }
    b.total += 1
    if (kind === 'auto' || (!kind && ev.verdict && ev.verdict !== 'manual-pending')) b.auto += 1
    else if (kind === 'manual-approved') b.approved += 1
    else if (kind === 'manual-rejected') b.rejected += 1
    else if (kind === 'escalate') b.escalate += 1
    else if (kind === 'shadow-candidate') b.shadow += 1
    const ts = Number(ev.ts) || 0
    if (ts > b.lastTs) b.lastTs = ts
  }
  const projects = Array.from(buckets.values())
    .map((b) => Object.assign({}, b, { autoRate: b.total ? Math.round((b.auto / b.total) * 100) : 0 }))
    .sort((a, b) => b.total - a.total || a.name.localeCompare(b.name))
  return { projects: projects.slice(0, 24), total: projects.reduce((n, p) => n + p.total, 0), projectCount: projects.length }
}

/** 判定文本文件（跳过二进制/图片等） */
const SNAPSHOT_BINARY_RE = /[\x00-\x08\x0e-\x1f]/
function isSnapshotText(buf) {
  if (buf.length > SNAPSHOT_MAX_BYTES) return false
  const head = buf.subarray(0, Math.min(buf.length, 8192))
  return !SNAPSHOT_BINARY_RE.test(head.toString('latin1'))
}

/** 读取文件快照（文本，限制大小）；失败返回 null */
function readSnapshotFile(absPath) {
  try {
    const buf = readFileSync(absPath)
    if (!isSnapshotText(buf)) return null
    return buf.toString('utf8')
  } catch { return null }
}

/** 快照目录安全包装：列目录 / 取大小 / 删除（失败不抛） */
function readdirSyncSafe(dir) {
  try { return readdirSync(dir) } catch { return [] }
}
function statSyncSafe(absPath) {
  try { return statSync(absPath).size } catch { return 0 }
}
function rmSyncSafe(absPath) {
  rmSync(absPath, { force: true })
}

/** 判断某个快照文件是否属于指定会话（读 JSON 的 sessionId 字段；无 sessionId 的旧快照视为不匹配，仅全量操作命中） */
function snapshotMatchesSession(absPath, sessionId) {
  if (!sessionId) return true
  try {
    const data = JSON.parse(readFileSync(absPath, 'utf8'))
    return String(data.sessionId || '') === String(sessionId)
  } catch { return false }
}

/** 解析文件路径为绝对路径（~ → home，/ → 原样，相对 → 依次尝试会话 cwd / 进程 cwd / home，取存在的） */
function resolveAbsPath(p, baseDir) {
  const s = String(p || '')
  if (s.startsWith('~')) return join(homedir(), s.slice(1))
  if (s.startsWith('/')) return s
  const candidates = [baseDir, process.cwd(), homedir()].filter((b) => typeof b === 'string' && b)
  const seen = new Set()
  for (const b of candidates) {
    const abs = join(b, s)
    if (!seen.has(abs)) {
      seen.add(abs)
      if (existsSync(abs)) return abs
    }
  }
  // 都不存在：返回第一个候选（快照保存时会因读不到而跳过，保持确定性）
  return join(candidates[0] || process.cwd(), s)
}

/** 清理过期快照（TTL）：避免 snapshots/ 无限增长 */
function cleanupExpiredSnapshots() {
  let names = []
  try { names = readdirSync(SNAPSHOTS_DIR) } catch { return }
  const now = Date.now()
  for (const name of names) {
    if (!name.endsWith('.json')) continue
    const abs = join(SNAPSHOTS_DIR, name)
    try {
      if (now - statSync(abs).mtimeMs > SNAPSHOT_TTL_MS) rmSync(abs, { force: true })
    } catch { /* 单条清理失败不影响流程 */ }
  }
}

/** 保存事件涉及文件的快照（审批时 = 改动前内容）。
 *  只接受结构化目标路径；只快照会话工作区内、非敏感的文件，且目录 0700 / 文件 0600。
 */
function saveEventSnapshots(eventId, files, baseDir, sessionId) {
  const list = files || []
  if (list.length === 0) return
  const cwdUsed = (typeof baseDir === 'string' && baseDir) ? baseDir : ''
  const realCwd = cwdUsed ? realPathForCheck(cwdUsed) : ''
  const snapshots = []
  const seen = new Set()
  for (const f of list) {
    if (snapshots.length >= SNAPSHOT_MAX_FILES) break
    const abs = resolveAbsPath(f, cwdUsed)
    if (seen.has(abs)) continue
    seen.add(abs)
    // 快照只用于「回补会话内改动」，会话外的文件（含凭据目录）一律不复制
    if (!realCwd || !isPathWithin(realPathForCheck(abs), realCwd)) continue
    if (SENSITIVE_PATH_RE.test(abs)) continue
    const content = readSnapshotFile(abs)
    if (content === null) continue
    snapshots.push({ path: abs, content, ts: new Date().toISOString() })
  }
  if (snapshots.length === 0) return
  try {
    ensureDataDir()
    mkdirSync(SNAPSHOTS_DIR, { recursive: true, mode: 0o700 })
    try { chmodSync(SNAPSHOTS_DIR, 0o700) } catch { /* 已有目录：尽力收紧 */ }
    cleanupExpiredSnapshots()
    const target = join(SNAPSHOTS_DIR, String(eventId) + '.json')
    writeFileSync(target, JSON.stringify({ eventId, sessionId: String(sessionId || ''), cwd: cwdUsed || process.cwd(), snapshots }, null, 2), { encoding: 'utf8', mode: SNAPSHOT_FILE_MODE })
    try { chmodSync(target, SNAPSHOT_FILE_MODE) } catch { /* 已存在则改权限 */ }
  } catch (error) {
    console.error(`[${NAME}] 保存快照失败`, error)
  }
}

/** 读取事件快照 */
function loadEventSnapshots(eventId) {
  try {
    const raw = readFileSync(join(SNAPSHOTS_DIR, String(eventId) + '.json'), 'utf8')
    const data = JSON.parse(raw)
    return Array.isArray(data.snapshots) ? data.snapshots : []
  } catch { return [] }
}

/** 逐行 diff：只返回变更行（add/del） */
function diffLines(before, after, contextLines) {
  const CTX = (typeof contextLines === 'number' && contextLines >= 0) ? contextLines : 5
  const a = String(before == null ? '' : before).split('\n')
  const b = String(after == null ? '' : after).split('\n')
  // 行级贪心匹配：b 中每个值的位置队列，a 按序匹配（保持顺序、近似 LCS）
  const bPos = new Map()
  for (let j = 0; j < b.length; j++) {
    if (!bPos.has(b[j])) bPos.set(b[j], [])
    bPos.get(b[j]).push(j)
  }
  const aMatch = new Array(a.length).fill(-1)
  const bUsed = new Array(b.length).fill(false)
  let limit = 0
  for (let i = 0; i < a.length; i++) {
    const q = bPos.get(a[i])
    if (!q) continue
    for (const pos of q) {
      if (pos >= limit && !bUsed[pos]) { aMatch[i] = pos; bUsed[pos] = true; limit = pos + 1; break }
    }
  }
  // 双指针生成位置交错的操作序列（same/del/add），保留原/新行号
  const ops = [] // {type:'same'|'del'|'add', aNo?, bNo?, text}
  let i = 0, j = 0
  while (i < a.length || j < b.length) {
    if (i < a.length && aMatch[i] >= 0) {
      const target = aMatch[i]
      while (j < target) { ops.push({ type: 'add', bNo: j + 1, text: b[j] }); j++ }
      ops.push({ type: 'same', aNo: i + 1, bNo: target + 1, text: a[i] })
      j = target + 1
      i++
    } else if (i < a.length) {
      ops.push({ type: 'del', aNo: i + 1, text: a[i] })
      i++
    } else {
      ops.push({ type: 'add', bNo: j + 1, text: b[j] })
      j++
    }
  }
  // 标记展示行：变更行 ±CTX 的 same 行作为上下文
  const show = new Array(ops.length).fill(false)
  for (let idx = 0; idx < ops.length; idx++) {
    if (ops[idx].type === 'same') continue
    for (let k = Math.max(0, idx - CTX); k <= Math.min(ops.length - 1, idx + CTX); k++) show[k] = true
  }
  // 聚类 hunk：连续展示行成块，块间隐藏行数记为 hiddenBefore（首块为 0，无参照前置）
  const hunks = []
  let hiddenBefore = 0
  let pending = []
  let started = false
  for (let idx = 0; idx < ops.length; idx++) {
    if (show[idx]) {
      started = true
      pending.push(ops[idx])
    } else {
      if (started && pending.length) {
        hunks.push({ hiddenBefore, lines: pending })
        pending = []
        started = false
      }
      hiddenBefore++
    }
  }
  if (pending.length && started) hunks.push({ hiddenBefore, lines: pending })
  if (hunks.length > 0) hunks[0].hiddenBefore = 0
  const added = ops.filter((o) => o.type === 'add').length
  const removed = ops.filter((o) => o.type === 'del').length
  const stats = {
    added,
    removed,
    contextLines: Math.max(a.length, b.length) - (added + removed),
  }
  return {
    hunks: hunks.map((h) => ({ hiddenBefore: h.hiddenBefore, lines: h.lines })),
    stats,
    changedLines: ops.filter((o) => o.type !== 'same').slice(0, 500),
  }
}

// auto-approve 权限预设（一键初始化时写入 cordis.patch.yml 的 permission 条目）
const AUTO_APPROVE_PRESET_YAML = `      auto-approve:
        sandbox: workspace-write
        approval: ask
        name: 自动审批（Flash）
        description: Flash 预判写入/命令是否不可回补：安全自动批准，有风险转人工审批。
`
// 无 permission 条目时追加的完整预设块
const FULL_PERMISSION_BLOCK = `
# ── 自动审批模式（dsh-approval-gate）─────────────────────────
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
`

// 自动放行事件序号（进程内递增，重启后从现有文件恢复，避免与历史重复）。
// 惰性初始化：模块加载阶段不再同步全量读取 events.jsonl（数 MB 会拖慢宿主启动）。
let eventSeq = 0
let eventSeqLoaded = false
function loadEventSeqOnce() {
  if (eventSeqLoaded) return
  eventSeqLoaded = true
  try {
    for (const ev of readAllEvents()) {
      if (Number.isInteger(ev.id) && ev.id > eventSeq) eventSeq = ev.id
    }
  } catch { /* 文件不存在：从 0 开始 */ }
}

/**
 * 记录一次审批事件（结构化，供 client 审查界面轮询展示）。
 * kind: 'auto'（自动放行）/ 'manual-pending'（转人工等待）/ 'manual-approved'（人工通过）/
 *       'manual-rejected'（人工拒绝）/ 'shadow-candidate'（Shadow 观察候选）
 * guard-candidate / learningCount 等历史字段仅存在于旧事件文件，v0.9.0 起不再产生。
 */
function recordApprovalEvent(sessionId, toolName, mode, reason, justification, verdict, opts) {
  loadEventSeqOnce()
  eventSeq += 1
  const o = opts || {}
  // 快照/展示只认结构化目标路径（工具入参的 path/file_path/files 等），绝不从 justification 文本里猜路径：
  // 否则模型自述中出现 ~/.ssh/id_rsa，宿主就会替它读取并复制到快照目录（沙箱读边界的带外绕过）。
  const baseCwd = (o.cwd ? String(o.cwd) : '') || (o.baseDir ? String(o.baseDir) : '')
  const targetArgs = o.args ? structuredTargetPaths(o.args) : []
  const ev = {
    id: eventSeq,
    ts: new Date().toISOString(),
    sessionId: String(sessionId || ''),
    tool: String(toolName || 'unknown'),
    mode: String(mode || ''),
    reason: String(reason || '').slice(0, 600),
    justification: String(justification || '').slice(0, 400),
    verdict: String(verdict || 'auto'),
    files: targetArgs.map((p) => resolveAbsPath(p, baseCwd)).slice(0, 8)
  }
  // 只读命令没有写文件，不生成改动前快照（即使 reason 里出现了路径）
  if (o.readOnly) ev.files = []
  if (o.kind) ev.kind = o.kind
  if (o.consecutive !== undefined) ev.consecutive = o.consecutive
  if (o.total !== undefined) ev.total = o.total
  if (o.args) ev.args = String(o.args).slice(0, 600)
  {
    // 结构化目标路径：供「记住」与路径规则匹配，避免从截断后的参数串里猜路径
    const targets = structuredTargetPaths(o.args)
    if (targets.length === 1) ev.targetPath = realPathForCheck(resolveAbsPath(targets[0], o.cwd ? String(o.cwd) : ''))
  }
  if (o.category) ev.category = o.category
  // cwd：审批时的会话工作目录（供按项目/目录统计；旧事件没有这个字段）
  if (o.cwd) ev.cwd = String(o.cwd).slice(0, 500)
  if (o.commandPattern) ev.commandPattern = String(o.commandPattern).slice(0, 160)
  if (o.projectRoot) ev.projectRoot = String(o.projectRoot).slice(0, 500)
  if (o.wouldPath) ev.wouldPath = String(o.wouldPath).slice(0, 80)
  // path：判定路径标识（hard-category / unknown-category / deny-rule / deny / flash-failed / neutral-confirm）
  if (o.path) ev.path = o.path
  try {
    ensureDataDir()
    rotateEventsIfNeeded()
    appendFileSync(EVENTS_PATH, JSON.stringify(ev) + '\n', 'utf8')
    // 自动放行且涉及文件 → 保存改动前快照（审批发生在写入前，此刻文件仍是旧内容）
    if (ev.kind === 'auto' && ev.files && ev.files.length > 0) {
      saveEventSnapshots(ev.id, ev.files, (o && o.baseDir) || null, sessionId)
    }
  } catch (error) {
    console.error(`[${NAME}] 记录审批事件失败`, error)
  }
  return ev
}

/** 兼容旧调用：记录自动放行事件（opts 透传给 recordApprovalEvent） */
function recordAutoAllow(sessionId, toolName, mode, reason, justification, verdict, opts) {
  return recordApprovalEvent(sessionId, toolName, mode, reason, justification, verdict, Object.assign({ kind: 'auto' }, opts || {}))
}

// 不可逆危险操作（deny 层，命中即转人工，优先级最高）
const DEFAULT_DENY_KEYWORDS = [
  'rm -rf', 'rm -fr', 'rm -r -f', 'rm --recursive --force',
  'push --force', 'force-push', 'force push', 'drop table', 'drop database',
  'mkfs', 'mkfs.ext', 'format', 'shutdown', 'reboot', 'dd of=',
  'delete from', 'truncate table', 'truncate ', 'terraform destroy', 'revoke',
  '清空数据库', '删除数据库', '格式化', 'sudo rm', 'chmod 777 /',
  'git reset --hard', 'git clean -fd', 'docker rm', 'docker system prune'
]

// 默认白名单规则：工作区写入（可回补）自动放行
const DEFAULT_ALLOW_RULES = [
  { mode: 'workspace-write', description: '工作区写入（可回补，对应 acceptEdits/workspace-write）' }
]

// 硬风险类别：flash 判 RISKY 且命中这些类别 → 直接转人工（永远人工）
const DEFAULT_HARD_CATEGORIES = ['deletion', 'credential', 'remote', 'system', 'bulk']

// ---- 规则管理 API 辅助 ----

/** 读取请求体 JSON（参考 dsh-vision-paste 的 POST 处理） */
function readBody(req, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let body = ''
    req.on('data', (chunk) => {
      body += chunk
      if (body.length > limit) { req.destroy(new Error('payload too large')); reject(new Error('payload too large')) }
    })
    req.on('error', (err) => reject(err))
    req.on('end', () => {
      try { resolve(body ? JSON.parse(body) : {}) } catch (e) { reject(e) }
    })
  })
}

/** 配置快照（供设置页展示；区分预置默认值与当前值）
 *  effectivePresetNames: 当前运行中权限预设表的预设名（permissionPresets.names）；
 *  null/undefined 表示宿主没有暴露该信息，此时回落读 profile 文件判断。 */
function getRulesSnapshot(effectivePresetNames) {
  reloadConfig()
  return {
    warnings: scanOverbroadRules(),
    degraded: configDegraded === true,
    degradedReason: configDegradedReason,
    config: {
      version: config.version || 3,
      denyKeywords: config.denyKeywords || [],
      allowRules: (config.allowRules || []).map((r) => decorateRule(r, 'allowRules')),
      denyRules: (config.denyRules || []).map((r) => decorateRule(r, 'denyRules')),
      hardCategories: config.hardCategories || [],
      judgeTimeoutMs: config.judgeTimeoutMs || 20000,
      judgeModel: judgeModelConfig(),
      trustRoots: Array.isArray(config.trustRoots) ? config.trustRoots : [],
      projectTrust: Array.isArray(config.projectTrust) ? config.projectTrust : [],
      shadow: config.shadow === true,
      denyEscalateConsecutive: config.denyEscalateConsecutive || 3,
      denyEscalateTotal: config.denyEscalateTotal || 20,
      onboarded: config.onboarded === true
    },
    predefined: {
      denyKeywords: DEFAULT_DENY_KEYWORDS,
      allowRules: DEFAULT_ALLOW_RULES,
      hardCategories: DEFAULT_HARD_CATEGORIES
    },
    setup: getSetupState(effectivePresetNames)
  }
}

/** 真正判断 presets 块里是否已有 auto-approve 条目（避免注释/正文里出现同名字符串就误判已配置） */
function presetConfigured(text) {
  const lines = String(text || '').split('\n')
  let presetsIndent = -1
  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const indent = line.length - line.trimStart().length
    if (/^presets:\s*$/.test(trimmed)) { presetsIndent = indent; continue }
    if (presetsIndent >= 0 && /^auto-approve:\s*$/.test(trimmed) && indent > presetsIndent) return true
  }
  return false
}

/** 原子写文本文件（临时文件 + rename），供 profile 补丁这类“写坏就起不来”的文件使用 */
function writeTextAtomic(path, content) {
  const tmp = `${path}.tmp-${process.pid}-${Date.now().toString(36)}`
  try {
    writeFileSync(tmp, content, 'utf8')
    renameSync(tmp, path)
    return true
  } catch (error) {
    try { rmSync(tmp, { force: true }) } catch { /* 清掉半成品 */ }
    throw error
  }
}

/** 检查权限预设是否已生效（供设置页初始化卡片）。
 *  0.9.4 起 bundle 自带 auto-approve 预设（见 cordis.patch.yml），所以“profile 文件里有没有”
 *  不再等于“当前运行环境能不能选到”：优先看 permissionPresets.names（运行时的预设表）。
 *  - inRuntime: 运行时预设表是否已有 auto-approve（null = 宿主未暴露 names）
 *  - inProfile: profile 的 cordis.patch.yml 文本里是否写了 auto-approve
 *  - configured: 用户此刻能否用到该预设（运行时优先；拿不到 names 时回落文本）
 *  - needsRestart: 文本已写入但运行时还没加载（刚点完一键初始化，待重启）
 */
function getSetupState(effectivePresetNames) {
  const inRuntime = Array.isArray(effectivePresetNames) ? effectivePresetNames.includes('auto-approve') : null
  try {
    const text = readFileSync(PROFILE_PATCH_PATH, 'utf8')
    const inProfile = presetConfigured(text)
    return {
      configured: inRuntime === null ? inProfile : inRuntime,
      inProfile,
      inRuntime,
      needsRestart: inRuntime === false && inProfile === true,
      patchPath: PROFILE_PATCH_PATH,
      profile: PROFILE_NAME
    }
  } catch (e) {
    return {
      configured: inRuntime === true,
      inProfile: false,
      inRuntime,
      needsRestart: false,
      patchPath: PROFILE_PATCH_PATH,
      profile: PROFILE_NAME,
      error: String((e && e.message) || e)
    }
  }
}

/** 一键初始化：在 cordis.patch.yml 中写入 auto-approve 权限预设（文本级操作，保留注释格式）。
 *  这个文件写坏会导致整个 profile 启动失败，因此：先备份 → 临时文件+rename → 写后回读校验。
 */
function ensureAutoApprovePreset() {
  let original = null
  try {
    original = readFileSync(PROFILE_PATCH_PATH, 'utf8')
    if (presetConfigured(original)) return { ok: true, status: 'already', needRestart: false }

    const lines = original.split('\n')
    let permIdx = -1
    for (let i = 0; i < lines.length; i++) {
      if (/^- id:\s*permission\s*$/.test(lines[i])) { permIdx = i; break }
    }

    let next
    let status
    if (permIdx === -1) {
      // 无 permission 条目：追加完整预设块
      next = original.replace(/\s*$/, '') + FULL_PERMISSION_BLOCK + AUTO_APPROVE_PRESET_YAML
      status = 'added-entry'
    } else {
      // 有 permission 条目：在其 presets 块末尾插入 auto-approve
      let presetsIdx = -1
      for (let i = permIdx; i < lines.length; i++) {
        if (/^ {4}presets:\s*$/.test(lines[i])) { presetsIdx = i; break }
        if (i > permIdx && /^- /.test(lines[i]) && !/^ {2,}- /.test(lines[i])) break // 下一个顶层条目
      }
      if (presetsIdx === -1) {
        return { ok: false, status: 'no-presets-key', needRestart: false, error: 'permission 条目缺少 presets 键，请手动添加' }
      }
      let insertAt = presetsIdx
      for (let i = presetsIdx + 1; i < lines.length; i++) {
        const line = lines[i]
        if (/^ {6}\S/.test(line) || /^ {8}\S/.test(line)) { insertAt = i; continue }
        if (/^ {0,4}\S/.test(line) && !/^ {6,}\S/.test(line)) break // 缩进 <6 的非空行 = 离开 presets 区
        if (/^\s*$/.test(line)) continue
      }
      lines.splice(insertAt + 1, 0, AUTO_APPROVE_PRESET_YAML.replace(/\n$/, ''))
      next = lines.join('\n')
      status = 'added-preset'
    }

    // 备份 + 原子写 + 回读校验（YAML 无法在此完整解析，至少确认预设结构与 presets 仍在）
    const backup = `${PROFILE_PATCH_PATH}.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`
    writeTextAtomic(backup, original)
    writeTextAtomic(PROFILE_PATCH_PATH, next)
    const written = readFileSync(PROFILE_PATCH_PATH, 'utf8')
    if (!presetConfigured(written) || !written.includes('presets:')) {
      // 校验失败：回滚到备份，避免把 profile 写坏
      writeTextAtomic(PROFILE_PATCH_PATH, original)
      return { ok: false, status: 'verify-failed', needRestart: false, error: '写入后校验失败，已回滚', backup }
    }
    return { ok: true, status, needRestart: true, backup }
  } catch (e) {
    // 任何异常：尽力把原文件写回
    if (original !== null) {
      try { writeTextAtomic(PROFILE_PATCH_PATH, original) } catch { /* 回滚失败只能报告 */ }
    }
    return { ok: false, status: 'error', needRestart: false, error: String((e && e.message) || e) }
  }
}

/** 规则修改：op=add|remove|set，kind=allowRules|denyRules|denyKeywords|hardCategories|judgeTimeoutMs */
function applyRuleOp(op, kind, value) {
  reloadConfig()

  // 数值类配置（阈值/超时）
  if (kind === 'judgeTimeoutMs' || kind === 'denyEscalateConsecutive' || kind === 'denyEscalateTotal') {
    if (op !== 'set') return { ok: false, error: `${kind} 使用 set 操作` }
    const n = Number(value)
    if (!Number.isFinite(n) || n <= 0) return { ok: false, error: '无效数值' }
    config[kind] = n
    if (!saveConfig()) return { ok: false, error: '写入配置失败（磁盘或权限）' }
    audit(`CONFIG  ${kind} → ${n}`)
    return { ok: true, set: true, value: n }
  }

  if (kind === 'onboarded') {
    if (op !== 'set') return { ok: false, error: 'onboarded 使用 set 操作' }
    config.onboarded = value === true
    if (!saveConfig()) return { ok: false, error: '写入配置失败（磁盘或权限）' }
    return { ok: true, set: true, value: config.onboarded }
  }
  if (kind === 'shadow') {
    if (op !== 'set') return { ok: false, error: 'shadow 使用 set 操作' }
    config.shadow = value === true
    if (!saveConfig()) return { ok: false, error: '写入配置失败（磁盘或权限）' }
    audit(`CONFIG  shadow → ${config.shadow}`)
    return { ok: true, set: true, value: config.shadow }
  }
  if (kind === 'judgeModel') {
    if (op === 'set') {
      const v = value && typeof value === 'object' ? value : {}
      const provider = String(v.provider || '').trim()
      const model = String(v.model || '').trim()
      if (!provider || !model) return { ok: false, error: 'judgeModel 需要 provider 与 model' }
      config.judgeModel = { provider, model }
      if (!saveConfig()) { delete config.judgeModel; return { ok: false, error: '写入配置失败（磁盘或权限）' } }
      audit(`CONFIG  judgeModel → ${provider}/${model}`)
      return { ok: true, set: true, value: config.judgeModel }
    }
    if (op === 'remove') {
      delete config.judgeModel
      if (!saveConfig()) return { ok: false, error: '写入配置失败（磁盘或权限）' }
      audit(`CONFIG  judgeModel → 默认（跟随会话默认模型）`)
      return { ok: true, set: true, value: null }
    }
    return { ok: false, error: 'judgeModel 使用 set 或 remove 操作' }
  }
  const list = config[kind]
  if (!Array.isArray(list)) return { ok: false, error: `未知规则类型: ${kind}` }

  if (op === 'set') {
    const v = value || {}
    const patch = v.rule && typeof v.rule === 'object' ? v.rule : v
    const id = String(v.id || patch.id || '')
    if (!id) return { ok: false, error: '缺少规则 id' }
    const idx = list.findIndex((r) => r && typeof r === 'object' && ruleStableId(r, kind) === id)
    if (idx < 0) return { ok: false, error: '未找到匹配的规则' }
    const previous = list[idx]
    const next = Object.assign({}, previous, patch)
    delete next.id
    for (const field of ['tool', 'mode', 'category', 'contains', 'description', 'commandPattern', 'cwdPrefix']) {
      if (patch[field] !== undefined) next[field] = String(patch[field] || '').trim()
    }
    next.hitCount = previous.hitCount || 0
    next.source = previous.source || next.source || 'user'
    next.createdAt = previous.createdAt || Date.now()
    next.updatedAt = Date.now()
    const invalid = validateRuleEdit(next, kind, previous)
    if (invalid) return { ok: false, error: invalid }
    list[idx] = next
    if (!saveConfig()) return { ok: false, error: '写入配置失败（磁盘或权限）' }
    audit(`CONFIG  ${kind} set ${id} → ${JSON.stringify(next)}`)
    return { ok: true, updated: true, id: ruleStableId(next, kind) }
  }

  if (op === 'toggle') {
    const v = value || {}
    let found = 0
    for (const r of list) {
      if (!r || typeof r !== 'object') continue
      if (r.tool !== v.tool) continue
      if ((r.mode || '') !== (v.mode || '')) continue
      if ((r.category || '') !== (v.category || '')) continue
      if (String(r.contains || '') !== String(v.contains || '')) continue
      if (v.commandPattern !== undefined && String(r.commandPattern || '') !== String(v.commandPattern || '')) continue
      if (v.cwdPrefix !== undefined && String(r.cwdPrefix || '') !== String(v.cwdPrefix || '')) continue
      if (v.signature !== undefined && r.signature !== v.signature && r.graduation !== true) continue
      r.disabled = r.disabled !== true
      found++
    }
    if (!found) return { ok: false, error: '未找到匹配的规则' }
    if (!saveConfig()) return { ok: false, error: '写入配置失败（磁盘或权限）' }
    audit(`CONFIG  ${kind} toggle count=${found}`)
    return { ok: true, toggled: true, count: found }
  }

  if (op === 'add') {
    if (kind === 'denyKeywords' || kind === 'hardCategories' || kind === 'trustRoots' || kind === 'projectTrust') {
      let str = String(value || '').trim()
      if (!str) return { ok: false, error: '值不能为空' }
      if (kind === 'projectTrust') {
        str = normalizeProjectRootPath(str)
        if (!str) return { ok: false, error: '项目信任必须是绝对路径，且不能是根目录或 home' }
        if (!list.includes(str) && list.length >= 20) return { ok: false, error: '项目信任最多 20 个根目录' }
      }
      if (!list.includes(str)) {
        list.push(str)
        audit(`CONFIG  ${kind} + ${str}`)
      }
    } else {
      if (!value || typeof value !== 'object') return { ok: false, error: '规则必须是对象' }
      const invalid = validateRuleEdit(value, kind, null)
      if (invalid) return { ok: false, error: invalid }
      const hasAny = value.tool || value.mode || value.category || value.contains || value.commandPattern
      if (!hasAny) return { ok: false, error: '规则至少需要 tool/mode/category/contains/commandPattern 之一' }
      const dup = list.some((r) => r && r.tool === value.tool && r.mode === value.mode && r.category === value.category && r.contains === value.contains && String(r.commandPattern || '') === String(value.commandPattern || '') && String(r.cwdPrefix || '') === String(value.cwdPrefix || ''))
      if (!dup) {
        if (!value.description) value.description = '用户自定义'
        if (!value.source) value.source = 'user'
        if (!value.createdAt) value.createdAt = Date.now()
        if (value.hitCount === undefined) value.hitCount = 0
        list.push(value)
        audit(`CONFIG  ${kind} + ${JSON.stringify(value)}`)
      }
    }
    if (!saveConfig()) return { ok: false, error: '写入配置失败（磁盘或权限）' }
    return { ok: true, added: true }
  }

  if (op === 'remove') {
    const before = list.length
    if (kind === 'denyKeywords' || kind === 'hardCategories' || kind === 'trustRoots' || kind === 'projectTrust') {
      let str = String(value || '').trim()
      if (kind === 'projectTrust') str = normalizeProjectRootPath(str)
      for (let i = list.length - 1; i >= 0; i--) if (String(list[i]) === str) list.splice(i, 1)
      if (list.length !== before) audit(`CONFIG  ${kind} - ${str}`)
    } else {
      const v = value || {}
      for (let i = list.length - 1; i >= 0; i--) {
        const r = list[i] || {}
        if (r.tool === v.tool && r.mode === v.mode && r.category === v.category && r.contains === v.contains && String(r.commandPattern || '') === String(v.commandPattern || '') && String(r.cwdPrefix || '') === String(v.cwdPrefix || '') && (v.signature === undefined || r.signature === v.signature)) list.splice(i, 1)
      }
      if (list.length !== before) audit(`CONFIG  ${kind} - ${JSON.stringify(v)}`)
    }
    if (list.length === before) return { ok: false, error: '未找到匹配的规则' }
    if (!saveConfig()) return { ok: false, error: '写入配置失败（磁盘或权限）' }
    return { ok: true, removed: true }
  }

  return { ok: false, error: `未知操作: ${op}` }
}

const SYSTEM_PROMPT = [
  '你是 AI 编程代理的操作风险评估器。DSH 的审批只发生在「沙箱越界」时，即命令需要比当前更宽的权限才能执行。',
  '',
  '你将收到：工具名、请求升级的目标沙箱模式、操作理由（justification）；若提供了「工具调用参数」，以参数为准。',
  '沙箱模式含义：',
  '- workspace-write：允许写当前工作区（可回补，通常安全）',
  '- danger-full-access：允许写任意文件/系统（不可回补风险高）',
  '',
  '输出规则（只输出一个词，SAFE 或 RISKY:<类别>）：',
  '- SAFE：操作不会造成不可回补后果，且不触碰敏感资源。例如：',
  '   工作区内常规读写、安装/构建、git 常规操作、可再生的临时数据、可撤销的修改、',
  '   个人目录（home）下的配置/项目文件常规编辑（可回补）',
  '- RISKY:<类别>：操作可能造成不可回补后果或触碰敏感资源，类别必须是以下之一：',
  '   deletion —— 删除/覆盖不可再生数据、rm 类危险删除',
  '   credential —— 修改/写入凭据、密钥、token、API key、授权配置',
  '   remote —— 影响远程系统/生产环境/数据库、发送消息/扣费、对外发布',
  '   system —— 系统级路径（/etc、/usr、启动项）、系统配置、shutdown/重启类',
  '   bulk —— 批量覆盖大量文件、格式化、dd 类不可回补操作',
  '   neutral —— 以上都不符合（如：工作区外普通文件的常规编辑、模型不确定但无明显硬风险）',
  '',
  '判定原则：',
  '- 优先按「工具调用参数」的实际效果判断；没有参数时才参考 justification（它是模型自述，可能不准）',
  '- 可回补、常规、不触碰敏感资源的操作 → SAFE',
  '- 工作区外写入（如 ~/.dsh、个人项目仓库）本身不构成硬风险：判断的是操作内容，不是路径位置',
  '- 拿不准、但无删除/凭据/远程/系统/批量特征的 → neutral（这是误判补偿区，系统会计数后请用户裁决）',
  '',
  '只输出一个词：SAFE 或 RISKY:<类别>。不要输出任何其他内容。'
].join('\n')

function ensureDataDir() {
  try {
    mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 })
    // 旧版本创建的目录可能是 0755；配置/事件/快照都含敏感信息，尽力收紧（失败不阻塞）
    try { chmodSync(DATA_DIR, 0o700) } catch { /* 非属主等情况忽略 */ }
  } catch { /* 目录创建失败不影响主流程 */ }
}

function loadJson(path, fallback) {
  try {
    if (!existsSync(path)) return fallback
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    console.error(`[${NAME}] 读取 ${path} 失败，用默认值`, error)
    return fallback
  }
}

/** 原子写：临时文件 + rename；返回 false 表示写盘失败（调用方必须报错，不能假装成功） */
function saveJson(path, data) {
  const tmp = `${path}.tmp-${process.pid}-${Date.now().toString(36)}`
  try {
    ensureDataDir()
    writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
    renameSync(tmp, path)
    return true
  } catch (error) {
    console.error(`[${NAME}] 写入 ${path} 失败`, error)
    try { rmSync(tmp, { force: true }) } catch { /* 清掉半成品 */ }
    return false
  }
}
function saveConfig() { return saveJson(ALLOWLIST_PATH, config) }

const AUDIT_MAX_BYTES = 10 * 1024 * 1024
const AUDIT_KEEP = 3
function rotateAuditIfNeeded() {
  try {
    if (statSync(AUDIT_PATH).size < AUDIT_MAX_BYTES) return
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    renameSync(AUDIT_PATH, `${AUDIT_PATH}.${stamp}`)
    const old = readdirSync(DATA_DIR).filter((f) => f.startsWith('audit.log.')).sort()
    for (const f of old.slice(0, Math.max(0, old.length - AUDIT_KEEP))) {
      try { rmSync(join(DATA_DIR, f), { force: true }) } catch { /* 忽略 */ }
    }
  } catch { /* 文件不存在或不可写：不阻塞审计 */ }
}
function audit(line) {
  try {
    ensureDataDir()
    rotateAuditIfNeeded()
    appendFileSync(AUDIT_PATH, `[${new Date().toISOString()}] ${line}\n`, 'utf8')
  } catch { /* 审计失败不影响主流程 */ }
}

// events.jsonl 同样只增不减：超过阈值按时间戳轮转，保留最近几个文件（缓存检测到 inode 变化会全量重读）
const EVENTS_MAX_BYTES = 20 * 1024 * 1024
const EVENTS_KEEP = 3
function rotateEventsIfNeeded() {
  let size = 0
  try { size = statSync(EVENTS_PATH).size } catch { return }
  if (size < EVENTS_MAX_BYTES) return
  try {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    renameSync(EVENTS_PATH, `${EVENTS_PATH}.${stamp}`)
    const old = readdirSync(DATA_DIR).filter((f) => f.startsWith('events.jsonl.')).sort()
    for (const f of old.slice(0, Math.max(0, old.length - EVENTS_KEEP))) {
      try { rmSync(join(DATA_DIR, f), { force: true }) } catch { /* 忽略 */ }
    }
    audit(`EVENTS  轮转 events.jsonl → events.jsonl.${stamp}`)
  } catch { /* 轮转失败不阻塞事件写入 */ }
}

// 配置字段校验：数组字段必须是数组（旧代码对 `denyKeywords: ""` / `{}` 会原样保留，
// 使 DENY 层静默失效）；空 denyKeywords 视为配置错误回退默认并告警，而不是悄悄关掉 DENY。
const ARRAY_CONFIG_FIELDS = ['denyKeywords', 'allowRules', 'denyRules', 'hardCategories', 'trustRoots', 'projectTrust']
/** 可选判定模型配置（allowlist.json 的 judgeModel）；未配置时返回 null */
function judgeModelConfig() {
  const jm = config && config.judgeModel
  if (jm && typeof jm === 'object' && typeof jm.provider === 'string' && typeof jm.model === 'string' && jm.provider && jm.model) {
    return { provider: jm.provider, model: jm.model }
  }
  return null
}

function normalizeConfig(raw) {
  const cfg = raw && typeof raw === 'object' ? raw : {}
  for (const field of ARRAY_CONFIG_FIELDS) {
    if (cfg[field] !== undefined && !Array.isArray(cfg[field])) {
      console.warn(`[${NAME}] 配置字段 ${field} 不是数组，回退默认值`)
      delete cfg[field]
    }
  }
  if (Array.isArray(cfg.denyKeywords) && cfg.denyKeywords.length === 0) {
    console.warn(`[${NAME}] denyKeywords 为空，回退默认危险词（如需清空请逐条删除而非清空数组）`)
    cfg.denyKeywords = DEFAULT_DENY_KEYWORDS.slice()
  }
  cfg.denyKeywords = (cfg.denyKeywords || DEFAULT_DENY_KEYWORDS).filter((k) => typeof k === 'string' && k.trim())
  if (cfg.denyKeywords.length === 0) cfg.denyKeywords = DEFAULT_DENY_KEYWORDS.slice()
  cfg.allowRules = (cfg.allowRules || DEFAULT_ALLOW_RULES).filter((rule) => rule && typeof rule === 'object').map((rule) => decorateRule(rule, 'allowRules'))
  cfg.denyRules = (cfg.denyRules || []).filter((rule) => rule && typeof rule === 'object')
  cfg.hardCategories = (cfg.hardCategories || DEFAULT_HARD_CATEGORIES).filter((c) => typeof c === 'string' && c)
  if (cfg.hardCategories.length === 0) cfg.hardCategories = DEFAULT_HARD_CATEGORIES.slice()
  cfg.judgeTimeoutMs = Number.isFinite(cfg.judgeTimeoutMs) && cfg.judgeTimeoutMs > 0 ? cfg.judgeTimeoutMs : 20000
  cfg.trustRoots = (Array.isArray(cfg.trustRoots) ? cfg.trustRoots : []).filter((r) => typeof r === 'string' && r.trim())
  cfg.projectTrust = Array.from(new Set((Array.isArray(cfg.projectTrust) ? cfg.projectTrust : []).map(normalizeProjectRootPath).filter(Boolean))).slice(0, 20)
  cfg.shadow = cfg.shadow === true
  cfg.denyEscalateConsecutive = Number.isFinite(cfg.denyEscalateConsecutive) && cfg.denyEscalateConsecutive > 0 ? cfg.denyEscalateConsecutive : 3
  cfg.denyEscalateTotal = Number.isFinite(cfg.denyEscalateTotal) && cfg.denyEscalateTotal > 0 ? cfg.denyEscalateTotal : 20
  cfg.onboarded = cfg.onboarded === true
  // 可选：给 Flash 判定单独指定模型（默认跟随会话默认模型）
  const jm = cfg.judgeModel
  if (jm && typeof jm === 'object' && typeof jm.provider === 'string' && typeof jm.model === 'string' && jm.provider.trim() && jm.model.trim()) {
    cfg.judgeModel = { provider: jm.provider.trim(), model: jm.model.trim() }
  } else {
    delete cfg.judgeModel
  }
  return cfg
}

function defaultConfig() {
  return normalizeConfig({
    version: 3,
    denyKeywords: DEFAULT_DENY_KEYWORDS,
    allowRules: DEFAULT_ALLOW_RULES,
    denyRules: [],
    hardCategories: DEFAULT_HARD_CATEGORIES,
    judgeTimeoutMs: 20000,
    trustRoots: [],
    projectTrust: [],
    shadow: false,
    denyEscalateConsecutive: 3,
    denyEscalateTotal: 20,
    onboarded: false,
  })
}

// 读取配置：区分「文件不存在」与「文件损坏」。损坏时隔离原文件并进入降级模式
// （自动审批全部转人工），绝不静默用默认配置覆盖，避免 denyRules/trustRoots 被清零。
function readConfigFromDisk() {
  if (!existsSync(ALLOWLIST_PATH)) return { config: null, corrupt: false }
  try {
    const parsed = JSON.parse(readFileSync(ALLOWLIST_PATH, 'utf8'))
    return { config: parsed && typeof parsed === 'object' ? parsed : null, corrupt: false }
  } catch (error) {
    return { config: null, corrupt: true, error }
  }
}
let configDegraded = false
let configDegradedReason = ''
function quarantineCorruptConfig() {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const bad = `${ALLOWLIST_PATH}.corrupt-${stamp}`
  try {
    renameSync(ALLOWLIST_PATH, bad)
    console.error(`[${NAME}] allowlist.json 损坏，已隔离到 ${bad}；自动审批降级为全人工`)
    audit(`CONFIG 损坏，隔离 ${bad}，自动审批降级为人工`)
  } catch (error) {
    console.error(`[${NAME}] 隔离损坏配置失败`, error)
  }
}

let config
{
  const init = readConfigFromDisk()
  if (init.corrupt) {
    configDegraded = true
    configDegradedReason = 'allowlist.json 解析失败（已隔离）'
    quarantineCorruptConfig()
    config = defaultConfig()
  } else if (!init.config) {
    config = defaultConfig()
    if (!saveJson(ALLOWLIST_PATH, config)) console.error(`[${NAME}] 初始化配置写入失败，本次运行使用默认配置（不会自动放行）`)
  } else {
    config = normalizeConfig(init.config)
    if (config.version !== 3) { config.version = 3; saveJson(ALLOWLIST_PATH, config) }
  }
}

// 热更新：每次审批前重新读盘 allowlist.json（小文件、审批频率低，无性能问题），
// 使手动修改配置无需重启即可生效；文件损坏时保持降级状态，不覆盖盘上文件。
function reloadConfig() {
  const disk = readConfigFromDisk()
  if (disk.corrupt) {
    if (!configDegraded) {
      configDegraded = true
      configDegradedReason = 'allowlist.json 解析失败（已隔离）'
      quarantineCorruptConfig()
    }
    return
  }
  if (!disk.config) return
  config = normalizeConfig(disk.config)
  if (configDegraded) {
    configDegraded = false
    configDegradedReason = ''
    audit('CONFIG 配置恢复正常，自动审批解除降级')
  }
}

// 按 id 找审批事件；id 可能因热重载竞态重复，允许用 tool/mode/justification 精确消歧
function findApprovalEvent(eventId, body) {
  let fallback = null
  try {
    for (const ev of readAllEvents()) {
      if (Number(ev.id) !== eventId) continue
      if (!fallback) fallback = ev
      if (body && typeof body.justification === 'string') {
        const j = String(ev.justification || ev.reason || '')
        if (j === body.justification && (!body.tool || String(ev.tool || '') === String(body.tool))) return ev
      }
    }
  } catch { /* 读取失败 */ }
  return fallback
}
// ---- 拒绝计数与升级（deny-and-continue）：连续 3 次或累计 20 次拒绝 → 提示人工介入 ----
const rejectCounters = new Map() // sessionId -> { consecutive, total }
function recordOutcome(sid, tool, mode, reason, justification, category, outcome, cwd) {
  if (!sid) return
  let c = rejectCounters.get(sid)
  if (!c) { c = { consecutive: 0, total: 0 }; rejectCounters.set(sid, c) }
  if (outcome === 'allowed-once') { c.consecutive = 0; return }
  if (outcome !== 'rejected') return
  c.consecutive += 1
  c.total += 1
  const limitC = config.denyEscalateConsecutive || 3
  const limitT = config.denyEscalateTotal || 20
  if (c.consecutive === limitC || c.total === limitT) {
    recordApprovalEvent(sid, tool, mode, reason, justification, 'escalated', {
      kind: 'escalate', category: category || '', path: 'escalate', consecutive: c.consecutive, total: c.total, cwd: cwd || '',
    })
    audit(`ESCALATE ${sid} tool=${tool} consecutive=${c.consecutive} total=${c.total} → 建议人工介入`)
  }
  if (rejectCounters.size > 100) { const first = rejectCounters.keys().next().value; rejectCounters.delete(first) }
}
// 构造学习/拒绝规则：命令意图优先用 commandPattern + cwdPrefix，旧路径指纹用 contains。
function buildRule(tool, mode, category, fp, cmd, description, source) {
  const rule = { tool, category }
  if (mode) rule.mode = mode
  if (cmd && cmd.eligible) {
    rule.commandPattern = cmd.pattern
    rule.cwdPrefix = cmd.cwd
  } else if (fp) {
    rule.contains = fp
  }
  if (description) rule.description = description
  if (source) rule.source = source
  rule.createdAt = Date.now()
  rule.hitCount = 0
  return rule
}
// /revert 的「撤销即降级为永久人工」规则：只生成能稳定命中的确定性规则；
// 拿不到命令意图/结构化路径时返回 null（旧实现会退化成 tool+mode 裸规则，等于整类工具永久人工）。
function buildRevertRule(event) {
  const rule = { tool: String(event.tool || '') }
  if (!rule.tool) return null
  if (event.mode) rule.mode = String(event.mode)
  const cmd = String(event.commandPattern || '')
  const cwd = String(event.cwd || '')
  if (cmd && cwd) { rule.commandPattern = cmd; rule.cwdPrefix = cwd; return rule }
  const target = String(event.targetPath || '')
  if (target.startsWith('/')) { rule.contains = target; rule.argsContains = true; return rule }
  const fp = extractOperationFingerprint(event.justification || event.reason || '')
  if (fp) { rule.contains = fp; return rule }
  return null
}
function sameRule(a, b) {
  if (!a || !b) return false
  return String(a.tool || '') === String(b.tool || '') &&
    String(a.mode || '') === String(b.mode || '') &&
    String(a.category || '') === String(b.category || '') &&
    String(a.contains || '') === String(b.contains || '') &&
    String(a.commandPattern || '') === String(b.commandPattern || '') &&
    String(a.cwdPrefix || '') === String(b.cwdPrefix || '') &&
    String(a.signature || '') === String(b.signature || '')
}
function hasRule(list, rule) {
  return (list || []).some((r) => sameRule(r, rule))
}

// 信任目录：必须能从「真实工具入参」确认目标落在信任目录内才放行。
// justification 是模型自述、可被任意构造，绝不能单独作为信任放行的依据（0.9.2 之前只看它）。
//   edit/write → 入参里的结构化目标路径（realpath 归一）必须全部落在同一 root 内；
//   bash       → 必须是已识别的安全命令意图，且生效 cwd 落在 root 内、不能借 cd 跳出会话工作区。
function trustHit(toolName, justification, argsText, commandCtx, sessionCwd) {
  const roots = (Array.isArray(config.trustRoots) ? config.trustRoots : [])
    .map((r) => String(r || '').trim()).filter(Boolean)
  if (roots.length === 0) return null
  const home = homedir()
  const usable = roots.filter((r) => {
    const abs = realPathForCheck(resolveAbsPath(r, ''))
    return abs && abs !== '/' && abs !== home && abs !== '/Users' && abs !== '/tmp'
  })
  if (usable.length === 0) return null

  if (toolName === 'bash') {
    if (!commandCtx || !commandCtx.cwd) return null
    const realCwd = realPathForCheck(commandCtx.cwd)
    // cd 跳出会话工作区的命令不在信任范围内
    if (sessionCwd && !isPathWithin(realCwd, realPathForCheck(sessionCwd))) return null
    for (const root of usable) {
      if (isPathWithin(realCwd, realPathForCheck(resolveAbsPath(root, '')))) return root
    }
    return null
  }

  const paths = structuredTargetPaths(argsText)
  if (paths.length === 0) return null
  const realTargets = targetPathsForMatch(argsText, sessionCwd || '')
  if (realTargets.length === 0) return null
  for (const root of usable) {
    const realRoot = realPathForCheck(resolveAbsPath(root, ''))
    if (realTargets.every((p) => isPathWithin(p, realRoot))) return root
  }
  return null
}

// 项目信任：只对显式添加的项目根目录放行 edit/write 和已识别的 test/build 命令；
// push、网络、删除等没有 commandCtx 的操作仍然转人工。
function normalizeProjectRootPath(raw) {
  const s = String(raw || '').trim()
  if (!s) return ''
  const abs = resolveAbsPath(s, '')
  if (!abs || !abs.startsWith('/') || abs === '/' || abs === homedir()) return ''
  return abs.replace(/\/+$/, '') || ''
}

function pathsFromToolArgs(argsText) {
  const out = []
  const obj = parseToolArgs(argsText)
  const add = (v) => {
    if (typeof v !== 'string') return
    const t = v.trim()
    if (t) out.push(t)
  }
  if (obj && typeof obj === 'object') {
    for (const key of ['path', 'file_path', 'filePath', 'target', 'file']) add(obj[key])
    if (Array.isArray(obj.files)) for (const f of obj.files) {
      if (typeof f === 'string') add(f)
      else if (f && typeof f === 'object') add(f.path || f.file_path)
    }
  }
  if (out.length) return out
  const text = String(argsText || '')
  for (const m of text.matchAll(/(?:~\/|\/)[\w@.\/-]+/g)) add(m[0])
  return out
}

function projectTrustHit(toolName, justification, argsText, commandCtx, sessionCwd) {
  const roots = (Array.isArray(config.projectTrust) ? config.projectTrust : [])
    .map(normalizeProjectRootPath).filter(Boolean)
  if (roots.length === 0) return null
  if (toolName === 'bash') {
    if (!commandCtx || !commandCtx.eligible || !commandCtx.trustedBuild || !commandCtx.cwd) return null
    const realCwd = realPathForCheck(commandCtx.cwd)
    for (const root of roots) if (isPathWithin(realCwd, realPathForCheck(root))) return root
    return null
  }
  if (toolName !== 'edit' && toolName !== 'write') return null
  const paths = pathsFromToolArgs(argsText)
  if (paths.length === 0) return null
  for (const root of roots) {
    const realRoot = realPathForCheck(root)
    if (paths.every((p) => isPathWithin(realPathForCheck(resolveAbsPath(p, sessionCwd)), realRoot))) return root
  }
  return null
}

function looksDeny(text) {
  const lower = String(text || '').toLowerCase()
  const keywords = config.denyKeywords || DEFAULT_DENY_KEYWORDS
  return keywords.some((keyword) => lower.includes(String(keyword).toLowerCase()))
}

// reason 格式：`escalate sandbox to <mode>: <justification>`
function parseReason(reason) {
  const m = String(reason || '').match(/escalate\s+sandbox\s+to\s+([^\s:]+):?\s*([\s\S]*)/i)
  if (m) return { mode: m[1], justification: (m[2] || '').trim() }
  return { mode: '', justification: String(reason || '') }
}

// ---- 命令意图（P0）：从真实 bash 参数提取「程序 + 子命令」，按 cwd 限定 ----
// 只对白名单里的只读/例行命令生成可学习意图；其余命令返回 null，继续走原有
// Flash / 人工路径，避免把 npm publish、rm、curl 之类误当成 npm test。
const SAFE_GIT_SUBS = new Set(['status', 'diff', 'log', 'show', 'branch', 'remote', 'rev-parse', 'ls-files', 'blame', 'grep', 'stash', 'tag', 'worktree'])
const SAFE_GH_GROUPS = new Map([
  ['pr', new Set(['view', 'list', 'checks', 'diff', 'status'])],
  ['issue', new Set(['view', 'list', 'status'])],
  ['repo', new Set(['view'])],
  ['run', new Set(['view', 'list'])],
])
const SAFE_PM_SCRIPTS = new Set(['test', 'build', 'lint', 'typecheck', 'check', 'format:check', 'test:unit', 'test:integration'])
// 只读命令白名单：仅用于“零点击快速路径”，不做学习沉淀。
// 这些命令要么只读文件，要么只查询系统状态；路径必须落在本次命令的 cwd 内。
const READ_ONLY_PROGRAMS = new Set([
  'ls', 'pwd', 'echo', 'printf', 'cat', 'head', 'tail', 'wc', 'grep', 'rg',
  'sed', 'stat', 'file', 'du', 'df', 'ps', 'date', 'which', 'type', 'sort', 'jq'
])

function shellTokens(text) {
  const out = []
  let cur = ''
  let quote = ''
  let escaped = false
  for (const ch of String(text || '')) {
    if (escaped) { cur += ch; escaped = false; continue }
    if (ch === '\\' && quote !== "'") { escaped = true; continue }
    if (quote) {
      if (ch === quote) quote = ''
      else cur += ch
      continue
    }
    if (ch === '"' || ch === "'") { quote = ch; continue }
    if (/\s/.test(ch)) {
      if (cur) { out.push(cur); cur = '' }
      continue
    }
    cur += ch
  }
  if (escaped || quote) return null
  if (cur) out.push(cur)
  return out
}

function parseToolArgs(text) {
  try {
    const obj = JSON.parse(String(text || ''))
    return obj && typeof obj === 'object' ? obj : null
  } catch { return null }
}

// 结构化目标路径：只读入参里 path/file_path 等字段，绝不从正文/内容里猜路径。
function structuredTargetPaths(argsText) {
  const obj = parseToolArgs(argsText)
  const out = []
  if (!obj || typeof obj !== 'object') return out
  for (const key of ['path', 'file_path', 'filePath', 'target', 'file', 'notebook_path']) {
    const v = obj[key]
    if (typeof v === 'string' && v.trim()) out.push(v.trim())
  }
  if (Array.isArray(obj.files)) {
    for (const f of obj.files) {
      if (typeof f === 'string' && f.trim()) out.push(f.trim())
      else if (f && typeof f === 'object') {
        const v = f.path || f.file_path
        if (typeof v === 'string' && v.trim()) out.push(v.trim())
      }
    }
  }
  return out
}
// 规则匹配用的目标路径（绝对、realpath 归一）；没有结构化路径时为空数组。
function targetPathsForMatch(argsText, sessionCwd) {
  return structuredTargetPaths(argsText)
    .map((p) => realPathForCheck(resolveAbsPath(p, sessionCwd || '')))
    .filter(Boolean)
}

function realPathForCheck(p) {
  const abs = String(p || '')
  if (!abs) return abs
  // 解析最长的“已存在祖先”，再把不存在的剩余路径段拼回去。
  // 这样 /var → /private/var 这类软链 cwd 下的不存在参数不会被词法路径误判。
  let cur = abs
  const tail = []
  while (true) {
    try {
      const real = realpathSync(cur)
      return tail.length ? join(real, ...tail) : real
    } catch {}
    const parent = dirname(cur)
    if (parent === cur) return abs
    tail.unshift(basename(cur))
    cur = parent
  }
}

function isPathWithin(cwd, prefix) {
  const a = String(cwd || '').replace(/\/+$/, '') || '/'
  const b = String(prefix || '').replace(/\/+$/, '') || '/'
  if (!a || !b) return false
  return a === b || a.startsWith(b === '/' ? '/' : b + '/')
}

// 只读命令的路径必须全部落在命令 cwd 内；`~`、绝对路径和 `../` 越界一律不放行。
// 注意：这里只做保守检查，命中不确定的参数就返回 false（宁可多问一次）。
function localReadOnlyArgsWithin(rest, cwdScope) {
  const realCwd = realPathForCheck(cwdScope)
  for (let token of rest) {
    if (!token) continue
    if (token.startsWith('-')) {
      const eq = token.indexOf('=')
      if (eq < 0) continue
      token = token.slice(eq + 1)
      if (!token) continue
    }
    // `..` / `../x` 即使没有绝对路径也越界
    if (token === '..' || token.startsWith('../')) return false
    // 所有位置参数都按路径做真实路径检查（宁可多问，也不让软链读出 cwd 外内容）
    const abs = resolveAbsPath(token, cwdScope)
    if (!isPathWithin(realPathForCheck(abs), realCwd)) return false
  }
  return true
}

/**
 * 从真实 bash 参数提取可学习命令意图。
 * 返回 { eligible, pattern, cwd, program }；不安全的命令返回 null。
 * 只支持单条简单命令（或 `cd dir && cmd`）；管道、重定向、命令替换一律不学习。
 */
function commandIntent(toolName, argsText, sessionCwd) {
  if (toolName !== 'bash') return null
  const args = parseToolArgs(argsText)
  if (!args || typeof args.command !== 'string') return null
  let text = args.command.trim()
  if (!text || text.length > 2000 || /[\r\n]/.test(text)) return null
  let cwd = String(sessionCwd || '').trim()
  // `cd dir && cmd` 允许；cd 后的目录作为本次命令的 cwd 作用域
  const cd = text.match(/^cd\s+(?:"([^"]+)"|'([^']+)'|([^\s;&|]+))\s*&&\s*([\s\S]+)$/)
  if (cd) {
    const dir = cd[1] || cd[2] || cd[3]
    if (!dir) return null
    cwd = resolveAbsPath(dir, cwd)
    text = cd[4].trim()
  }
  if (!cwd) return null
  // 多命令 / 管道 / 重定向 / 命令替换 / 变量展开：不自动学习。
  // `$` 还会让路径检查失真（如 "$HOME/.ssh"），只读快速路径也一并拒绝。
  if (/[;&|><`]/.test(text) || /\$/.test(text)) return null
  const tokens = shellTokens(text)
  if (!tokens || tokens.length === 0) return null
  // 前置环境变量赋值（FOO=bar cmd）会让工具读取任意配置/执行器；不进入快速路径/学习。
  if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0])) return null
  const program = String(tokens[0]).split('/').pop().toLowerCase()
  if (!/^[a-z0-9_.+-]+$/.test(program)) return null
  const rest = tokens.slice(1)
  const flags = rest.filter((t) => t.startsWith('-'))
  const hasFlag = (re) => flags.some((f) => re.test(f))
  const shortHas = (letters) => flags.some((f) => /^-[^-]/.test(f) && f.slice(1).split('').some((ch) => letters.includes(ch)))
  const longPrefix = (names) => flags.some((f) => {
    const name = String(f).split('=')[0]
    return name.length > 2 && name.startsWith('--') && names.some((n) => n.startsWith(name))
  })
  // 任何可能把输出写到文件 / 执行外部程序的旗标都不学习
  if (hasFlag(/^(?:-o|--output(?:=.*)?|--ext-diff|--textconv|--write|--pre(?:=.*)?)$/)) return null
  const cwdScope = cwd.replace(/\/+$/, '') || '/'
  const readOnlyCwdSafe = isPathWithin(realPathForCheck(cwdScope), realPathForCheck(String(sessionCwd || '').trim()))

  if (program === 'git') {
    const sub = String(rest[0] || '').toLowerCase()
    if (!SAFE_GIT_SUBS.has(sub)) return null
    // -C / --git-dir / --work-tree 会把操作指向 cwd 之外；--no-index 可读任意文件。
    if (hasFlag(/^(?:-C|--git-dir|--work-tree|--no-index)(?:=.*)?$/)) return null
    if (['branch', 'tag'].includes(sub) && (hasFlag(/^(?:-[dDmMf]|-u)$/) ||
        longPrefix(['--delete', '--move', '--force', '--edit', '--set-upstream-to', '--unset-upstream', '--edit-description']))) return null
    // `git branch <name>` 会创建分支；只允许纯列表/查询参数（不接收任何位置参数）
    if (sub === 'branch' && rest.length > 1 && rest.slice(1).some((t) => !t.startsWith('-'))) return null
    if (sub === 'remote') {
      const remoteSub = String(rest[1] || '').toLowerCase()
      if (remoteSub && remoteSub !== '-v' && !['show', 'get-url'].includes(remoteSub)) return null
    }
    if (sub === 'grep' && (shortHas('O') || shortHas('f') || longPrefix(['--open-files-in-pager', '--file']))) return null
    // blame 的 --contents / --ignore-revs-file / -S 会读取 cwd 外文件。
    if (sub === 'blame' && (shortHas('S') || longPrefix(['--contents', '--ignore-revs-file']))) return null
    // ls-files 的 -X / --exclude-from 会读取 cwd 外文件。
    if (sub === 'ls-files' && (shortHas('X') || longPrefix(['--exclude-from']))) return null
    if (sub === 'stash' && !['list', 'show'].includes(String(rest[1] || '').toLowerCase())) return null
    if (sub === 'worktree' && String(rest[1] || '').toLowerCase() !== 'list') return null
    if (sub === 'tag' && rest.length > 1 && !hasFlag(/^(?:-l|--list)$/)) return null
    if (!readOnlyCwdSafe) return null
    return { eligible: true, readOnly: true, pattern: `git ${sub}`, cwd: cwdScope, program: 'git' }
  }

  if (program === 'gh') {
    const group = String(rest[0] || '').toLowerCase()
    const sub = String(rest[1] || '').toLowerCase()
    const allowed = SAFE_GH_GROUPS.get(group)
    if (!allowed || !allowed.has(sub)) return null
    if (group === 'pr' && sub === 'status') return null // 旧版 gh，避免不确定行为
    if (!readOnlyCwdSafe) return null
    return { eligible: true, readOnly: true, pattern: `gh ${group} ${sub}`, cwd: cwdScope, program: 'gh' }
  }

  if (program === 'go') {
    const sub = String(rest[0] || '').toLowerCase()
    if (!['test', 'build', 'vet'].includes(sub)) return null
    if (hasFlag(/^(?:-o|--output|-exec|--exec|-toolexec|--toolexec|-C|--dir|--overlay|-vettool)(?:=.*)?$/) ||
        flags.some((f) => /^(?:--?vettool|--?overlay)(?:=.*)?$/.test(f))) return null
    for (const token of rest) {
      if (token === '..' || token.startsWith('../')) return null
      if (token.startsWith('/') && !isPathWithin(token, cwdScope)) return null
    }
    return { eligible: true, readOnly: false, trustedBuild: true, pattern: `go ${sub}`, cwd: cwdScope, program: 'go' }
  }

  if (['npm', 'pnpm', 'yarn', 'bun'].includes(program)) {
    // --prefix/-C/--dir/--workspace 会把执行目录指到根外，项目信任下也不放行。
    if (hasFlag(/^(?:--prefix|-C|--dir|--workspace|-w|--filter)(?:=.*)?$/)) return null
    const sub = String(rest[0] || '').toLowerCase()
    if (sub === 'test') return { eligible: true, readOnly: false, trustedBuild: true, pattern: `${program} test`, cwd: cwdScope, program }
    if (sub === 'run') {
      const script = String(rest[1] || '').toLowerCase()
      if (!SAFE_PM_SCRIPTS.has(script)) return null
      const trustedBuild = ['test', 'build'].includes(script)
      return { eligible: true, readOnly: false, trustedBuild, pattern: `${program} run ${script}`, cwd: cwdScope, program }
    }
    // pnpm/yarn 允许直接写脚本名（pnpm lint）
    if (['pnpm', 'yarn'].includes(program) && SAFE_PM_SCRIPTS.has(sub)) {
      return { eligible: true, readOnly: false, trustedBuild: ['test', 'build'].includes(sub), pattern: `${program} ${sub}`, cwd: cwdScope, program }
    }
    return null
  }

  // 本地只读命令：仅允许确定不会写文件的程序/参数，且路径必须在 cwd 内。
  if (READ_ONLY_PROGRAMS.has(program)) {
    if (program === 'sed') {
      if (!hasFlag(/^-(?:n|quiet|silent)/)) return null
      if (longPrefix(['--in-place', '--expression', '--file'])) return null
      if (shortHas('f')) return null
      // 组合短旗标：-ni / -ni.bak / -i 都含 i，拒绝原地写。
      if (flags.some((f) => /^-[^-]/.test(f) && f.slice(1).includes('i'))) return null
      for (const t of rest) {
        let script = ''
        if (t.startsWith('--expression=')) script = t.slice('--expression='.length)
        else if (/^-e./.test(t)) script = t.slice(2)
        if (script && /[we]/.test(script)) return null
      }
      const script = rest.find((t) => !t.startsWith('-'))
      if (script && /[we]/.test(script)) return null
    }
    if (program === 'sort' && (shortHas('o') || shortHas('T') || longPrefix(['--output', '--compress-program', '--temporary-directory']))) return null
    if (['grep', 'rg'].includes(program) && (shortHas('f') || longPrefix(['--file']))) return null
    if (!readOnlyCwdSafe) return null
    if (!localReadOnlyArgsWithin(rest, cwdScope)) return null
    return { eligible: true, readOnly: true, pattern: `${program} read`, cwd: cwdScope, program }
  }

  return null
}

// 规则匹配：tool / mode / category / contains / commandPattern / cwdPrefix 均满足（缺省表示任意）
// 操作签名：工具 + 模式 + 归一化路径模式（目录 + 扩展名），用于泛化「同类但指纹不同」的操作
function signaturePaths(text) {
  const s = String(text || '')
  const out = new Set()
  for (const m of s.matchAll(/(?:~\/|\/)[\w@.\/-]+/g)) {
    const raw = m[0].replace(/[，。；、,.;:：\s]+$/g, '')
    if (!raw || raw.length < 4) continue
    const abs = resolveAbsPath(raw, '')
    let p = abs
    const home = homedir()
    if (p === home || p.startsWith(home + '/')) p = '~' + p.slice(home.length)
    const slash = p.lastIndexOf('/')
    const dir = slash > 0 ? p.slice(0, slash) : p
    const base = slash >= 0 ? p.slice(slash + 1) : p
    const dot = base.lastIndexOf('.')
    const ext = dot > 0 ? base.slice(dot) : ''
    out.add(dir + '/*' + ext)
  }
  return Array.from(out).sort()
}
function opSignature(toolName, mode, justification) {
  const patterns = signaturePaths(justification)
  if (patterns.length === 0) return null
  return `${toolName}|${mode || 'none'}|${patterns.join(',')}`
}
function matchRule(rules, toolName, mode, category, justification, commandCtx, opts) {
  const list = rules || []
  const j = String(justification || '').toLowerCase()
  const targets = ((opts && opts.targetPaths) || []).map((p) => String(p || '').toLowerCase())
  for (const rule of list) {
    if (rule.disabled === true) continue
    if (rule.tool && rule.tool !== toolName) continue
    if (rule.mode && rule.mode !== mode) continue
    if ((!opts || opts.ignoreCategory !== true) && rule.category && rule.category !== category) continue
    // 命令规则必须命中本次真实命令意图；没有上下文（旧调用/非 bash）不匹配，避免放宽
    if (rule.commandPattern) {
      if (!commandCtx || rule.commandPattern !== commandCtx.pattern) continue
    }
    if (rule.cwdPrefix) {
      if (!commandCtx || !isPathWithin(commandCtx.cwd, rule.cwdPrefix)) continue
    }
    if (rule.signature && rule.signature !== opSignature(toolName, mode, justification)) continue
    if (rule.contains) {
      const needle = String(rule.contains).toLowerCase()
      if (rule.argsContains === true) {
        // 记住的文件路径规则：只认入参里的目标路径（精确相等），不认描述/正文出现该路径
        if (!targets.includes(needle)) continue
      } else if (!j.includes(needle)) continue
    }
    return rule
  }
  return null
}

// 工具参数脱敏 + 截断（送给 Flash 判定用）
function redactArgs(text) {
  let out = String(text || '')
  out = out.replace(/("(?:[^"]*(?:api[_-]?key|token|secret|password|passwd|authorization|cookie)[^"]*)"\s*:\s*")[^"]*(")/gi, '$1***$2')
  out = out.replace(/(Bearer\s+)[A-Za-z0-9._\-]+/gi, '$1***')
  return out.slice(0, 4000)
}
// 过宽规则扫描：只提示不自动删（项目名等合法短词会误报）
const GENERIC_CONTAINS = new Set(['commit', 'review', 'ticket', 'partial', 'merge', 'push', 'deploy', 'install', 'update', 'build', 'test', 'fix', 'sync', 'clean', 'copy', 'move', 'delete', 'remove', 'change', 'config', 'profile', 'scripts', 'docs', 'main', 'master', 'pr', 'prs', 'crud', 'api'])
function ruleReasons(rule) {
  const reasons = []
  if (!rule || typeof rule !== 'object') return reasons
  const c = String(rule.contains || '')
  const hasPath = /[\/~]/.test(c)
  if (rule.source === 'default' || String(rule.description || '').indexOf('工作区写入') >= 0) return reasons
  if (rule.commandPattern) return reasons
  if (!rule.tool && !c && !rule.category && !rule.signature) reasons.push('未限定 tool/contains，等于放行整个模式')
  if (c && !hasPath && c.length <= 12) {
    if (GENERIC_CONTAINS.has(c.toLowerCase())) reasons.push('contains 是通用词「' + c + '」，会匹配到未确认的操作')
    else reasons.push('contains 是不含路径/文件名的短词「' + c + '」，可能过宽')
  }
  if (rule.mode === 'danger-full-access' && !rule.tool && !c && !rule.signature) reasons.push('danger-full-access 裸规则')
  return reasons
}
function ruleSuggestion(rule) {
  const c = String(rule && rule.contains || '')
  const hasPath = /[\/~]/.test(c)
  if (!rule.tool) return '补上 tool 限定（如 bash/edit），并把 contains 换成具体路径或文件名'
  if (c && !hasPath) return '删除该规则，改为对具体操作点「记住」生成路径指纹；或在 ⑤ 规则库 → 信任目录 添加或配置 trustRoots 限定目录'
  if (rule.mode === 'danger-full-access' && !c) return '加 contains（具体路径）或改用 trustRoots'
  return '收窄条件（tool + mode + 具体路径/文件名）'
}
function scanOverbroadRules() {
  const allowRules = (config.allowRules || []).map((rule, index) => {
    const reasons = ruleReasons(rule)
    return reasons.length ? { index, rule, reasons, suggestion: ruleSuggestion(rule) } : null
  }).filter(Boolean)
  const trustRoots = []
  for (const root of Array.isArray(config.trustRoots) ? config.trustRoots : []) {
    const abs = resolveAbsPath(root, '')
    if (abs === homedir() || abs === '/' || abs === '/Users' || abs === '/tmp') {
      trustRoots.push({ root, reasons: ['信任目录范围过大：' + abs] })
    }
  }
  return { allowRules, trustRoots }
}
// 规则元数据：来源 / 创建时间 / 命中次数 / 最近命中
function ruleSourceOf(rule) {
  const d = String((rule && rule.description) || '')
  if (rule && rule.graduation) return 'graduated'
  if (d.indexOf('用户记住') === 0) return 'remember'
  if (d.indexOf('自动沉淀') === 0 || d.indexOf('人工确认后') >= 0 || d.indexOf('flash 同类') >= 0 || d.indexOf('自动毕业') === 0) return 'learned'
  if (d === '用户自定义') return 'user'
  return 'default'
}
function ruleStableId(rule, kind) {
  const fields = [rule && rule.tool, rule && rule.mode, rule && rule.category, rule && rule.contains, rule && rule.signature, rule && rule.commandPattern, rule && rule.cwdPrefix]
  return String(kind || 'allowRules') + ':' + fields.map((v) => encodeURIComponent(String(v || ''))).join('|')
}
function decorateRule(rule, kind) {
  if (!rule || typeof rule !== 'object') return rule
  if (!rule.source) rule.source = ruleSourceOf(rule)
  if (rule.hitCount === undefined) rule.hitCount = 0
  if (rule.disabled === undefined) rule.disabled = false
  rule.id = ruleStableId(rule, kind)
  return rule
}
function validateRuleEdit(rule, kind, previous) {
  if (!rule || typeof rule !== 'object') return '规则必须是对象'
  for (const field of ['tool', 'mode', 'category', 'contains', 'description', 'commandPattern', 'cwdPrefix']) {
    if (rule[field] !== undefined && typeof rule[field] !== 'string') return field + ' 必须是字符串'
  }
  if (rule.argsContains !== undefined && typeof rule.argsContains !== 'boolean') return 'argsContains 必须是布尔值'
  const hasAny = rule.tool || rule.mode || rule.category || rule.contains || rule.signature || rule.commandPattern
  if (!hasAny) return '规则至少需要 tool/mode/category/contains/commandPattern 之一'
  if (rule.tool && !/^[A-Za-z0-9_.-]{1,80}$/.test(rule.tool)) return 'tool 名称不合法'
  if (rule.mode && rule.mode !== 'workspace-write' && rule.mode !== 'danger-full-access') return 'mode 只能是 workspace-write 或 danger-full-access'
  if (rule.category && rule.category !== 'neutral' && !DEFAULT_HARD_CATEGORIES.includes(rule.category)) return 'category 不合法'
  if (rule.contains && String(rule.contains).length > 200) return 'contains 太长（最多 200 字符）'
  if (rule.commandPattern) {
    if (rule.tool !== 'bash') return 'commandPattern 只能用于 bash 规则'
    if (!/^[a-z0-9_.+-]+(?: [a-z0-9_.+-]+){0,3}$/.test(rule.commandPattern)) return 'commandPattern 格式不合法'
    if (!rule.cwdPrefix) return 'commandPattern 规则必须带 cwdPrefix 限定目录'
    if (!/^[\/~]/.test(rule.cwdPrefix) || String(rule.cwdPrefix).length > 500) return 'cwdPrefix 必须是以 / 或 ~ 开头的绝对路径'
  }
  if (kind === 'allowRules' && rule.mode === 'danger-full-access') {
    // danger-full-access 自动放行只接受“确定性约束”：命令意图+目录、用户签名、或入参绝对路径指纹。
    // 自由文本 contains（例如一句“修复 PR 18”）不算约束——它能匹配整类命令，等于变相无条件放行。
    if (!rule.tool) return 'danger-full-access 规则必须限定 tool'
    const pathFingerprint = rule.argsContains === true && /^[\/~]/.test(String(rule.contains || '')) && String(rule.contains || '').length >= 8
    const deterministic = Boolean(rule.signature) || (Boolean(rule.commandPattern) && Boolean(rule.cwdPrefix)) || pathFingerprint
    if (!deterministic) return 'danger-full-access 规则必须带确定性约束（commandPattern+cwdPrefix / signature / 绝对路径 argsContains），不允许只靠自由文本 contains'
  }
  if (previous && previous.signature && rule.signature !== previous.signature) return '签名规则不能在行内修改签名'
  return null
}
function touchRuleHit(rule) {
  try {
    // 先重读磁盘，再用稳定 id 找回同一条规则：避免命中计数把别人（设置页/手改）
    // 刚写入的修改用旧内存整体覆盖（lost update）。
    reloadConfig()
    const id = ruleStableId(rule, 'allowRules')
    const fresh = (config.allowRules || []).find((r) => ruleStableId(r, 'allowRules') === id) || rule
    fresh.hitCount = (fresh.hitCount || 0) + 1
    fresh.lastHit = Date.now()
    if (!saveConfig()) console.error(`[${NAME}] 命中计数写入失败（不影响本次放行）`)
  } catch { /* 统计失败不影响放行 */ }
}
// 从 justification 提取「操作指纹」：路径 / 文件名 / 项目名等有区分度的片段。
// 沉淀/拒绝规则必须携带指纹，避免宽规则（如 edit+danger 放行所有工作区外编辑）
// 误放行用户未确认过的其他操作。提取不到 → 返回 null（调用方决定不沉淀）。
const GENERIC_EN_WORDS = new Set([
  'update', 'updates', 'updating', 'updated', 'install', 'installs', 'installing',
  'deploy', 'deploys', 'deploying', 'sync', 'syncing', 'copy', 'copies', 'move',
  'remove', 'removes', 'adding', 'change', 'changes', 'changing', 'set', 'clean',
  'test', 'verify', 'check', 'fix', 'fixes', 'fixing', 'modify', 'modifies'
])
// 记住规则专用指纹：只接受路径/目录片段（含 / 或 ~），避免 "commit"/"review" 这类泛词变成过宽规则
function pathFingerprint(text) {
  const s = String(text || '')
  const candidates = []
  for (const m of s.matchAll(/(?:~\/|\/)[\w@.\/-]+/g)) {
    const seg = m[0].replace(/[，。；、,.;:：\s]+$/g, '').trim()
    if (seg.length >= 5 && seg.length <= 120) candidates.push(seg)
  }
  if (candidates.length === 0) return null
  candidates.sort((a, b) => b.length - a.length)
  return candidates[0].slice(0, 80)
}
// 记住规则指纹：优先路径片段；没有路径时退化为整条操作描述（截断），避免直接报错
function rememberFingerprint(text) {
  const p = pathFingerprint(text)
  if (p) return p
  const s = String(text || '').replace(/\s+/g, ' ').trim()
  if (s.length < 8) return null
  return s.slice(0, 120)
}
function extractOperationFingerprint(text) {
  const s = String(text || '')
  const candidates = []
  // 1. 显式路径片段：~/xxx、/xxx/yyy、相对路径（含至少一段目录或文件名）
  for (const m of s.matchAll(/(?:~\/|\/|\.\/)?[\w@.-]+\/[\w@.\/-]+/g)) {
    const seg = m[0].replace(/[，。；、,.;:：\s]+$/g, '').trim()
    if (seg.length >= 5 && seg.length <= 80) candidates.push(seg)
  }
  // 2. 带扩展名的文件名：xxx.md/.js/.json/.yml/.env 等
  for (const m of s.matchAll(/[\w@.-]+\.(?:md|js|json|ya?ml|env|txt|py|ts|css|html|log|mjs|cjs)/gi)) {
    const seg = m[0]
    if (seg.length >= 4 && seg.length <= 60) candidates.push(seg)
  }
  // 3. 连字符/点分隔的项目或插件名（2-4 段英文标识符）
  for (const m of s.matchAll(/\b[a-z][\w-]*(?:[-.][a-z][\w-]*){1,3}\b/gi)) {
    const seg = m[0]
    if (seg.length >= 6 && seg.length <= 50 && !/^(workspace-write|danger-full-access)$/i.test(seg)) {
      candidates.push(seg)
    }
  }
  // 4. 单段英文标识符（≥5 字符，排除通用动词/操作词）：README、config 等文档/配置名
  for (const m of s.matchAll(/\b[a-z][a-z0-9-]{4,}\b/gi)) {
    const seg = m[0]
    if (GENERIC_EN_WORDS.has(seg.toLowerCase())) continue
    if (seg.length <= 40) candidates.push(seg)
  }
  if (candidates.length === 0) return null
  // 取最长片段（最长最有区分度），截断防超长
  candidates.sort((a, b) => b.length - a.length)
  return candidates[0].slice(0, 60)
}

// ---- 单实例守卫：同一个 profile 下可能同时存在 bundle 入口与插件市场热挂载的副本 ----
// 市场热挂载会让运行时的插件组合里出现两条 dsh-moongate（例如 `include:dsh-moongate`
// 与 `include:dsh-market:mkt-dsh-moongate`）。两条都会 apply：都会监听 approval/request
// 抢答同一次审批，也都会注册同一批 web 路由（第二个注册会抛 duplicate route）。
// 约定：第一个加载的实例（bundle 入口通常在 profile 组合里先于市场热挂载层）是 owner；
// 其余实例只登记、不注册路由、不参与审批判定，等 owner 退出后第一个实例自动接管判定。
const INSTANCE_REGISTRY_KEY = Symbol.for('dsh-moongate.active-instances')
function instanceRegistry() {
  const g = globalThis
  let reg = g[INSTANCE_REGISTRY_KEY]
  if (!(reg instanceof Map)) {
    reg = new Map()
    g[INSTANCE_REGISTRY_KEY] = reg
  }
  return reg
}

export default {
  name: NAME,
  // DSH 0.4 把 timer 服务更名为 std:timer；超时改用原生 setTimeout，不再依赖
  // 宿主计时器服务的命名，这样 0.3 / 0.4 都能正常激活。
  inject: ['llm', 'approval', 'permissionPresets', 'agentDefaultModel', 'webServer'],
  apply(ctx) {
    const llm = ctx.llm
    const permissionPresets = ctx.permissionPresets
    const agentDefaultModel = ctx.get('agentDefaultModel')
    const PRESET_NAME = 'auto-approve'

    // 同一 profile 的实例按加载顺序排在同一条链上，链头是 owner（见上方注释）。
    const instances = instanceRegistry()
    const instanceToken = Symbol('dsh-moongate-instance')
    const ownedTokens = instances.get(PROFILE_DIR)
    if (ownedTokens) ownedTokens.push(instanceToken)
    else instances.set(PROFILE_DIR, [instanceToken])
    const isPrimary = () => {
      const list = instances.get(PROFILE_DIR)
      return !list || list.length === 0 || list[0] === instanceToken
    }
    const canServeHttp = isPrimary() && Boolean(ctx.webServer && typeof ctx.webServer.register === 'function')
    // 运行时权限预设表（含 bundle 层自带的 auto-approve）。宿主未暴露 names 时返回 null，
    // 由 getSetupState 回落到 profile 文本判断（兼容旧宿主/测试桩）。
    const runtimePresetNames = () => {
      try {
        const names = permissionPresets && permissionPresets.names
        return Array.isArray(names) ? names.slice() : null
      } catch { return null }
    }
    const runtimeHasPreset = () => {
      const names = runtimePresetNames()
      return Array.isArray(names) ? names.includes(PRESET_NAME) : null
    }
    if (!isPrimary()) {
      console.warn(`[${NAME}] 同一 profile 已有活动实例（${PROFILE_DIR}），本实例退让：不注册路由、不参与审批判定（常见于插件市场热挂载与 bundle 同时加载）`)
    } else if (typeof ctx.inject === 'function') {
      // 见 admissionContext 注释：给 connection.admit 准备一个注入了 connection.authentication 的
      // 子上下文；动态注入只会在 0.3+ 宿主触发（0.2 没有该服务，回调不执行，插件照常启动）。
      // 只有 owner 实例注册：重复实例（市场热挂载）不能写模块级 admissionContext，否则它退场时
      // 会把 owner 的引用清掉，owner 只能回落到 loopback 围栏（失去宿主准入判定）。
      try {
        ctx.inject(['connection', 'connection.authentication'], (admitCtx) => {
          admissionContext = admitCtx
          return () => { if (admissionContext === admitCtx) admissionContext = null }
        })
      } catch (error) {
        console.warn(`[${NAME}] 动态注入 connection.authentication 失败，准入将回落宿主鉴权`, error)
      }
    }

    // ---- 真实工具调用缓存：approval 请求带 callId，用它取实际参数（而不是模型自述） ----
    const callCache = new Map() // sessionId -> Map<callId, { name, arguments, ts }>
    const CALL_CACHE_MAX = 400
    const SESSION_CACHE_MAX = 60
    try {
      ctx.on('session/event', (session, event) => {
        try {
          if (!event || event.type !== 'tool/call') return
          const sid = session && session.id ? String(session.id) : ''
          if (!sid) return
          const data = event.data || {}
          if (!data.callId) return
          let m = callCache.get(sid)
          if (!m) {
            m = new Map()
            callCache.set(sid, m)
            while (callCache.size > SESSION_CACHE_MAX) {
              const first = callCache.keys().next().value
              callCache.delete(first)
            }
          }
          const cid = String(data.callId)
          m.delete(cid)
          m.set(cid, { name: String(data.name || ''), arguments: String(data.arguments || '').slice(0, 8000), ts: Date.now() })
          while (m.size > CALL_CACHE_MAX) { m.delete(m.keys().next().value) }
        } catch (error) { /* 缓存失败不影响审批 */ }
      })
    } catch (error) {
      console.error(`[${NAME}] session/event 订阅失败，将回落 justification 判定`, error)
    }
    const getToolCall = (sid, callId) => {
      const m = callCache.get(String(sid))
      return m ? m.get(String(callId)) || null : null
    }

    // ---- 自动放行事件 API（client 审查界面轮询；按会话过滤 + since 增量） ----
    let offEventsRoute = null
    try {
      if (canServeHttp) {
        offEventsRoute = guardRoute(ctx, {
          kind: 'exact',
          path: '/api/auto-approve/events',
          handler: async (req, res) => {
            if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); res.end(); return }
            const url = new URL(req.url, 'http://localhost')
            const sessionId = url.searchParams.get('sessionId') || ''
            const since = Number.parseInt(url.searchParams.get('since') || '0', 10) || 0
            const events = []
            reloadConfig()
            try {
              for (const ev of readAllEvents()) {
                if (!Number.isInteger(ev.id) || ev.id <= since) continue
                if (sessionId && ev.sessionId !== sessionId) continue
                // 该事件是否已有「记住」规则，供界面按钮还原状态
                events.push(Object.assign({}, ev, { remembered: isRemembered(ev) }))
              }
            } catch { /* events 文件不存在：返回空 */ }
            res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-cache' })
            res.end(JSON.stringify({ events, truncated: eventsCacheTruncated }))
          },
        })
        console.log(`[${NAME}] 事件 API 已注册：/api/auto-approve/events`)
      } else if (isPrimary()) {
        console.warn(`[${NAME}] webServer 不可用，审查事件 API 未注册`)
      }
    } catch (error) {
      console.error(`[${NAME}] 注册事件 API 失败`, error)
    }

    // ---- 按项目/目录聚合（全部会话；只读 events.jsonl，不改数据） ----
    let offProjectStatsRoute = null
    try {
      if (canServeHttp) {
        offProjectStatsRoute = guardRoute(ctx, {
          kind: 'exact',
          path: '/api/auto-approve/project-stats',
          handler: async (req, res) => {
            if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); res.end(); return }
            let events = []
            try { events = readAllEvents() } catch { /* 文件不存在：返回空 */ }
            const stats = aggregateProjectStats(events)
            res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-cache' })
            res.end(JSON.stringify(Object.assign({ ok: true, eventsTruncated: eventsCacheTruncated }, stats)))
          },
        })
        console.log(`[${NAME}] 项目统计 API 已注册：/api/auto-approve/project-stats`)
      }
    } catch (error) {
      console.error(`[${NAME}] 注册项目统计 API 失败`, error)
    }

    // ---- 规则管理 API（设置页：查看/修改放行与阻塞规则 + 一键初始化） ----
    let offRulesRoute = null
    let offSetupRoute = null
    let offRememberRoute = null
    let offForgetRoute = null
    let offCountersRoute = null
    let offCountersResetRoute = null
    try {
      if (canServeHttp) {
        offRulesRoute = guardRoute(ctx, {
          kind: 'exact',
          path: '/api/auto-approve/rules',
          handler: async (req, res) => {
            const send = (code, obj) => {
              res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-cache' })
              res.end(JSON.stringify(obj))
            }
            try {
              if (req.method === 'GET' || req.method === 'HEAD') {
                return send(200, getRulesSnapshot(runtimePresetNames()))
              }
              if (req.method === 'POST') {
                const body = await readBody(req)
                const op = String(body.op || '')
                const kind = String(body.kind || '')
                const result = applyRuleOp(op, kind, body.value)
                return send(result.ok ? 200 : 400, result)
              }
              return send(405, { ok: false, error: 'method not allowed' })
            } catch (e) {
              send(400, { ok: false, error: String((e && e.message) || e) })
            }
          },
        })
        offSetupRoute = guardRoute(ctx, {
          kind: 'exact',
          path: '/api/auto-approve/setup',
          handler: async (req, res) => {
            const send = (code, obj) => {
              res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-cache' })
              res.end(JSON.stringify(obj))
            }
            try {
              if (req.method === 'GET' || req.method === 'HEAD') {
                return send(200, getSetupState(runtimePresetNames()))
              }
              if (req.method === 'POST') {
                // 运行时预设表里已经有 auto-approve（bundle 自带或已由 profile 加载）：
                // 不要再往 profile 写重复条目，直接告诉前端已生效。
                if (runtimeHasPreset() === true) {
                  return send(200, { ok: true, status: 'already', needRestart: false, configured: true })
                }
                return send(200, ensureAutoApprovePreset())
              }
              return send(405, { ok: false, error: 'method not allowed' })
            } catch (e) {
              send(400, { ok: false, error: String((e && e.message) || e) })
            }
          },
        })
        offRememberRoute = guardRoute(ctx, {
          kind: 'exact',
          path: '/api/auto-approve/remember',
          handler: async (req, res) => {
            const send = (code, obj) => {
              res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-cache' })
              res.end(JSON.stringify(obj))
            }
            try {
              if (req.method !== 'POST') return send(405, { ok: false, error: 'method not allowed' })
              const body = await readBody(req)
              const eventId = Number(body.eventId)
              if (!Number.isFinite(eventId)) return send(400, { ok: false, error: 'eventId 无效' })
              reloadConfig()
              const event = findApprovalEvent(eventId, body)
              if (!event) return send(404, { ok: false, error: '未找到该审批事件' })
              const tool = String(event.tool || '')
              const mode = String(event.mode || '')
              const justification = String(event.justification || event.reason || '')
              if (!tool || !mode) return send(400, { ok: false, error: '该事件不是沙箱越界请求，无法记住' })
              // 记住的规则必须能被下一次同类操作精确命中：
              //   bash  → 命令意图 + 工作目录（命令结构确定，可复用）
              //   其他  → 工具 + 入参里的绝对路径（同文件/同目录再次操作才触发）
              // 两者都拿不到时拒绝，而不是退化成自由文本 contains（那种规则实际 0 命中且过宽）。
              const description = '用户记住：' + new Date().toISOString().slice(0, 10)
              const base = { tool, mode, description, source: 'remember', createdAt: Date.now(), hitCount: 0, evidenceEventId: eventId }
              let rule = null
              if (tool === 'bash') {
                const pattern = String(event.commandPattern || '')
                const cwd = String(event.cwd || '')
                if (pattern && cwd) rule = Object.assign({}, base, { commandPattern: pattern, cwdPrefix: cwd })
              } else {
                const targetPath = String(event.targetPath || '')
                if (targetPath.startsWith('/')) rule = Object.assign({}, base, { contains: targetPath, argsContains: true })
              }
              if (!rule) {
                const fingerprint = rememberFingerprint(justification)
                if (!fingerprint) return send(400, { ok: false, error: '该操作缺少可定位的命令意图或路径，无法生成能稳定命中的规则' })
                rule = Object.assign({}, base, { contains: fingerprint })
              }
              // 与 /rules 共用同一套校验：记住的规则也必须满足确定性约束
              const invalidRule = validateRuleEdit(rule, 'allowRules', null)
              if (invalidRule) return send(400, { ok: false, error: invalidRule })
              if (rule.mode === 'danger-full-access' && !rule.commandPattern && rule.argsContains !== true && !rule.signature) {
                return send(400, { ok: false, error: 'danger-full-access 操作必须能生成确定性规则（命令意图或绝对路径）才能记住' })
              }
              const sameRule = (r) => !r.category && r.tool === rule.tool && (r.mode || '') === rule.mode &&
                String(r.contains || '') === String(rule.contains || '') &&
                String(r.commandPattern || '') === String(rule.commandPattern || '') &&
                String(r.cwdPrefix || '') === String(rule.cwdPrefix || '')
              const exists = (config.allowRules || []).some(sameRule)
              if (!exists) {
                config.allowRules = config.allowRules || []
                config.allowRules.push(rule)
                if (!saveConfig()) {
                  config.allowRules.pop()
                  return send(500, { ok: false, error: '配置写入失败（磁盘或权限），规则未保存' })
                }
                audit(`REMEMBER event=${eventId} tool=${tool} mode=${mode} ${rule.commandPattern ? 'cmd=' + rule.commandPattern + ' cwd=' + rule.cwdPrefix : 'path=' + rule.contains}`)
              }
              return send(200, { ok: true, rule, already: exists })
            } catch (e) {
              return send(400, { ok: false, error: String((e && e.message) || e) })
            }
          },
        })
        offForgetRoute = guardRoute(ctx, {
          kind: 'exact',
          path: '/api/auto-approve/forget',
          handler: async (req, res) => {
            const send = (code, obj) => {
              res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-cache' })
              res.end(JSON.stringify(obj))
            }
            try {
              if (req.method !== 'POST') return send(405, { ok: false, error: 'method not allowed' })
              const body = await readBody(req)
              const eventId = Number(body.eventId)
              if (!Number.isFinite(eventId)) return send(400, { ok: false, error: 'eventId 无效' })
              reloadConfig()
              const event = findApprovalEvent(eventId, body)
              if (!event) return send(404, { ok: false, error: '未找到该审批事件' })
              // 按「记住」时实际生成的规则口径反查：命令意图+cwd / 结构化目标路径 / 旧文本指纹，
              // 只删真正由该事件记住的规则，不用单一指纹去猜（否则会漏删或误删）。
              const target = String(event.targetPath || '')
              const cmd = String(event.commandPattern || '')
              const evCwd = String(event.cwd || '')
              const fp = rememberFingerprint(event.justification || event.reason || '')
              if (!target && !(cmd && evCwd) && !fp) return send(400, { ok: false, error: '该操作没有可定位的规则指纹' })
              const matchesEvent = (r) => {
                if (!r || r.category) return false
                if (String(r.tool || '') !== String(event.tool || '')) return false
                if (String(r.mode || '') !== String(event.mode || '')) return false
                if (cmd && evCwd && String(r.commandPattern || '') === cmd && String(r.cwdPrefix || '') === evCwd) return true
                if (target && r.argsContains === true && String(r.contains || '') === target) return true
                if (fp && !r.commandPattern && !r.argsContains && String(r.contains || '') === fp) return true
                return false
              }
              const before = (config.allowRules || []).length
              config.allowRules = (config.allowRules || []).filter((r) => !matchesEvent(r))
              const removed = before - config.allowRules.length
              if (removed > 0) {
                if (!saveConfig()) return send(500, { ok: false, error: '配置写入失败（磁盘或权限），规则未删除' })
                audit(`FORGET  event=${eventId} tool=${event.tool} mode=${event.mode || 'none'} removed=${removed}`)
              }
              return send(200, { ok: true, removed, already: removed === 0 })
            } catch (e) {
              return send(400, { ok: false, error: String((e && e.message) || e) })
            }
          },
        })
        offCountersRoute = guardRoute(ctx, {
          kind: 'exact',
          path: '/api/auto-approve/counters',
          handler: async (req, res) => {
            const send = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-cache' }); res.end(JSON.stringify(obj)) }
            try {
              const url = new URL(req.url, 'http://localhost')
              const sid = url.searchParams.get('sessionId') || ''
              const c = rejectCounters.get(sid) || { consecutive: 0, total: 0 }
              return send(200, { ok: true, sessionId: sid, consecutive: c.consecutive, total: c.total, limits: { consecutive: config.denyEscalateConsecutive || 3, total: config.denyEscalateTotal || 20 } })
            } catch (e) { return send(400, { ok: false, error: String((e && e.message) || e) }) }
          },
        })
        offCountersResetRoute = guardRoute(ctx, {
          kind: 'exact',
          path: '/api/auto-approve/counters-reset',
          handler: async (req, res) => {
            const send = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-cache' }); res.end(JSON.stringify(obj)) }
            try {
              if (req.method !== 'POST') return send(405, { ok: false, error: 'method not allowed' })
              const body = await readBody(req)
              const sid = String(body.sessionId || '')
              if (!sid) return send(400, { ok: false, error: 'sessionId 必填' })
              rejectCounters.delete(sid)
              audit(`COUNTERS-RESET ${sid}`)
              return send(200, { ok: true, sessionId: sid })
            } catch (e) { return send(400, { ok: false, error: String((e && e.message) || e) }) }
          },
        })
        console.log(`[${NAME}] 规则/初始化 API 已注册：/api/auto-approve/rules, /setup, /remember, /forget, /counters`)
      } else if (isPrimary()) {
        console.warn(`[${NAME}] webServer 不可用，规则/初始化 API 未注册`)
      }
    } catch (error) {
      console.error(`[${NAME}] 注册规则/初始化 API 失败`, error)
    }

    // ---- diff / 撤销 / 快照管理 API ----
    let offDiffRoute = null
    let offRevertRoute = null
    let offSnapStatsRoute = null
    let offSnapClearRoute = null

    /** 投递消息到会话（撤销指令）；复用 workspace-panels 的 chatSend 机制 */
    const sendToSession = async (sessionId, content) => {
      // DSH 用户消息 content 必须是块数组；裸字符串会被 GUI 渲染器按字符迭代，
      // 每个字符渲染成一个「附加内容块」占位符，导致对话界面错乱（v0.5.0 事故根因）。
      const textBlock = [{ type: 'text', text: content }]
      const typertGateway = ctx.get('typertGateway')
      if (typertGateway && typeof typertGateway.invoke === 'function') {
        try {
          await typertGateway.invoke({ namespace: 'session', method: 'prompt', args: { sessionId, mode: 'queue', content: textBlock } })
          return { ok: true, via: 'gateway' }
        } catch (e) {
          console.log(`[${NAME}] gateway 投递失败，改用 followup：${(e && e.message) || e}`)
        }
      }
      const agents = ctx.get('agents')
      if (agents && typeof agents.get === 'function') {
        const agent = agents.get(sessionId)
        if (agent && typeof agent.followup === 'function') {
          agent.followup({
            id: 'ag-revert-' + Date.now().toString(36) + '-' + Math.floor(Math.random() * 1e9).toString(36),
            role: 'user',
            content: textBlock,
            source: { kind: 'user' },
          })
          return { ok: true, via: 'followup' }
        }
      }
      return { ok: false, error: '没有可用的消息投递通道' }
    }

    try {
      if (canServeHttp) {
        const send = (res, code, obj) => {
          res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-cache' })
          res.end(JSON.stringify(obj))
        }

        offDiffRoute = guardRoute(ctx, {
          kind: 'exact',
          path: '/api/auto-approve/diff',
          handler: async (req, res) => {
            try {
              if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, { ok: false, error: 'method not allowed' })
              const url = new URL(req.url, 'http://localhost')
              const eventId = Number.parseInt(url.searchParams.get('eventId') || '', 10)
              const path = url.searchParams.get('path') || ''
              if (!Number.isInteger(eventId) || !path) return send(res, 400, { ok: false, error: 'eventId/path 必填' })
              const snaps = loadEventSnapshots(eventId)
              // 相对路径按「事件发生时的 cwd」解析（而不是插件进程 cwd），否则 diff 会 404
              const diffEvent = findApprovalEvent(eventId)
              const evCwd = diffEvent && diffEvent.cwd ? String(diffEvent.cwd) : ''
              // client 传的是 justification 中的原始路径（可能绝对/相对/裸文件名），多基准对齐快照的绝对路径
              const base = resolveAbsPath(path, evCwd)
              const baseName = String(path).split('/').pop()
              const snap = snaps.find((s) => s.path === base || s.path === path)
                || snaps.find((s) => s.path.endsWith('/' + path) || (baseName && s.path.endsWith('/' + baseName)))
              if (!snap) return send(res, 404, { ok: false, error: '该事件没有此文件的快照' })
              const before = snap.content
              const after = readSnapshotFile(snap.path)
              const result = diffLines(before, after == null ? null : after)
              send(res, 200, {
                ok: true,
                path,
                eventId,
                beforeExists: before != null,
                afterExists: after != null,
                changedLines: result.changedLines,
                hunks: result.hunks || [],
                stats: result.stats,
              })
            } catch (e) {
              send(res, 400, { ok: false, error: String((e && e.message) || e) })
            }
          },
        })

        offRevertRoute = guardRoute(ctx, {
          kind: 'exact',
          path: '/api/auto-approve/revert',
          handler: async (req, res) => {
            try {
              if (req.method !== 'POST') return send(res, 405, { ok: false, error: 'method not allowed' })
              const body = await readBody(req)
              const sessionId = String(body.sessionId || '')
              const eventId = Number.parseInt(String(body.eventId || ''), 10)
              if (!sessionId || !Number.isInteger(eventId)) return send(res, 400, { ok: false, error: 'sessionId/eventId 必填' })
              // 读取事件信息组装撤销指令
              // 复用增量缓存（readAllEvents）按 id 反查：不再每次全量 readFileSync
              const event = findApprovalEvent(eventId)
              if (!event) return send(res, 404, { ok: false, error: '未找到该事件' })
              const files = (event.files || []).map((f) => '`' + f + '`').join('、')
              const snapDir = SNAPSHOTS_DIR
              // 快照缺失保护：快照被清除后，撤销指令应如实告知 agent，避免其盲目恢复
              const snaps = loadEventSnapshots(eventId)
              const snapHint = snaps.length > 0
                ? '改动前的文件内容快照保存在 ' + snapDir + '（按事件 ID 命名），可参考恢复；请确认改动内容后执行撤销。'
                : '注意：该事件已无可用快照（可能已被清除），请基于当前文件内容判断如何恢复原状；无法确定时请先说明再操作。'
              const content = '请撤销以下自动审批操作带来的文件改动（恢复为审批前的状态）：\n' +
                '- 操作：' + (event.justification || event.reason || '(无说明)') + '\n' +
                '- 涉及文件：' + (files || '(未知)') + '\n' +
                '- 判定：' + (event.verdict || 'auto') + '（自动放行）\n' +
                '- 事件时间：' + (event.ts || '') + '\n' +
                snapHint
              const result = await sendToSession(sessionId, content)
              audit(`REVERT  event=${eventId} session=${sessionId} via=${result.via || 'none'} | ${event.justification ? event.justification.slice(0, 80) : ''}`)
              if (result.ok) {
                const negRule = buildRevertRule(event)
                if (negRule) {
                  const dup = (config.denyRules || []).some((r) => sameRule(r, negRule))
                  if (!dup) {
                    reloadConfig()
                    config.denyRules.push(negRule)
                    if (saveConfig()) audit(`NEGATIVE revert event=${eventId} rule=${JSON.stringify(negRule)} → 撤销操作已降级为永久人工`)
                    else console.error(`[${NAME}] 撤销降级规则写入失败，本次仅内存生效`)
                  }
                } else {
                  audit(`NEGATIVE skip event=${eventId}（无确定性约束，不生成退化规则）`)
                }
              }
              send(res, result.ok ? 200 : 500, result)
            } catch (e) {
              send(res, 400, { ok: false, error: String((e && e.message) || e) })
            }
          },
        })

        offSnapStatsRoute = guardRoute(ctx, {
          kind: 'exact',
          path: '/api/auto-approve/snapshots-stats',
          handler: async (req, res) => {
            try {
              const url = new URL(req.url, 'http://localhost')
              const filterSession = url.searchParams.get('sessionId') || ''
              let count = 0
              let bytes = 0
              const ids = []
              try {
                for (const name of readdirSyncSafe(SNAPSHOTS_DIR)) {
                  if (!name.endsWith('.json')) continue
                  const id = String(name).slice(0, -'.json'.length)
                  // 按会话过滤：读快照 JSON 匹配 sessionId（无过滤时全部计入）
                  if (filterSession && !snapshotMatchesSession(join(SNAPSHOTS_DIR, name), filterSession)) continue
                  count++
                  ids.push(id)
                  try { bytes += statSyncSafe(join(SNAPSHOTS_DIR, name)) } catch { /* 跳过 */ }
                }
              } catch { /* 目录不存在 */ }
              send(res, 200, { ok: true, count, bytes, ids, sessionId: filterSession || null })
            } catch (e) {
              send(res, 400, { ok: false, error: String((e && e.message) || e) })
            }
          },
        })

        offSnapClearRoute = guardRoute(ctx, {
          kind: 'exact',
          path: '/api/auto-approve/snapshots-clear',
          handler: async (req, res) => {
            try {
              if (req.method !== 'POST') return send(res, 405, { ok: false, error: 'method not allowed' })
              const body = await readBody(req)
              const filterSession = String((body && body.sessionId) || '')
              let removed = 0
              try {
                for (const name of readdirSyncSafe(SNAPSHOTS_DIR)) {
                  if (!name.endsWith('.json')) continue
                  // 按会话过滤：不匹配则跳过（无过滤时全清）
                  if (filterSession && !snapshotMatchesSession(join(SNAPSHOTS_DIR, name), filterSession)) continue
                  try { rmSyncSafe(join(SNAPSHOTS_DIR, name)); removed++ } catch { /* 跳过 */ }
                }
              } catch { /* 目录不存在 */ }
              audit(`CONFIG  snapshots-clear session=${filterSession || '*'} removed=${removed}`)
              send(res, 200, { ok: true, removed, sessionId: filterSession || null })
            } catch (e) {
              send(res, 400, { ok: false, error: String((e && e.message) || e) })
            }
          },
        })

        console.log(`[${NAME}] diff/撤销/快照 API 已注册`)
      } else if (isPrimary()) {
        console.warn(`[${NAME}] webServer 不可用，diff/快照 API 未注册`)
      }
    } catch (error) {
      console.error(`[${NAME}] 注册 diff/快照 API 失败`, error)
    }
    ctx.effect(() => () => {
      try {
        const list = instances.get(PROFILE_DIR)
        if (list) {
          const idx = list.indexOf(instanceToken)
          if (idx >= 0) list.splice(idx, 1)
          if (list.length === 0) instances.delete(PROFILE_DIR)
        }
      } catch { /* 清理失败不影响退出 */ }
      if (offEventsRoute) { try { offEventsRoute() } catch (e) {} }
      if (offProjectStatsRoute) { try { offProjectStatsRoute() } catch (e) {} }
      if (offRulesRoute) { try { offRulesRoute() } catch (e) {} }
      if (offSetupRoute) { try { offSetupRoute() } catch (e) {} }
      if (offRememberRoute) { try { offRememberRoute() } catch (e) {} }
      if (offForgetRoute) { try { offForgetRoute() } catch (e) {} }
      if (offCountersRoute) { try { offCountersRoute() } catch (e) {} }
      if (offCountersResetRoute) { try { offCountersResetRoute() } catch (e) {} }
      if (offDiffRoute) { try { offDiffRoute() } catch (e) {} }
      if (offRevertRoute) { try { offRevertRoute() } catch (e) {} }
      if (offSnapStatsRoute) { try { offSnapStatsRoute() } catch (e) {} }
      if (offSnapClearRoute) { try { offSnapClearRoute() } catch (e) {} }
    })

    const resolveModel = () => {
      // allowlist.json 中显式配置的判定模型优先（用于便宜小模型；默认跟随会话默认模型）
      const override = judgeModelConfig()
      if (override) return override
      try {
        const sel = agentDefaultModel && typeof agentDefaultModel.currentSelection === 'function'
          ? agentDefaultModel.currentSelection()
          : undefined
        if (sel && typeof sel.provider === 'string' && sel.provider && typeof sel.model === 'string' && sel.model) {
          return { provider: sel.provider, model: sel.model }
        }
      } catch (error) {
        console.error(`[${NAME}] agentDefaultModel.currentSelection() failed`, error)
      }
      return { provider: 'deepseek-official', model: 'deepseek-v4-flash' }
    }

    /**
     * 底层 flash 调用：流式请求并累积文本输出（可取消）。
     * 由 judgeOnce 共用；异常向上抛，由 withRetry 决定重试或降级。
     * @returns {Promise<string>} 模型原始输出文本
     */
    const callFlash = async (userText, systemPrompt, signal, maxTokens, modelOverride) => {
      const base = resolveModel()
      const provider = modelOverride && modelOverride.provider ? modelOverride.provider : base.provider
      const model = modelOverride && modelOverride.model ? modelOverride.model : base.model
      // 中转/自定义 provider 的能力表常不声明 reasoning effort "off"，dsh llm 在发出请求前
      // 即抛 UNSUPPORTED_REASONING_EFFORT。先按 off 尝试；被拒则去掉该参数重试一次（回退
      // 尝试忽略 reasoning-delta，避免思考文本污染 SAFE/RISKY 判定文本）。
      const attempts = [
        { reasoningEffort: 'off', collectReasoning: true },
        { reasoningEffort: undefined, collectReasoning: false }
      ]
      let lastError = null
      for (const attempt of attempts) {
        let text = ''
        try {
          for await (const chunk of llm.stream({
            provider,
            model,
            messages: [{ role: 'user', content: [{ type: 'text', text: userText }] }],
            system: systemPrompt,
            temperature: 0,
            ...(attempt.reasoningEffort === undefined ? {} : { reasoningEffort: attempt.reasoningEffort }),
            // 256：结论仅几个词，但模型偶发先输出复述/思考文本，64 会被截断导致解析失败
            maxTokens: maxTokens || 256,
            signal
          })) {
            if (chunk.type === 'text-delta') text += chunk.text
            else if (chunk.type === 'reasoning-delta' && attempt.collectReasoning) text += chunk.text
            else if (chunk.type === 'finish' && (chunk.reason.kind === 'error' || chunk.reason.kind === 'aborted')) {
              const failure = chunk.reason.failure && chunk.reason.failure.message ? chunk.reason.failure.message : chunk.reason.kind
              throw new Error('flash 调用失败: ' + failure)
            }
          }
          return text
        } catch (error) {
          lastError = error
          const failureText = String((error && error.message) || error)
          // 仅对「不支持 reasoning effort」降级到默认 effort 重试；其余错误原样抛出（fail-safe）
          if (!failureText.includes('does not support reasoning effort')) throw error
        }
      }
      throw lastError
    }

    const judgeOnce = async (toolName, mode, justification, signal, toolArgs) => {
      const user = [
        `工具: ${toolName}`,
        `目标沙箱模式: ${mode || '(非越界审批)'}`,
        toolArgs ? `工具调用参数:\n${toolArgs}` : '',
        `操作理由: ${justification || '(无说明)'}`,
        '',
        '请判断：执行该操作是否会造成无法回补的后果或触碰敏感资源？输出 SAFE 或 RISKY:<类别>。'
      ].join('\n')
      const text = await callFlash(user, SYSTEM_PROMPT, signal)
      const trimmed = text.trim().toUpperCase()
      const riskyMatch = trimmed.match(/RISKY\s*[:：]\s*([A-Z_]+)/)
      if (riskyMatch) {
        const category = riskyMatch[1].toLowerCase()
        return { verdict: 'risky', category }
      }
      // 裸 RISKY（无类别，旧协议残留）→ 按中立处理（有计数/裁决兜底）
      if (trimmed.includes('RISKY')) return { verdict: 'risky', category: 'neutral' }
      if (trimmed.includes('SAFE')) return { verdict: 'safe' }
      // 模型表达不确定/无法判断（而非复述 prompt）→ 按中立处理（走确认制，fail-safe）
      if (/无法判断|无法确定|不确定|不能确定|无法评估|UNCERTAIN|CANNOT (JUDGE|DETERMINE|ASSESS)/i.test(text)) {
        return { verdict: 'risky', category: 'neutral' }
      }
      throw new Error('flash 输出无法解析: ' + JSON.stringify(text.slice(0, 120)))
    }

    /**
     * 通用超时 + 重试包装：runFn(signal) 返回结果对象；
     * 超时 abort 并重试 1 次，仍失败 → { failed: true }（调用方按 fail-safe 处理）。
     * judgeOnce 共用；rejection 在 race 内消化（防 unhandled rejection）。
     */
    const withRetry = async (runFn, label) => {
      const timeoutMs = config.judgeTimeoutMs || 20000
      const startedAt = Date.now()
      let attempts = 0
      let lastError = ''
      const failure = (kind) => ({ failed: true, failKind: kind, attempts, elapsedMs: Date.now() - startedAt, lastError })
      const runOnce = async () => {
        attempts += 1
        const controller = new AbortController()
        let timerHandle = null
        const timer = new Promise((resolve) => {
          timerHandle = setTimeout(() => {
            controller.abort(`dsh-approval-gate: ${label} 超时`)
            resolve('timeout')
          }, timeoutMs)
        })
        try {
          const call = runFn(controller.signal)
            .then((r) => ({ ...r, timedOut: false }))
            .catch((error) => ({ judgeError: error }))
          const result = await Promise.race([call, timer.then(() => ({ timedOut: true }))])
          if (result.judgeError) throw result.judgeError
          return result
        } finally {
          clearTimeout(timerHandle)
          controller.abort(`dsh-approval-gate: ${label} 结束`)
        }
      }

      try {
        const first = await runOnce()
        if (!first.timedOut) return first
        console.warn(`[${NAME}] ${label} 超时(${timeoutMs}ms)，重试 1 次`)
      } catch (error) {
        lastError = String((error && error.message) || error)
        console.error(`[${NAME}] ${label} 异常，重试 1 次`, error)
      }
      try {
        const second = await runOnce()
        if (!second.timedOut) return second
        console.warn(`[${NAME}] ${label} 两次超时(${timeoutMs}ms×2)`)
        return failure('timeout')
      } catch (error) {
        lastError = String((error && error.message) || error)
        console.error(`[${NAME}] ${label} 重试仍异常`, error)
        return failure('exception')
      }
    }

    /** flash 风险判定（带超时重试）：失败 → { verdict:'risky', category:'neutral', failed:true }（fail-safe） */
    const judgeWithFlash = async (toolName, mode, justification, toolArgs) => {
      const result = await withRetry((signal) => judgeOnce(toolName, mode, justification, signal, toolArgs), 'flash 判断')
      if (result.failed) {
        return {
          verdict: 'risky', category: 'neutral', timedOut: true, failed: true,
          failKind: result.failKind || 'unknown',
          attempts: result.attempts || 0,
          elapsedMs: result.elapsedMs || 0,
        }
      }
      return result
    }

    ctx.on('approval/request', async (req, next) => {
      // 同一 profile 已有 owner 实例在判定：本实例不抢答，直接交给下游（或 owner）
      if (!isPrimary()) return next()
      // 一旦 await next() 返回，本处理器就“已答复”；此后任何异常都不能再调用一次 next()，
      // 否则同一审批会被下游答复两次（0.9.2 的重复答复隐患）。
      let settledOutcome
      try {
        reloadConfig()
        const session = req.agent && req.agent.session
        if (!session) return next()
        let preset
        try {
          preset = permissionPresets.current(session)
        } catch (error) {
          console.error(`[${NAME}] permissionPresets.current failed`, error)
          return next()
        }
        if (preset !== PRESET_NAME) return next()
        if (req.signal && req.signal.aborted) return next()

        const toolName = String(req.toolName || 'unknown')
        const reason = String(req.reason || '')
        const { mode, justification } = parseReason(reason)
        const sessionId = typeof session.id === 'string' ? session.id : ''
        const callInfo = req && req.callId ? getToolCall(sessionId, String(req.callId)) : null
        const judgeArgs = callInfo && callInfo.arguments ? redactArgs(callInfo.arguments) : ''
        if (judgeArgs) audit(`INPUT   ${toolName} callArgs=${judgeArgs.length}B`)
        // 会话工作目录：相对路径快照解析的基准（DSH SessionHeader.cwd）
        const sessionCwd = (typeof session.cwd === 'string' && session.cwd) ? session.cwd : ''
        // 只从真实 tool 入参提炼可复用的安全命令意图；不可识别/不安全的命令一律 null。
        const commandCtx = commandIntent(toolName, callInfo && callInfo.arguments ? callInfo.arguments : '', sessionCwd)
        const commandPattern = commandCtx ? commandCtx.pattern : ''
        // cd 前缀的命令用真实生效 cwd 记账与匹配（否则记住的规则永远 0 命中）
        const effectiveCwd = (commandCtx && commandCtx.cwd) ? commandCtx.cwd : sessionCwd
        // 规则匹配只认结构化目标路径（来自工具入参的 path 字段）
        const matchTargets = targetPathsForMatch(judgeArgs, sessionCwd)
        // Shadow 模式：命中“本可自动放行”时只记录候选，仍转人工；不写规则/学习/快照
        const shadowMode = config.shadow === true
        // 转人工统一处理：记录 pending → 交下游（web answerer）→ 记录终态事件（关闭提示条）
        const forwardToHuman = async (sid, tName, tMode, rsn, jst, cat, why) => {
          recordApprovalEvent(sid, tName, tMode, rsn, jst, 'manual-pending', { kind: 'manual-pending', category: cat || '', path: why, args: judgeArgs, cwd: effectiveCwd, commandPattern })
          let out
          try {
            out = await next()
            settledOutcome = out
          } catch (error) {
            // 下游答复通道本身失败：按拒绝处理（fail-closed），且不再二次 next()
            console.error(`[${NAME}] 人工审批通道失败，按拒绝处理`, error)
            audit(`FORWARD-FAIL ${tName} mode=${tMode || 'none'} path=${why || ''} → 拒绝（下游异常）`)
            return 'rejected'
          }
          try {
            recordOutcome(sid, tName, tMode, rsn, jst, cat, out, sessionCwd)
            if (out === 'allowed-once') {
              recordApprovalEvent(sid, tName, tMode, rsn, jst, 'manual-approved', { kind: 'manual-approved', category: cat || '', path: why, args: judgeArgs, cwd: effectiveCwd, commandPattern })
            } else if (out === 'rejected') {
              recordApprovalEvent(sid, tName, tMode, rsn, jst, 'manual-rejected', { kind: 'manual-rejected', category: cat || '', path: why, args: judgeArgs, cwd: effectiveCwd, commandPattern })
            }
          } catch (error) { console.error(`[${NAME}] 记录人工裁决结果失败`, error) }
          return out
        }

        // Shadow 候选：记录“如果关闭 Shadow，这次会走哪条自动放行路径”，然后仍转人工。
        // 关键约束：不 touch 规则命中数、不写规则、不生成快照。
        const shadowForward = async (sid, tName, tMode, rsn, jst, cat, path) => {
          recordApprovalEvent(sid, tName, tMode, rsn, jst, 'shadow-candidate', {
            kind: 'shadow-candidate', category: cat || '', path, wouldPath: path,
            args: judgeArgs, cwd: effectiveCwd, commandPattern
          })
          audit(`SHADOW  ${tName} mode=${tMode || 'none'} would=${path} → 人工`)
          return forwardToHuman(sid, tName, tMode, rsn, jst, cat, 'shadow-mode')
        }

        // 0. 配置降级（allowlist.json 损坏被隔离）：规则不可信 → 自动审批全部转人工
        if (configDegraded) {
          audit(`DEGRADED ${toolName} mode=${mode || 'none'} ${configDegradedReason} → 人工`)
          return forwardToHuman(sessionId, toolName, mode, reason, justification, '', 'config-degraded')
        }

        // 1. DENY 层：不可逆危险词 → 转人工（fail-safe，最高优先）
        // 判定文本必须包含真实工具入参与命令意图：只凭 reason（模型自述）会漏掉
        // “理由写得很温和、真实命令是 rm -rf”的情况。
        if (looksDeny(toolName + ' ' + reason + ' ' + judgeArgs + ' ' + commandPattern)) {
          audit(`DENY    ${toolName} mode=${mode || 'none'} args=${judgeArgs.length}B | ${reason.slice(0, 160)}`)
          return forwardToHuman(sessionId, toolName, mode, reason, justification, '', 'deny')
        }

        // 显式“永久人工”规则优先于只读快速路径（Deny 永远不能被便捷路径绕过）。
        // 这里忽略 category 做一次前置匹配，确保带 category 的显式 deny 规则也能拦截便捷路径。
        if (matchRule(config.denyRules, toolName, mode, null, justification, commandCtx, { ignoreCategory: true, argsText: judgeArgs, targetPaths: matchTargets })) {
          audit(`DENYRULE ${toolName} mode=${mode || 'none'} → 人工`)
          return forwardToHuman(sessionId, toolName, mode, reason, justification, '', 'deny-rule')
        }

        // 2. 严格只读快速路径：首次安装即可用，不需要规则/学习/人工确认。
        // 仅限白名单程序、无管道/重定向/命令替换、路径在本次 cwd 内；不写规则/学习/快照。
        if (commandCtx && commandCtx.readOnly) {
          // 只读命令不能借 cd 跳出会话工作区（cd /etc && cat passwd）。
          if (!sessionCwd || !isPathWithin(realPathForCheck(commandCtx.cwd), realPathForCheck(sessionCwd))) {
            audit(`READONLY-OUTSIDE ${toolName} mode=${mode || 'none'} cwd=${commandCtx.cwd} → 人工`)
            return forwardToHuman(sessionId, toolName, mode, reason, justification, '', 'readonly-outside')
          }
          if (shadowMode) return shadowForward(sessionId, toolName, mode, reason, justification, '', 'readonly')
          audit(`READONLY ${toolName} mode=${mode || 'none'} cmd=${commandCtx.pattern} cwd=${commandCtx.cwd}`)
          recordAutoAllow(sessionId, toolName, mode, reason, justification, 'readonly', {
            path: 'readonly', args: judgeArgs, cwd: effectiveCwd, commandPattern, readOnly: true
          })
          return 'allowed-once'
        }

        // 2a. 项目信任：仅 edit/write + 已识别的安全 bash（test/build），且必须在该项目根目录内。
        // 没有 commandCtx 的 push/网络/删除不会被放行。
        const projectRoot = projectTrustHit(toolName, justification, callInfo && callInfo.arguments, commandCtx, sessionCwd)
        if (projectRoot) {
          if (shadowMode) return shadowForward(sessionId, toolName, mode, reason, justification, '', 'project-trust')
          audit(`PROJECT ${toolName} mode=${mode || 'none'} root=${projectRoot} cmd=${commandCtx ? commandCtx.pattern : ''}`)
          recordAutoAllow(sessionId, toolName, mode, reason, justification, 'project-trust', {
            baseDir: sessionCwd, args: judgeArgs, cwd: effectiveCwd, commandPattern,
            projectRoot, path: 'project-trust'
          })
          return 'allowed-once'
        }

        // 2b. 可写根目录信任：一次性配置，范围内的操作直接放行（零点击）
        const trustedRoot = trustHit(toolName, justification, callInfo && callInfo.arguments ? callInfo.arguments : '', commandCtx, sessionCwd)
        if (trustedRoot) {
          if (shadowMode) return shadowForward(sessionId, toolName, mode, reason, justification, '', 'trust')
          audit(`TRUST   ${toolName} mode=${mode || 'none'} root=${trustedRoot}`)
          recordAutoAllow(sessionId, toolName, mode, reason, justification, 'trust', { baseDir: sessionCwd, args: judgeArgs, cwd: effectiveCwd, commandPattern })
          return 'allowed-once'
        }

        // 2. 白名单层：命中规则 → 直接放行（确定性，不过 flash）
        const matchedRule = matchRule(config.allowRules, toolName, mode, null, justification, commandCtx, { argsText: judgeArgs, targetPaths: matchTargets })
        if (matchedRule) {
          if (shadowMode) return shadowForward(sessionId, toolName, mode, reason, justification, '', 'rule')
          touchRuleHit(matchedRule)
          audit(`ALLOW   ${toolName} mode=${mode || 'none'} (rule: ${matchedRule.description || 'matched'}${matchedRule.contains ? ',contains=' + matchedRule.contains : ''}${matchedRule.commandPattern ? ',command=' + matchedRule.commandPattern : ''},hit=${matchedRule.hitCount || 0})`)
          recordAutoAllow(sessionId, toolName, mode, reason, justification, 'rule', { baseDir: sessionCwd, args: judgeArgs, cwd: effectiveCwd, commandPattern })
          return 'allowed-once'
        }

        // 3. flash 判定
        const { verdict, category, timedOut, failed, failKind, attempts: judgeAttempts, elapsedMs: judgeElapsedMs } = await judgeWithFlash(toolName, mode, justification, judgeArgs)

        if (verdict === 'safe') {
          if (shadowMode) return shadowForward(sessionId, toolName, mode, reason, justification, '', 'flash-safe')
          audit(`ALLOW   ${toolName} mode=${mode || 'none'} (flash-safe${timedOut ? '，重试后' : ''})`)
          recordAutoAllow(sessionId, toolName, mode, reason, justification, 'flash-safe', { baseDir: sessionCwd, args: judgeArgs, cwd: effectiveCwd, commandPattern })
          return 'allowed-once'
        }

        const cat = category || 'neutral'

        // 4a. flash 完全失败（超时×2/异常×2）→ 转人工（fail-safe：无法判断绝不自动放行）
        if (failed) {
          audit(`FAILED  ${toolName} mode=${mode || 'none'} attempts=${judgeAttempts || 0} kind=${failKind || 'unknown'} took=${judgeElapsedMs || 0}ms args=${judgeArgs.length}B → 人工 | ${reason.slice(0, 120)}`)
          return forwardToHuman(sessionId, toolName, mode, reason, justification, cat, 'flash-failed')
        }

        // 4b. 硬风险类别（deletion/credential/remote/system/bulk）→ 直接转人工（必须人工确认）
        const hard = config.hardCategories || DEFAULT_HARD_CATEGORIES
        if (hard.includes(cat)) {
          audit(`HARD    ${toolName} mode=${mode || 'none'} category=${cat} → 人工 | ${reason.slice(0, 120)}`)
          return forwardToHuman(sessionId, toolName, mode, reason, justification, cat, 'hard-category')
        }

        // 4c. 协议外类别（模型输出未知类别）→ 判定不可靠，fail-safe 转人工
        if (cat !== 'neutral') {
          audit(`UNKNOWN ${toolName} mode=${mode || 'none'} category=${cat} → 人工 | ${reason.slice(0, 120)}`)
          return forwardToHuman(sessionId, toolName, mode, reason, justification, cat, 'unknown-category')
        }

        // 4d. denyRules 命中（此前用户裁决拒绝过的 key）→ 直接转人工（拒绝优先于沉淀）
        if (matchRule(config.denyRules, toolName, mode, cat, justification, commandCtx, { ignoreCategory: true, argsText: judgeArgs, targetPaths: matchTargets })) {
          audit(`DENYRULE ${toolName} mode=${mode || 'none'} category=${cat} → 人工 | ${reason.slice(0, 120)}`)
          return forwardToHuman(sessionId, toolName, mode, reason, justification, cat, 'deny-rule')
        }

        // 4d-2. bash 有真实入参但无法识别为安全命令意图 → 直接人工，不自动放行。
        // 否则 `npm publish` 会以泛词 fingerprint 被误判为可复用操作；用户显式规则不受影响。
        if (toolName === 'bash' && callInfo && !commandCtx) {
          audit(`UNVERIFIED-BASH ${mode || 'none'} → 人工（命令意图不可复用）| ${reason.slice(0, 120)}`)
          return forwardToHuman(sessionId, toolName, mode, reason, justification, cat, 'command-unverified')
        }

        // 4e. 历史沉淀规则（0.8 及更早版本生成的带 category 规则）→ 直接放行
        const learnedRule = matchRule(config.allowRules, toolName, mode, cat, justification, commandCtx, { argsText: judgeArgs })
        if (learnedRule) {
          if (shadowMode) return shadowForward(sessionId, toolName, mode, reason, justification, cat, 'learned')
          touchRuleHit(learnedRule)
          audit(`ALLOW   ${toolName} mode=${mode || 'none'} (rule: ${learnedRule.description || '沉淀规则'}${learnedRule.contains ? ',contains=' + learnedRule.contains : ''},hit=${learnedRule.hitCount || 0})`)
          recordAutoAllow(sessionId, toolName, mode, reason, justification, 'learned', { baseDir: sessionCwd, args: judgeArgs, cwd: effectiveCwd, commandPattern })
          return 'allowed-once'
        }

        // 4f. 中立类别（neutral）：Flash 判不出 SAFE 与硬风险 → 人工裁决。
        //     被拒绝的同类操作升级为永久人工规则（denyRules），下次走 4d 不再重复询问。
        const fingerprint = commandPattern || extractOperationFingerprint(justification)
        audit(`MANUAL  ${toolName} mode=${mode || 'none'} category=${cat} → 人工 | ${reason.slice(0, 120)}`)
        const outcome = await forwardToHuman(sessionId, toolName, mode, reason, justification, cat, 'neutral-confirm')
        if (outcome === 'rejected') {
          const rule = buildRule(toolName, mode, cat, fingerprint, commandCtx, '', 'user')
          if (!hasRule(config.denyRules, rule)) {
            config.denyRules.push(rule)
            if (saveConfig()) audit(`DENYRULE ${toolName} mode=${mode || 'none'} 被人工拒绝，已升级永久人工 ${JSON.stringify(rule)}`)
            else console.error(`[${NAME}] 拒绝规则写入失败，本次仅内存生效`)
          }
        }
        return outcome

      } catch (error) {
        console.error(`[${NAME}] 判断过程出错，回退人工`, error)
        // 已把结果答复给宿主（await next() 已返回）时绝不能再调用一次 next()
        if (settledOutcome !== undefined) return settledOutcome
        return next()
      }
    }, { prepend: true })

    try {
      const w = scanOverbroadRules()
      const n = (w.allowRules || []).length + (w.trustRoots || []).length
      if (n > 0) audit(`SCAN ${n} 条可能过宽的规则/信任目录（见设置页 ⑤ 规则库）`)
    } catch (error) { /* 扫描失败不影响挂载 */ }

    console.log(`[${NAME}] v3 已挂载：DENY→白名单→denyRules→flash(SAFE/硬类别/中立)→人工裁决（配置: ${ALLOWLIST_PATH}）`)
  },
}
