// Smoke tests for the dsh-approval-gate fork.
// Runs without DSH: uses a temporary DSH_HOME so the plugin's top-level
// config initialization cannot touch the real profile.
import { mkdtempSync, readFileSync, existsSync, mkdirSync, writeFileSync, readdirSync, appendFileSync, symlinkSync, realpathSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { runInNewContext } from 'node:vm'

process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'dsh-approval-gate-test-'))
// 权限预设写入的是“当前 profile”的补丁层，不能再写死 profiles/web。
const testProfileDir = join(process.env.DSH_HOME, 'profiles', 'desktop')
mkdirSync(testProfileDir, { recursive: true })
writeFileSync(join(testProfileDir, 'package.json'), '{}')
writeFileSync(join(testProfileDir, 'cordis.patch.yml'), `- id: permission
  name: '@deepseek-ai/dsh-permission-presets'
  config:
    presets:
      read-only:
        sandbox: read-only
        approval: ask
`, 'utf8')
// Desktop 主进程不设置 DSH_PROFILE_DIR，只把 profile 目录作为 argv 传入；
// 这里模拟该启动方式，验证插件能从 argv 识别当前 profile。
delete process.env.DSH_PROFILE
delete process.env.DSH_PROFILE_DIR
process.argv.push(testProfileDir)

const mod = await import('../src/index.mjs')
const plugin = mod.default

assert.equal(plugin.name, 'dsh-moongate', 'plugin name')
assert.equal(typeof plugin.apply, 'function', 'plugin apply function')
assert.ok(Array.isArray(plugin.inject), 'plugin inject list')
for (const service of ['llm', 'approval', 'permissionPresets', 'agentDefaultModel', 'webServer']) {
  assert.ok(plugin.inject.includes(service), `inject includes ${service}`)
}
assert.ok(!plugin.inject.includes('timer'), 'host no longer depends on the renamed DSH timer service')

const client = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
assert.ok(client.includes("id: 'dsh-moongate'"), 'client module id matches package name')
assert.ok(client.includes('function T(zh, en)'), 'client has i18n helper')
for (const marker of ['记住这次操作', '取消记住', '⑤ 规则库', '拒绝计数', '参数：', '自动沉淀', 'Shadow 候选', '行内编辑', '按项目 / 目录', 'Approval audit', '只读命令', '项目信任', '知道了', '默认策略已生效', '以后项目内', 'ag-set-collapsed', '界面语言', 'Follow system']) {
  assert.ok(client.includes(marker), `client bundle contains ${marker}`)
}
assert.ok(client.includes("className: 'ag-set', onClick: toggleSettingCard"), 'settings root wires collapse handler')
assert.ok(!client.includes("slots.inject('settings.section'"), 'settings section entry removed')
assert.ok(!client.includes("inject: ['timer']"), 'client no longer depends on the renamed DSH timer service')

// 客户端注册回归（v0.9.7）：DSH 0.4 的 slots 服务由 dsh-client-ui-renderer 延迟提供。
// 插件必须声明 inject ['slots']，并在注入就绪后用 ctx.slots 注册；0.9.6 用空 inject +
// ctx.get('slots')，服务未就绪时静默跳过，导致「审批」tab 和提示条消失。
let clientEntry = null
{
  const fakeReact = new Proxy({ createElement: () => null, Fragment: 'fragment' }, { get: (t, k) => (k in t ? t[k] : () => null) })
  const fakeEl = () => ({ setAttribute() {}, style: {}, appendChild() {}, removeChild() {}, addEventListener() {}, removeEventListener() {}, querySelectorAll: () => [], querySelector: () => null, parentNode: null })
  const clientSandbox = {
    window: { __ModuleLoader__: { load(entry) { clientEntry = entry } }, addEventListener() {}, removeEventListener() {}, matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) },
    document: { createElement: fakeEl, createElementNS: fakeEl, head: { appendChild() {}, removeChild() {} }, body: { appendChild() {}, removeChild() {} }, documentElement: { style: {} }, getElementById: () => null, querySelectorAll: () => [], querySelector: () => null, addEventListener() {}, removeEventListener() {} },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    navigator: { language: 'zh-CN', platform: 'MacIntel', userAgent: 'node' },
    console, setTimeout, clearTimeout, setInterval, clearInterval,
    requestAnimationFrame: (fn) => setTimeout(fn, 0), cancelAnimationFrame: clearTimeout,
    fetch: async () => ({ ok: true, json: async () => ({}) }),
    location: { href: 'http://localhost/', origin: 'http://localhost' },
    history: { replaceState() {} },
    MutationObserver: class { observe() {} disconnect() {} },
  }
  runInNewContext(client, clientSandbox, { filename: 'client.js' })
  assert.equal(clientEntry && clientEntry.id, 'dsh-moongate', 'client registers a module entry')
  const clientExports = clientEntry.factory((name) => {
    if (name === 'react') return fakeReact
    throw new Error('unexpected client require: ' + name)
  })
  const clientPlugin = clientExports.default
  assert.ok(clientPlugin && typeof clientPlugin.apply === 'function', 'client exports plugin apply')
  assert.deepEqual([...clientExports.inject], ['slots'], 'client module inject declares slots')
  assert.deepEqual([...clientPlugin.inject], ['slots'], 'client plugin inject declares slots')
  const registered = []
  const slots = {
    inject(name, callback) {
      assert.ok(['conversation.input.dock', 'conversation.view'].includes(name), `client injects known slot ${name}`)
      callback()
    },
    register(options) {
      registered.push(options && options.id)
      return function () {}
    },
  }
  // 模拟 DSH 0.4 注入就绪后的上下文：ctx.slots 可用，而旧的 ctx.get('slots') 仍是 undefined。
  const clientCtx = {
    slots,
    get() { return undefined },
    effect(fn) { const dispose = fn(); if (typeof dispose === 'function') dispose() },
  }
  await clientPlugin.apply(clientCtx)
  assert.deepEqual(registered, ['dsh-approval-gate.notice', 'dsh-approval-gate.history'], 'client registers notice and history slots once slots is injected')
}

// Shadow 模式行为：开启时只记录候选并转人工，不写规则命中；关闭时恢复正常自动放行。
const dataDir = join(process.env.DSH_HOME, 'auto-approve')
const allowlistPath = join(dataDir, 'allowlist.json')
const eventsPath = join(dataDir, 'events.jsonl')
mkdirSync(dataDir, { recursive: true })
const cwd = join(process.env.DSH_HOME, 'project')
mkdirSync(cwd, { recursive: true })
writeFileSync(allowlistPath, JSON.stringify({
  version: 3,
  shadow: true,
  allowRules: [{ mode: 'workspace-write' }]
}), 'utf8')

let flashReply = 'SAFE'
let flashQueue = []
let lastPrompt = ''
let flashHang = false
const handlers = new Map()
const routes = new Map()
// 准入模拟：0.3 用 connection.admit()，0.2 用 connection.requestRejection()；
// 两者都没有时插件回落本地 loopback 围栏。测试里切换 connectionMock 覆盖各契约。
let connectionMock = {
  admit: () => ({ peer: { kind: 'browser' } }),
}
// 复刻 DSH 0.3 cordis traceable 代理的行为：插件主上下文没有注入 connection.authentication 时，
// 直接拿到的 connection.admit() 会抛 `cannot get property "connection.authentication" without inject`；
// 只有经 ctx.inject([...]) 得到的子上下文才能拿到可用的 connection.admit（0.9.5 修的就是这个）。
let injectedAdmissionContext = null
const ctx = {
  llm: {
    stream: async function* (req) {
      lastPrompt = String(req && req.messages && req.messages[0] && req.messages[0].content && req.messages[0].content[0] && req.messages[0].content[0].text || '')
      if (flashHang) { await new Promise(() => {}); return }
      const text = flashQueue.length ? flashQueue.shift() : flashReply
      yield { type: 'text-delta', text }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  },
  permissionPresets: { current: () => 'auto-approve' },
  get: (name) => {
    if (name !== 'connection' || !connectionMock) return null
    const direct = Object.create(connectionMock)
    if (typeof connectionMock.admit === 'function') {
      direct.admit = () => { throw new Error('cannot get property "connection.authentication" without inject') }
    }
    return direct
  },
  inject: (deps, callback) => {
    const injected = {
      get: (name) => (name === 'connection' && connectionMock ? connectionMock : null),
    }
    const dispose = typeof callback === 'function' ? callback(injected) : undefined
    injectedAdmissionContext = { deps: Array.from(deps || []), ctx: injected }
    return () => {
      if (typeof dispose === 'function') dispose()
      if (injectedAdmissionContext && injectedAdmissionContext.ctx === injected) injectedAdmissionContext = null
    }
  },
  on: (name, fn) => { handlers.set(name, fn); return () => {} },
  effect: (fn) => { const dispose = fn(); return () => { if (typeof dispose === 'function') dispose() } },
  webServer: { register: (spec) => { routes.set(spec.path, spec.handler); return () => {} } },
}
plugin.apply(ctx)
const approval = handlers.get('approval/request')
assert.equal(typeof approval, 'function', 'approval handler registered')
// 0.3 回归：admit 必须由注入了 connection.authentication 的子上下文调用，否则 cordis 抛 without inject → 500
assert.ok(injectedAdmissionContext && injectedAdmissionContext.deps.includes('connection') && injectedAdmissionContext.deps.includes('connection.authentication'), 'apply() 动态注入 connection.authentication 供 admit() 使用')

// 调规则 API：用最小 req/res 模拟 WebServer，验证行内编辑走真实 HTTP 路径。
const callApi = async (path, method, body) => {
  const [routePath] = String(path).split('?')
  const handler = routes.get(routePath)
  assert.equal(typeof handler, 'function', 'route registered: ' + routePath)
  const req = new EventEmitter()
  req.method = method
  req.url = path
  // 插件路由走同源准入围栏：模拟浏览器的 Host / Sec-Fetch-Site
  req.headers = { host: '127.0.0.1:1234', 'sec-fetch-site': 'same-origin' }
  if (body !== undefined) {
    req.on('data', () => {})
    process.nextTick(() => {
      req.emit('data', Buffer.from(JSON.stringify(body)))
      req.emit('end')
    })
  } else {
    process.nextTick(() => req.emit('end'))
  }
  let status = 0
  let text = ''
  const res = { writeHead: (code) => { status = code }, end: (chunk) => { text = String(chunk || '') } }
  await handler(req, res)
  return { status, text, json: text ? JSON.parse(text) : null }
}

// 准入：优先宿主准入 API（0.3 admit / 0.2 requestRejection）；无 API 时回落本地 loopback 围栏
const probeFence = async () => {
  const handler = routes.get('/api/auto-approve/rules')
  const req = new EventEmitter()
  req.method = 'GET'
  req.url = '/api/auto-approve/rules'
  req.headers = {}
  process.nextTick(() => req.emit('end'))
  let status = 0
  const res = { writeHead: (code) => { status = code }, end: () => {} }
  await handler(req, res)
  return status
}
assert.equal(await probeFence(), 200, 'sanctioned admission allows the panel request')
// 0.3 契约：admit() → { rejection }
connectionMock = { admit: () => ({ rejection: 401 }) }
assert.equal(await probeFence(), 401, 'host rejection status is propagated')
connectionMock = { admit: () => ({ rejection: 403 }) }
assert.equal(await probeFence(), 403, 'cross-site rejection status is propagated')
// 0.3 契约：admit() → { peer } 放行
connectionMock = { admit: (req) => ({ peer: { kind: 'browser', headers: req.headers } }) }
assert.equal(await probeFence(), 200, '0.3 peer admission allows the panel request')
// 0.3 契约：admit() 抛错 fail-closed
connectionMock = { admit: () => { throw new Error('boom') } }
assert.equal(await probeFence(), 500, 'admit exception fails closed')
// 0.3 契约：既无 peer 也无 rejection fail-closed
connectionMock = { admit: () => ({}) }
assert.equal(await probeFence(), 503, 'admit without peer/rejection fails closed')
// 0.2 契约：requestRejection 依旧兼容
connectionMock = { requestRejection: () => 401 }
assert.equal(await probeFence(), 401, '0.2 requestRejection still propagates status')
connectionMock = { requestRejection: () => undefined }
assert.equal(await probeFence(), 200, '0.2 requestRejection allow path')
// 无任何准入 API：回落本地 loopback 围栏（空 Host 视为非本地 → 403，既不裸奔也不 503）
const originalGet = ctx.get
ctx.get = () => null
assert.equal(await probeFence(), 403, 'missing connection service uses loopback fence')
ctx.get = () => { throw new Error('boom') }
// 服务读取自身失败 = 宿主内部异常 → 500（仍是 fail-closed，不会裸放行）
assert.equal(await probeFence(), 500, 'connection lookup error fails closed')
connectionMock = { requestRejection: () => { throw new Error('boom') } }
ctx.get = () => connectionMock
assert.equal(await probeFence(), 500, 'requestRejection exception fails closed')
ctx.get = originalGet
connectionMock = { admit: () => ({ peer: { kind: 'browser' } }) }

// 一键配置权限预设必须写入当前 profile（desktop），而不是硬编码的 profiles/web。
const setupBefore = await callApi('/api/auto-approve/setup', 'GET')
assert.equal(setupBefore.status, 200, 'setup endpoint registered')
assert.equal(setupBefore.json.configured, false, 'preset initially absent')
assert.equal(setupBefore.json.patchPath, join(testProfileDir, 'cordis.patch.yml'), 'setup targets the profile from argv')
assert.equal(setupBefore.json.profile, 'desktop', 'setup reports the detected profile')
// 运行时预设表（permissionPresets.names）：bundle 自带 auto-approve 时直接算已生效，
// 不能因为 profile 文本里没有就误报未配置，也不能在 POST /setup 时往 profile 写重复条目。
ctx.permissionPresets.names = ['read-only', 'workspace-write', 'danger-full-access', 'auto-approve']
const setupRuntime = await callApi('/api/auto-approve/setup', 'GET')
assert.equal(setupRuntime.json.configured, true, 'bundle-provided preset counts as configured')
assert.equal(setupRuntime.json.inRuntime, true, 'inRuntime reflects permissionPresets.names')
assert.equal(setupRuntime.json.inProfile, false, 'inProfile still reflects the profile text')
assert.equal(setupRuntime.json.needsRestart, false, 'preset already live in runtime needs no restart')
const setupNoop = await callApi('/api/auto-approve/setup', 'POST')
assert.equal(setupNoop.json.status, 'already', 'POST /setup is a no-op when the runtime preset table already has auto-approve')
assert.ok(!readFileSync(join(testProfileDir, 'cordis.patch.yml'), 'utf8').includes('auto-approve:'), 'no duplicate preset is written to the profile')
assert.equal((await callApi('/api/auto-approve/rules', 'GET')).json.setup.configured, true, 'rules snapshot carries runtime-aware setup state')
delete ctx.permissionPresets.names
assert.equal((await callApi('/api/auto-approve/setup', 'GET')).json.configured, false, 'without runtime names the profile text is the fallback')
const setupPost = await callApi('/api/auto-approve/setup', 'POST')
assert.equal(setupPost.status, 200, 'setup POST works')
assert.equal(setupPost.json.status, 'added-preset', 'setup inserts preset')
assert.equal(setupPost.json.needRestart, true, 'setup asks for restart')
assert.ok(readFileSync(join(testProfileDir, 'cordis.patch.yml'), 'utf8').includes('auto-approve:'), 'preset written to the active profile')
assert.ok(!existsSync(join(process.env.DSH_HOME, 'profiles', 'web', 'cordis.patch.yml')), 'setup does not write profiles/web')
const setupAgain = await callApi('/api/auto-approve/setup', 'POST')
assert.equal(setupAgain.json.status, 'already', 'setup is idempotent')
// 已写入 profile 但运行时还没加载（刚点完一键初始化）→ needsRestart，提示用户重启 DSH
ctx.permissionPresets.names = ['read-only']
const setupPending = await callApi('/api/auto-approve/setup', 'GET')
assert.equal(setupPending.json.inProfile, true, 'preset present in the profile text')
assert.equal(setupPending.json.inRuntime, false, 'preset not yet loaded by the running host')
assert.equal(setupPending.json.needsRestart, true, 'UI can tell the user a restart is pending')
assert.equal(setupPending.json.configured, false, 'not usable until restart')
delete ctx.permissionPresets.names
assert.equal((await callApi('/api/auto-approve/setup', 'GET')).json.configured, true, 'text fallback reports configured once names is unavailable')

const initialRules = await callApi('/api/auto-approve/rules', 'GET')
assert.equal(initialRules.status, 200, 'rules endpoint during onboarding test')
assert.equal(initialRules.json.config.shadow, true, 'shadow fixture honored')
assert.equal(initialRules.json.config.selfLearn, undefined, 'self-learning config removed')
assert.equal(initialRules.json.graduation, undefined, 'graduation view removed')
// 规则写入校验：danger-full-access 必须是确定性约束，自由文本 contains 不能再整类放行
const addRule = (value) => callApi('/api/auto-approve/rules', 'POST', { op: 'add', kind: 'allowRules', value })
assert.equal((await addRule({ mode: 'danger-full-access' })).status, 400, 'danger rule without tool is refused')
assert.equal((await addRule({ tool: 'bash', mode: 'danger-full-access', contains: 'rm' })).status, 400, 'free-text danger rule is refused')
assert.equal((await addRule({ tool: 'read', argsContains: 'abc' })).status, 400, 'non-boolean argsContains is refused')
assert.equal((await addRule({ tool: 'bash', mode: 'danger-full-access', commandPattern: 'echo hi', cwdPrefix: '/tmp/x' })).status, 200, 'command+cwd danger rule accepted')
assert.equal((await addRule({ tool: 'edit', mode: 'danger-full-access', contains: '/tmp/a/b/c.txt', argsContains: true })).status, 200, 'absolute-path danger rule accepted')

const onboard = await callApi('/api/auto-approve/rules', 'POST', { op: 'set', kind: 'onboarded', value: true })
assert.equal(onboard.status, 200, 'onboarding dismissal accepted')
assert.equal((await callApi('/api/auto-approve/rules', 'GET')).json.config.onboarded, true, 'onboarding dismissal persists')

let nextCalls = 0
const nextAllowed = async () => { nextCalls += 1; return 'allowed-once' }
const nextRejected = async () => 'rejected'
const expectManualBash = async (sid, callId, command, label) => {
  feedToolCall(sid, callId, command)
  nextCalls = 0
  const out = await approval(bashRequest(sid, callId, command), nextAllowed)
  assert.equal(out, 'allowed-once')
  assert.equal(nextCalls, 1, label)
}
const request = {
  agent: { session: { id: 'shadow-test', cwd } },
  toolName: 'write',
  reason: 'escalate sandbox to workspace-write: write ' + join(cwd, 'note.txt'),
}
const shadowOut = await approval(request, nextAllowed)
assert.equal(shadowOut, 'allowed-once')
assert.equal(nextCalls, 1, 'shadow candidate still asks the human')

const events = readFileSync(eventsPath, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
const candidate = events.find((ev) => ev.kind === 'shadow-candidate')
assert.ok(candidate, 'shadow candidate recorded')
assert.equal(candidate.wouldPath, 'rule', 'candidate records would-be path')
assert.equal(candidate.cwd, cwd, 'candidate records cwd')
assert.equal(events.filter((ev) => ev.kind === 'auto').length, 0, 'shadow writes no auto event')
const afterShadow = JSON.parse(readFileSync(allowlistPath, 'utf8'))
assert.equal(afterShadow.allowRules[0].hitCount || 0, 0, 'shadow does not touch rule hit count')
const snapsDir = join(dataDir, 'snapshots')
assert.ok(!existsSync(snapsDir) || readdirSync(snapsDir).length === 0, 'shadow writes no snapshots')

writeFileSync(allowlistPath, JSON.stringify(Object.assign({}, afterShadow, { shadow: false })), 'utf8')
nextCalls = 0
const autoOut = await approval(request, nextAllowed)
assert.equal(autoOut, 'allowed-once')
assert.equal(nextCalls, 0, 'normal rule hit auto-allows without human')
const eventsAfter = readFileSync(eventsPath, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
const last = eventsAfter[eventsAfter.length - 1]
assert.equal(last.kind, 'auto')
assert.equal(last.verdict, 'rule')
assert.equal(last.cwd, cwd, 'auto event records cwd')
assert.equal(JSON.parse(readFileSync(allowlistPath, 'utf8')).allowRules[0].hitCount, 1, 'normal rule hit increments')

// flash-safe 分支：无规则命中、判定 SAFE 时也只记录候选，不自动放行
const readEvents = () => readFileSync(eventsPath, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
const requestFor = (sid) => ({ ...request, agent: { session: { id: sid, cwd } } })
const autoBeforeFlash = readEvents().filter((ev) => ev.kind === 'auto').length
writeFileSync(allowlistPath, JSON.stringify({ version: 3, shadow: true, allowRules: [] }), 'utf8')
flashReply = 'SAFE'
nextCalls = 0
const flashOut = await approval(requestFor('shadow-flash-test'), nextAllowed)
assert.equal(flashOut, 'allowed-once')
assert.equal(nextCalls, 1, 'flash-safe shadow still asks the human')
const flashEvents = readEvents()
const flashCandidate = flashEvents.filter((ev) => ev.kind === 'shadow-candidate').pop()
assert.equal(flashCandidate.wouldPath, 'flash-safe', 'flash-safe candidate path')
assert.equal(flashCandidate.cwd, cwd, 'flash-safe candidate records cwd')
assert.equal(flashEvents.filter((ev) => ev.kind === 'auto').length, autoBeforeFlash, 'flash-safe shadow writes no auto event')

// learned 分支：命中带 category 的沉淀规则时也只记录候选
writeFileSync(allowlistPath, JSON.stringify({
  version: 3,
  shadow: true,
  allowRules: [{ tool: 'write', mode: 'workspace-write', category: 'neutral', description: 'learned test' }]
}), 'utf8')
flashReply = 'RISKY:neutral'
nextCalls = 0
const learnedOut = await approval(requestFor('shadow-learned-test'), nextAllowed)
assert.equal(learnedOut, 'allowed-once')
assert.equal(nextCalls, 1, 'learned shadow still asks the human')
const learnedEvents = readEvents()
const learnedCandidate = learnedEvents.filter((ev) => ev.kind === 'shadow-candidate').pop()
assert.equal(learnedCandidate.wouldPath, 'learned', 'learned candidate path')
assert.equal(learnedCandidate.cwd, cwd, 'learned candidate records cwd')
assert.equal(learnedEvents.filter((ev) => ev.kind === 'auto').length, autoBeforeFlash, 'learned shadow writes no auto event')
assert.equal(JSON.parse(readFileSync(allowlistPath, 'utf8')).allowRules[0].hitCount || 0, 0, 'learned shadow does not touch hit count')

const sessionEvent = handlers.get('session/event')
assert.equal(typeof sessionEvent, 'function', 'session/event handler registered')
const bashRequest = (sid, callId, command) => ({
  agent: { session: { id: sid, cwd } },
  toolName: 'bash',
  reason: 'escalate sandbox to workspace-write: ' + command,
  callId,
})
const feedToolCall = (sid, callId, command) => sessionEvent(
  { id: sid },
  { type: 'tool/call', data: { callId, name: 'bash', arguments: JSON.stringify({ command }) } }
)
const feedToolCallTool = (sid, callId, name, args) => sessionEvent(
  { id: sid },
  { type: 'tool/call', data: { callId, name, arguments: JSON.stringify(args) } }
)

// 只读符号链接：软链指向 cwd 外时必须转人工。
const readonlyOutside = join(process.env.DSH_HOME, 'readonly-outside.txt')
writeFileSync(readonlyOutside, 'secret\n', 'utf8')
const readonlyLinkFile = join(cwd, 'link-read.txt')
if (!existsSync(readonlyLinkFile)) symlinkSync(readonlyOutside, readonlyLinkFile)
const readonlyLinkDir = join(cwd, 'link-dir')
if (!existsSync(readonlyLinkDir)) symlinkSync(process.env.DSH_HOME, readonlyLinkDir)
const readonlySubDir = join(cwd, 'real-sub')
mkdirSync(readonlySubDir, { recursive: true })
const readonlySubLink = join(cwd, 'sub-link')
if (!existsSync(readonlySubLink)) symlinkSync(readonlySubDir, readonlySubLink)

// 只读快速路径：git status 这类严格只读命令首次安装即可自动放行；sed -i / 越界路径仍转人工。
writeFileSync(allowlistPath, JSON.stringify({
  version: 3,
  riskyThreshold: 1,
  semanticReuse: false,
  shadow: false,
  sessionMemory: false,
  allowRules: []
}), 'utf8')
flashReply = 'RISKY:neutral'
nextCalls = 0
feedToolCall('readonly-test', 'call-readonly-1', 'git status --short')
const readonlyOut = await approval(bashRequest('readonly-test', 'call-readonly-1', 'git status --short'), nextAllowed)
assert.equal(readonlyOut, 'allowed-once')
assert.equal(nextCalls, 0, 'strict read-only command auto-allows without human')
const readonlyAuto = readEvents().filter((ev) => ev.kind === 'auto' && ev.path === 'readonly').pop()
assert.ok(readonlyAuto, 'read-only auto event recorded')
assert.equal(readonlyAuto.verdict, 'readonly')
assert.equal(readonlyAuto.cwd, cwd)
assert.deepEqual(readonlyAuto.files, [], 'read-only event does not snapshot files')

// 显式永久人工规则优先于只读快速路径。
writeFileSync(allowlistPath, JSON.stringify({
  version: 3,
  shadow: false,
  denyRules: [{ tool: 'bash', category: 'neutral', commandPattern: 'git status' }],
  allowRules: []
}), 'utf8')
nextCalls = 0
feedToolCall('readonly-test', 'call-readonly-deny', 'git status --short')
const readonlyDenyOut = await approval(bashRequest('readonly-test', 'call-readonly-deny', 'git status --short'), nextAllowed)
assert.equal(readonlyDenyOut, 'allowed-once')
assert.equal(nextCalls, 1, 'explicit deny rule beats read-only fast path')

writeFileSync(allowlistPath, JSON.stringify({
  version: 3,
  shadow: false,
  allowRules: []
}), 'utf8')
nextCalls = 0
feedToolCall('readonly-test', 'call-readonly-2', 'sed -i s/a/b/ note.txt')
const sedOut = await approval(bashRequest('readonly-test', 'call-readonly-2', 'sed -i s/a/b/ note.txt'), nextAllowed)
assert.equal(sedOut, 'allowed-once')
assert.equal(nextCalls, 1, 'sed -i is not read-only and asks human')

nextCalls = 0
feedToolCall('readonly-test', 'call-readonly-3', 'cat /etc/passwd')
const outsideOut = await approval(bashRequest('readonly-test', 'call-readonly-3', 'cat /etc/passwd'), nextAllowed)
assert.equal(outsideOut, 'allowed-once')
assert.equal(nextCalls, 1, 'read outside cwd asks human')

nextCalls = 0
feedToolCall('readonly-test', 'call-readonly-4', 'ls ..')
const parentOut = await approval(bashRequest('readonly-test', 'call-readonly-4', 'ls ..'), nextAllowed)
assert.equal(parentOut, 'allowed-once')
assert.equal(nextCalls, 1, 'parent directory listing asks human')

nextCalls = 0
feedToolCall('readonly-test', 'call-readonly-5', 'cat $HOME/.ssh/id_rsa')
const varOut = await approval(bashRequest('readonly-test', 'call-readonly-5', 'cat $HOME/.ssh/id_rsa'), nextAllowed)
assert.equal(varOut, 'allowed-once')
assert.equal(nextCalls, 1, 'shell variable expansion asks human')

// 只读解析器绕过：执行外部程序 / 原地写 / 外部 config；都必须转人工。
await expectManualBash('readonly-test', 'call-readonly-pre', 'rg --pre=/tmp/evil foo', 'rg --pre must ask human')
await expectManualBash('readonly-test', 'call-readonly-pager', 'git grep -O --open-files-in-pager="touch /tmp/x" foo', 'git grep pager must ask human')
await expectManualBash('readonly-test', 'call-readonly-sort', 'sort --compress-program=/tmp/evil f', 'sort compress-program must ask human')
await expectManualBash('readonly-test', 'call-readonly-sed', 'sed -ni s/a/b/ f', 'combined sed -ni must ask human')
await expectManualBash('readonly-test', 'call-readonly-cfg', 'git config -e', 'git config -e must ask human')
await expectManualBash('readonly-test', 'call-readonly-remote', 'git remote set-branches origin main', 'git remote set-branches must ask human')
await expectManualBash('readonly-test', 'call-readonly-upstream', 'git branch --set-upstream-to=origin/main', 'git branch set-upstream must ask human')
await expectManualBash('readonly-test', 'call-readonly-upstreamabbr', 'git branch --set-upstream-t=origin/main', 'git branch set-upstream abbreviation must ask human')
await expectManualBash('readonly-test', 'call-readonly-unsetup', 'git branch --unset-up', 'git branch unset-upstream abbreviation must ask human')
await expectManualBash('readonly-test', 'call-readonly-editd', 'git branch --edit-d', 'git branch edit-description abbreviation must ask human')
await expectManualBash('readonly-test', 'call-readonly-cd', 'cd /etc && cat passwd', 'cd outside session cwd must ask human')
await expectManualBash('readonly-test', 'call-readonly-gitO', "git grep -O'touch /tmp/x' needle", 'git grep attached -O must ask human')
await expectManualBash('readonly-test', 'call-readonly-gitnO', "git grep -nO'touch /tmp/x' needle", 'git grep combined -O must ask human')
await expectManualBash('readonly-test', 'call-readonly-gitopen', "git grep --open='touch /tmp/x' needle", 'git grep --open abbreviation must ask human')
await expectManualBash('readonly-test', 'call-readonly-gitopenf', "git grep --open-files='touch /tmp/x' needle", 'git grep --open-files abbreviation must ask human')
await expectManualBash('readonly-test', 'call-readonly-gitgrepf', 'git grep -f /etc/passwd', 'git grep -f must ask human')
await expectManualBash('readonly-test', 'call-readonly-gitgrepfile', 'git grep --file=/etc/passwd', 'git grep --file must ask human')
await expectManualBash('readonly-test', 'call-readonly-blamecontents', 'git blame --contents=/etc/passwd a.txt', 'git blame --contents must ask human')
await expectManualBash('readonly-test', 'call-readonly-blameignore', 'git blame --ignore-revs-file=/etc/passwd a.txt', 'git blame --ignore-revs-file must ask human')
await expectManualBash('readonly-test', 'call-readonly-blameS', 'git blame -S /etc/passwd a.txt', 'git blame -S must ask human')
await expectManualBash('readonly-test', 'call-readonly-lsfilesX', 'git ls-files -X /etc/passwd', 'git ls-files -X must ask human')
await expectManualBash('readonly-test', 'call-readonly-lsfilesexclude', 'git ls-files --exclude-from=/etc/passwd', 'git ls-files --exclude-from must ask human')
await expectManualBash('readonly-test', 'call-readonly-gitop', "git grep --op='touch /tmp/x' needle", 'git grep shortest --op abbreviation must ask human')
await expectManualBash('readonly-test', 'call-readonly-gitope', "git grep --ope='touch /tmp/x' needle", 'git grep shortest --ope abbreviation must ask human')
await expectManualBash('readonly-test', 'call-readonly-sedf', 'sed -n -f x.pat note.txt', 'sed -f script file must ask human')
await expectManualBash('readonly-test', 'call-readonly-sedfile', 'sed -n --file=x.pat note.txt', 'sed --file script must ask human')
await expectManualBash('readonly-test', 'call-readonly-sedinp', 'sed -n --in-p=s/a/b/ note.txt', 'sed --in-p abbreviation must ask human')
await expectManualBash('readonly-test', 'call-readonly-sedexp', "sed -n --exp='s/a/b/w out' note.txt", 'sed --exp abbreviation must ask human')
await expectManualBash('readonly-test', 'call-readonly-sedi1', 'sed -n --i=s/a/b/ note.txt', 'sed shortest --i abbreviation must ask human')
await expectManualBash('readonly-test', 'call-readonly-sede1', "sed -n --e='s/a/b/w out' note.txt", 'sed shortest --e abbreviation must ask human')
await expectManualBash('readonly-test', 'call-readonly-sedfi1', 'sed -n --fi=x.pat note.txt', 'sed shortest --fi abbreviation must ask human')
await expectManualBash('readonly-test', 'call-readonly-sorto', 'sort -ro out.txt f', 'sort attached -o must ask human')
await expectManualBash('readonly-test', 'call-readonly-sortT', 'sort -T/tmp f', 'sort attached -T must ask human')
await expectManualBash('readonly-test', 'call-readonly-sortout', 'sort --out=out.txt f', 'sort --out abbreviation must ask human')
await expectManualBash('readonly-test', 'call-readonly-sortcomp', 'sort --comp=./x f', 'sort --comp abbreviation must ask human')
await expectManualBash('readonly-test', 'call-readonly-sorto1', 'sort --o=out.txt f', 'sort shortest --o abbreviation must ask human')
await expectManualBash('readonly-test', 'call-readonly-sortcom1', 'sort --com=./x f', 'sort shortest --com abbreviation must ask human')
await expectManualBash('readonly-test', 'call-readonly-grepp', 'grep -f/etc/passwd pattern', 'grep attached -f must ask human')
await expectManualBash('readonly-test', 'call-readonly-link', 'cat link-read.txt', 'read-only symlink escape must ask human')
await expectManualBash('readonly-test', 'call-readonly-linkdir', 'cd link-dir && cat readonly-outside.txt', 'cd symlink outside must ask human')

// 软链 cwd 指向会话内部时，不存在的参数路径不应被误判为越界。
nextCalls = 0
feedToolCall('readonly-test', 'call-readonly-sublink', "cd sub-link && sed -n 's/a/b/p' note.txt")
const subLinkOut = await approval(bashRequest('readonly-test', 'call-readonly-sublink', "cd sub-link && sed -n 's/a/b/p' note.txt"), nextAllowed)
assert.equal(subLinkOut, 'allowed-once')
assert.equal(nextCalls, 0, 'symlinked cwd inside session still allows safe sed')

// 项目信任：只放行项目内的 edit/write 和已识别 test/build；push 仍转人工。
const projectRoot = join(process.env.DSH_HOME, 'trusted-project')
mkdirSync(projectRoot, { recursive: true })
const projectFile = join(projectRoot, 'a.js')
writeFileSync(projectFile, 'const a = 1\n', 'utf8')
const outsideFile = join(process.env.DSH_HOME, 'outside-secret.txt')
writeFileSync(outsideFile, 'secret\n', 'utf8')
const projectLink = join(projectRoot, 'link.txt')
symlinkSync(outsideFile, projectLink)
writeFileSync(allowlistPath, JSON.stringify({
  version: 3,
  riskyThreshold: 1,
  semanticReuse: false,
  shadow: false,
  sessionMemory: false,
  allowRules: []
}), 'utf8')
const addProject = await callApi('/api/auto-approve/rules', 'POST', { op: 'add', kind: 'projectTrust', value: projectRoot })
assert.equal(addProject.status, 200)
assert.equal(addProject.json.ok, true)
const projectSnap = await callApi('/api/auto-approve/rules', 'GET')
assert.ok((projectSnap.json.config.projectTrust || []).includes(projectRoot), 'project trust persisted')

feedToolCallTool('project-test', 'call-project-edit', 'edit', { path: projectFile, old_string: '1', new_string: '2' })
nextCalls = 0
const projectEditOut = await approval({
  agent: { session: { id: 'project-test', cwd } },
  toolName: 'edit',
  callId: 'call-project-edit',
  reason: 'escalate sandbox to danger-full-access: write ' + projectFile,
}, nextAllowed)
assert.equal(projectEditOut, 'allowed-once')
assert.equal(nextCalls, 0, 'project trust auto-allows edit inside root')

feedToolCallTool('project-test', 'call-project-write', 'write', { path: projectFile, content: 'const a = 2\n' })
nextCalls = 0
const projectWriteOut = await approval({
  agent: { session: { id: 'project-test', cwd } },
  toolName: 'write',
  callId: 'call-project-write',
  reason: 'escalate sandbox to danger-full-access: write ' + projectFile,
}, nextAllowed)
assert.equal(projectWriteOut, 'allowed-once')
assert.equal(nextCalls, 0, 'project trust auto-allows write inside root')
const projectEditEvent = readEvents().filter((ev) => ev.kind === 'auto' && ev.path === 'project-trust').pop()
assert.ok(projectEditEvent, 'project trust auto event recorded')
assert.equal(projectEditEvent.projectRoot, projectRoot, 'project trust records root')

nextCalls = 0
feedToolCall('project-test', 'call-project-bash', 'cd ' + projectRoot + ' && npm test')
const projectBashOut = await approval(bashRequest('project-test', 'call-project-bash', 'cd ' + projectRoot + ' && npm test'), nextAllowed)
assert.equal(projectBashOut, 'allowed-once')
assert.equal(nextCalls, 0, 'project trust auto-allows recognized test command inside root')

nextCalls = 0
feedToolCall('project-test', 'call-project-go', 'cd ' + projectRoot + ' && go test ./...')
const projectGoOut = await approval(bashRequest('project-test', 'call-project-go', 'cd ' + projectRoot + ' && go test ./...'), nextAllowed)
assert.equal(projectGoOut, 'allowed-once')
assert.equal(nextCalls, 0, 'project trust auto-allows go test inside root')

nextCalls = 0
feedToolCall('project-test', 'call-project-build', 'cd ' + projectRoot + ' && npm run build')
const projectBuildOut = await approval(bashRequest('project-test', 'call-project-build', 'cd ' + projectRoot + ' && npm run build'), nextAllowed)
assert.equal(projectBuildOut, 'allowed-once')
assert.equal(nextCalls, 0, 'project trust auto-allows npm run build inside root')

// 项目信任不能被 --prefix / 环境变量 / -vettool / symlink / 缺失参数绕过。
await expectManualBash('project-test', 'call-project-prefix', 'cd ' + projectRoot + ' && npm test --prefix /tmp', 'project trust must reject npm --prefix')
await expectManualBash('project-test', 'call-project-env', 'cd ' + projectRoot + ' && GOFLAGS=-toolexec=/tmp/evil go test ./...', 'project trust must reject leading env')
await expectManualBash('project-test', 'call-project-vettool', 'cd ' + projectRoot + ' && go vet -vettool=/tmp/evil ./...', 'project trust must reject go -vettool')
await expectManualBash('project-test', 'call-project-vettool2', 'cd ' + projectRoot + ' && go vet --vettool=/tmp/evil ./...', 'project trust must reject go --vettool')
await expectManualBash('project-test', 'call-project-overlay', 'cd ' + projectRoot + ' && go build -overlay=/tmp/evil.json ./...', 'project trust must reject go -overlay')
await expectManualBash('project-test', 'call-project-cd-out', 'cd /tmp && npm test', 'project trust must reject cwd outside root')

nextCalls = 0
feedToolCall('project-test', 'call-project-push', 'git push')
const projectPushOut = await approval(bashRequest('project-test', 'call-project-push', 'git push'), nextAllowed)
assert.equal(projectPushOut, 'allowed-once')
assert.equal(nextCalls, 1, 'project trust does not auto-allow push')

// symlink 越界、根外写入、缺失参数都必须转人工。
feedToolCallTool('project-test', 'call-project-link', 'edit', { path: projectLink, old_string: 'secret', new_string: 'x' })
nextCalls = 0
const projectLinkOut = await approval({
  agent: { session: { id: 'project-test', cwd } },
  toolName: 'edit', callId: 'call-project-link',
  reason: 'escalate sandbox to danger-full-access: write ' + projectLink,
}, nextAllowed)
assert.equal(projectLinkOut, 'allowed-once')
assert.equal(nextCalls, 1, 'project trust rejects symlink escape')

feedToolCallTool('project-test', 'call-project-outside', 'write', { path: outsideFile, content: 'x' })
nextCalls = 0
const projectOutsideOut = await approval({
  agent: { session: { id: 'project-test', cwd } },
  toolName: 'write', callId: 'call-project-outside',
  reason: 'escalate sandbox to danger-full-access: write ' + outsideFile,
}, nextAllowed)
assert.equal(projectOutsideOut, 'allowed-once')
assert.equal(nextCalls, 1, 'project trust rejects write outside root')

feedToolCallTool('project-test', 'call-project-noargs', 'edit', {})
nextCalls = 0
const noargsTarget = join(projectRoot, 'noargs-unique-' + Date.now() + '.js')
const projectNoArgsOut = await approval({
  agent: { session: { id: 'project-test', cwd } },
  toolName: 'edit', callId: 'call-project-noargs',
  reason: 'escalate sandbox to danger-full-access: write ' + noargsTarget,
}, nextAllowed)
assert.equal(projectNoArgsOut, 'allowed-once')

assert.equal(nextCalls, 1, 'project trust fails closed without args paths')

const removeProject = await callApi('/api/auto-approve/rules', 'POST', { op: 'remove', kind: 'projectTrust', value: projectRoot })
assert.equal(removeProject.status, 200)
assert.equal(removeProject.json.ok, true)
const afterRemoveTarget = join(projectRoot, 'after-remove-' + Date.now() + '.js')
feedToolCallTool('project-test', 'call-project-edit-2', 'edit', { path: afterRemoveTarget, old_string: '2', new_string: '3' })
nextCalls = 0
const projectEditAgain = await approval({
  agent: { session: { id: 'project-test', cwd } },
  toolName: 'edit',
  callId: 'call-project-edit-2',
  reason: 'escalate sandbox to danger-full-access: write ' + afterRemoveTarget,
}, nextAllowed)
assert.equal(projectEditAgain, 'allowed-once')
assert.equal(nextCalls, 1, 'removed project trust asks human again')

writeFileSync(allowlistPath, JSON.stringify({
  version: 3,
  riskyThreshold: 1,
  semanticReuse: false,
  shadow: false,
  sessionMemory: false,
  allowRules: []
}), 'utf8')
// 中立类别：Flash 判不出 SAFE/硬风险时转人工；批准不沉淀规则，拒绝升级为永久人工规则。
writeFileSync(allowlistPath, JSON.stringify({ version: 3, shadow: false, allowRules: [], denyRules: [] }), 'utf8')
flashReply = 'RISKY:neutral'
flashQueue = []
const neutralReq = (sid, file) => ({
  agent: { session: { id: sid, cwd } },
  toolName: 'write',
  callId: 'call-' + sid,
  reason: 'escalate sandbox to workspace-write: write ' + join(cwd, file),
})
nextCalls = 0
const neutralOut = await approval(neutralReq('neutral-allow', 'neutral-a.txt'), nextAllowed)
assert.equal(neutralOut, 'allowed-once')
assert.equal(nextCalls, 1, 'neutral operation asks the human')
assert.equal(JSON.parse(readFileSync(allowlistPath, 'utf8')).allowRules.length, 0, 'approval does not sediment a rule')
assert.ok(!existsSync(join(dataDir, 'learning.json')), 'no learning file is written')

nextCalls = 0
const rejectedOut = await approval(neutralReq('neutral-reject', 'neutral-b.txt'), async () => { nextCalls += 1; return 'rejected' })
assert.equal(rejectedOut, 'rejected')
assert.equal(nextCalls, 1, 'rejection comes from the human')
const afterReject = JSON.parse(readFileSync(allowlistPath, 'utf8'))
assert.equal(afterReject.denyRules.length, 1, 'rejection upgrades to a permanent manual rule')
assert.equal(afterReject.denyRules[0].tool, 'write', 'deny rule keeps the tool')
assert.match(readFileSync(join(dataDir, 'audit.log'), 'utf8'), /DENYRULE write mode=workspace-write 被人工拒绝/, 'rejection audited as DENYRULE')

// 旧规则兼容：0.8 及更早版本沉淀的带 category / signature 的 allowRules 仍自动放行，升级不删规则。
// 1) 带 category 的历史沉淀规则走「历史沉淀规则」分支（4e）。
const legacyNeutralPath = join(cwd, 'legacy-neutral.txt')
writeFileSync(allowlistPath, JSON.stringify({
  version: 3,
  shadow: false,
  allowRules: [{ tool: 'write', mode: 'workspace-write', category: 'neutral', contains: 'legacy-neutral', description: '旧版沉淀规则' }],
  denyRules: []
}), 'utf8')
flashReply = 'RISKY:neutral'
nextCalls = 0
feedToolCallTool('legacy-category', 'call-legacy-category', 'write', { path: legacyNeutralPath, content: 'x' })
const legacyCategoryOut = await approval({
  agent: { session: { id: 'legacy-category', cwd } },
  toolName: 'write', callId: 'call-legacy-category',
  reason: 'escalate sandbox to workspace-write: write ' + legacyNeutralPath,
}, nextAllowed)
assert.equal(legacyCategoryOut, 'allowed-once')
assert.equal(nextCalls, 0, 'legacy category rule auto-allows without human')
const legacyCategoryEvent = readEvents().filter((ev) => ev.kind === 'auto' && ev.verdict === 'learned').pop()
assert.ok(legacyCategoryEvent, 'legacy category rule records the learned path')

// 2) 带 signature 的历史规则（自学习/毕业）走白名单层自动放行。
const legacySigPath = join(cwd, 'legacy-signature.txt')
const legacySignature = 'write|workspace-write|' + cwd + '/*.txt'
writeFileSync(allowlistPath, JSON.stringify({
  version: 3,
  shadow: false,
  allowRules: [{ tool: 'write', mode: 'workspace-write', signature: legacySignature, source: 'self-learned', description: '自学习：Flash 连续 SAFE 3 次（1 个会话）' }],
  denyRules: []
}), 'utf8')
flashReply = 'RISKY:neutral'
nextCalls = 0
feedToolCallTool('legacy-signature', 'call-legacy-signature', 'write', { path: legacySigPath, content: 'x' })
const legacySignatureOut = await approval({
  agent: { session: { id: 'legacy-signature', cwd } },
  toolName: 'write', callId: 'call-legacy-signature',
  reason: 'escalate sandbox to workspace-write: write ' + legacySigPath,
}, nextAllowed)
assert.equal(legacySignatureOut, 'allowed-once')
assert.equal(nextCalls, 0, 'legacy signature rule auto-allows without human')
const legacySignatureEvent = readEvents().filter((ev) => ev.kind === 'auto' && ev.verdict === 'rule').pop()
assert.ok(legacySignatureEvent, 'legacy signature rule records the rule path')
assert.equal(legacySignatureEvent.tool, 'write', 'legacy signature rule keeps the tool')
assert.equal(legacySignatureEvent.category, undefined, 'legacy signature rule has no category')

// Flash SAFE 且非 Shadow：无规则命中时直接自动放行，不询问人工。
writeFileSync(allowlistPath, JSON.stringify({ version: 3, shadow: false, allowRules: [] }), 'utf8')
flashReply = 'SAFE'
flashQueue = []
nextCalls = 0
const safeOut = await approval(neutralReq('flash-safe-1', 'safe-a.txt'), nextAllowed)
assert.equal(safeOut, 'allowed-once')
assert.equal(nextCalls, 0, 'flash SAFE auto-allows without human')
const safeEvent = readEvents().filter((ev) => ev.kind === 'auto' && ev.verdict === 'flash-safe').pop()
assert.ok(safeEvent, 'flash-safe auto event recorded')
assert.equal(safeEvent.cwd, cwd, 'flash-safe event records cwd')

// 行内编辑需要一个已有规则作为编辑对象。
writeFileSync(allowlistPath, JSON.stringify({
  version: 3,
  allowRules: [{ mode: 'workspace-write', description: 'inline base rule' }]
}), 'utf8')

// 行内编辑：快照带稳定 id；set 可更新描述；危险的 danger-full-access 无条件规则被拒绝。
const rulesRes = await callApi('/api/auto-approve/rules', 'GET')
assert.equal(rulesRes.status, 200)
const editable = rulesRes.json.config.allowRules.find((rule) => rule.id)
assert.ok(editable, 'rules snapshot exposes stable id')
const edited = await callApi('/api/auto-approve/rules', 'POST', {
  op: 'set', kind: 'allowRules', value: { id: editable.id, rule: { description: 'inline edit test' } }
})
assert.equal(edited.status, 200, 'inline rule edit accepted')
assert.equal(edited.json.ok, true)
const unsafe = await callApi('/api/auto-approve/rules', 'POST', {
  op: 'set', kind: 'allowRules', value: { id: editable.id, rule: { mode: 'danger-full-access', tool: '', contains: '' } }
})
assert.equal(unsafe.status, 400, 'unsafe rule edit rejected')
assert.match(unsafe.json.error, /danger-full-access/, 'unsafe edit explains danger-full-access constraint')
const afterEdit = await callApi('/api/auto-approve/rules', 'GET')
assert.equal(afterEdit.json.config.allowRules.find((rule) => rule.id === editable.id).description, 'inline edit test', 'inline edit persisted')

// Shadow 候选事件仍参与按项目统计；v0.8.0 移除了「候选分组 + 一键建规则」链路，
// 历史 events.jsonl 里的 shadow-candidate 记录必须继续被 project-stats 正确统计。
for (const id of [9001, 9002]) {
  appendFileSync(eventsPath, JSON.stringify({
    id, ts: Date.now(), sessionId: 'suggest-test', tool: 'bash', mode: 'workspace-write',
    category: 'neutral', kind: 'shadow-candidate', wouldPath: 'flash-safe',
    commandPattern: 'npm test', cwd, justification: 'npm test'
  }) + '\n')
}
assert.equal(routes.has('/api/auto-approve/shadow-suggestions'), false, 'shadow suggestion API removed in v0.8.0')

// 项目统计：按 cwd 聚合；历史无 cwd 归入“未知目录”。
appendFileSync(eventsPath, JSON.stringify({ id: 9999, ts: Date.now(), tool: 'old', mode: 'workspace-write', verdict: 'rule', kind: 'auto' }) + '\n')
const projectStats = await callApi('/api/auto-approve/project-stats', 'GET')
assert.equal(projectStats.status, 200, 'project stats endpoint')
assert.ok(projectStats.json.ok, 'project stats ok')
const project = projectStats.json.projects.find((p) => p.path === cwd)
assert.ok(project, 'project stats includes current cwd')
assert.ok(project.auto >= 1, 'project stats counts auto approvals')
assert.ok(project.shadow >= 1, 'project stats counts shadow candidates')
const unknown = projectStats.json.projects.find((p) => !p.path)
assert.ok(unknown && unknown.name === '未知目录', 'project stats groups missing cwd as unknown')

// 向后兼容：遗留 source（如已移除的 shadow-suggestion）仍能读取，规则不被删除。
writeFileSync(allowlistPath, JSON.stringify({
  version: 3,
  allowRules: [
    { tool: 'bash', mode: 'danger-full-access', contains: 'echo legacy-suggestion', source: 'shadow-suggestion', hitCount: 0, disabled: true, description: '来自已移除的 Shadow 建议' },
  ],
}), 'utf8')
const legacyCfg = await callApi('/api/auto-approve/rules', 'GET')
const legacyRule = (legacyCfg.json.config.allowRules || []).find((r) => r.source === 'shadow-suggestion')
assert.ok(legacyRule, 'legacy shadow-suggestion rule is still readable')
assert.equal(legacyRule.contains, 'echo legacy-suggestion', 'legacy rule fields survive loading')
assert.equal(legacyRule.disabled, true, 'a disabled legacy rule stays disabled and is still readable')

const patchPath = new URL('../patches/dsh-approval-gate@0.5.0.patch', import.meta.url)
assert.ok(existsSync(patchPath), 'fork patch present')
const patch = readFileSync(patchPath, 'utf8')
assert.ok(patch.includes('--- a/src/index.mjs'), 'patch targets host source')
assert.ok(patch.includes('--- a/client.js'), 'patch targets client bundle')

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
assert.equal(pkg.name, 'dsh-moongate', 'package name')
assert.equal(pkg.license, 'MIT', 'license stays MIT')
// DSH 用 semver.satisfies(..., { includePrerelease: true }) 判定 engines.dsh：
// 下界必须带 -0 才能接受 0.3.0-rc.*；上界必须带 -0 才能拒绝 0.5.0-alpha.* / rc.*。
assert.equal(pkg.engines && pkg.engines.dsh, '>=0.3.0-0 <0.5.0-0', 'engines.dsh accepts DSH 0.3 prereleases and 0.4, rejects 0.5 prereleases')

// ---- 回归：拒绝升级（ESCALATE）——生产零触发但代码可达 ----
// 目的：锁定语义，避免以后被误删或静默失效。
const auditPath = join(dataDir, 'audit.log')
const readAuditLog = () => { try { return readFileSync(auditPath, 'utf8') } catch { return '' } }

// 1) ESCALATE：同一会话连续拒绝达到配置阈值时必须产出 escalate 事件 + audit 行 + 计数 API。
const escAuditBefore = readAuditLog()
writeFileSync(allowlistPath, JSON.stringify({
  version: 3, riskyThreshold: 3, semanticReuse: false, shadow: false, guard: false,
  sessionMemory: false, selfLearn: false, allowRules: [], denyRules: []
}), 'utf8')
flashReply = 'RISKY:neutral'
flashQueue = []
for (let i = 0; i < 3; i++) {
  const out = await approval({
    agent: { session: { id: 'esc-test', cwd } },
    toolName: 'write',
    callId: 'call-esc-' + i,
    reason: 'escalate sandbox to workspace-write: write ~/esc-proj/a.txt',
  }, nextRejected)
  assert.equal(out, 'rejected', 'rejection is propagated: ' + i)
}
const escEvent = readEvents().filter((ev) => ev.kind === 'escalate').pop()
assert.ok(escEvent, 'escalate event recorded when consecutive rejects hit the limit')
assert.equal(escEvent.consecutive, 3, 'escalate event records consecutive count')
assert.equal(escEvent.total, 3, 'escalate event records total count')
assert.match(readAuditLog().slice(escAuditBefore.length), /ESCALATE esc-test .*consecutive=3 total=3/, 'escalate audited')
const escCounters = await callApi('/api/auto-approve/counters?sessionId=esc-test', 'GET')
assert.equal(escCounters.json.consecutive, 3, 'counters API exposes consecutive rejects')
assert.equal(escCounters.json.total, 3, 'counters API exposes total rejects')
assert.equal(escCounters.json.limits.consecutive, 3, 'counters API exposes consecutive limit')
assert.equal(escCounters.json.limits.total, 20, 'counters API exposes total limit')
await callApi('/api/auto-approve/counters-reset', 'POST', { sessionId: 'esc-test' })
const escReset = await callApi('/api/auto-approve/counters?sessionId=esc-test', 'GET')
assert.equal(escReset.json.consecutive, 0, 'counters reset clears consecutive')
assert.equal(escReset.json.total, 0, 'counters reset clears total')

// 路径规则只认结构化目标路径：正文提到该路径不得命中（防模型可控内容触发规则）
const safeTarget = join(cwd, 'remembered-target.txt')
writeFileSync(safeTarget, 'x', 'utf8')
const realSafeTarget = realpathSync(safeTarget)
writeFileSync(allowlistPath, JSON.stringify({
  version: 3,
  allowRules: [{ tool: 'write', mode: 'workspace-write', contains: realSafeTarget, argsContains: true, description: 'path rule' }]
}), 'utf8')
flashReply = 'RISKY:neutral'
const pathSid = 'path-rule-test'
feedToolCallTool(pathSid, 'call-mention', 'write', { file_path: join(cwd, 'other.txt'), content: 'mentions ' + realSafeTarget })
nextCalls = 0
const mentionOut = await approval({
  agent: { session: { id: pathSid, cwd } },
  toolName: 'write',
  callId: 'call-mention',
  reason: 'escalate sandbox to workspace-write: write ' + join(cwd, 'other.txt'),
}, nextAllowed)
assert.equal(mentionOut, 'allowed-once')
assert.equal(nextCalls, 1, 'content mentioning a remembered path does not auto-allow')
feedToolCallTool(pathSid, 'call-target', 'write', { file_path: safeTarget, content: 'x' })
nextCalls = 0
const targetOut = await approval({
  agent: { session: { id: pathSid, cwd } },
  toolName: 'write',
  callId: 'call-target',
  reason: 'escalate sandbox to workspace-write: write ' + safeTarget,
}, nextAllowed)
assert.equal(targetOut, 'allowed-once')
assert.equal(nextCalls, 0, 'matching structured target path auto-allows via rule')

// 记住：从事件的结构化目标路径生成规则，并过 /rules 同一套校验
const pendingPathEvent = readEvents().filter((ev) => ev.sessionId === pathSid && ev.kind === 'manual-pending').pop()
assert.ok(pendingPathEvent && String(pendingPathEvent.targetPath || '').startsWith('/'), 'event records structural target path')
const rememberedPath = await callApi('/api/auto-approve/remember', 'POST', { eventId: pendingPathEvent.id })
assert.equal(rememberedPath.status, 200, 'remember builds a rule from structural target path')
assert.equal(rememberedPath.json.rule.argsContains, true, 'remembered rule uses path fingerprint')
assert.ok(rememberedPath.json.rule.contains.startsWith('/'), 'remembered rule stores an absolute path')

// ============================ v0.9.3 回归 ============================

// A. /forget 按「记住时的规则口径」精确反查：只删该事件记住的那一条
// 记住的规则绑定的是该事件的结构化目标路径（此处是正文提及测试用的 other.txt）
const rememberedContains = rememberedPath.json.rule.contains
const countTargetRules = (rules) => rules.filter((r) => r.contains === rememberedContains).length
const rulesBeforeForget = (await callApi('/api/auto-approve/rules', 'GET')).json
const targetRulesBefore = countTargetRules(rulesBeforeForget.config.allowRules)
assert.equal(targetRulesBefore, 1, 'fixture: exactly the remembered path rule present')
const forgotten = await callApi('/api/auto-approve/forget', 'POST', { eventId: pendingPathEvent.id })
assert.equal(forgotten.status, 200, 'forget endpoint works')
assert.equal(forgotten.json.removed, 1, 'forget removes exactly the remembered rule')
const rulesAfterForget = (await callApi('/api/auto-approve/rules', 'GET')).json
assert.equal(countTargetRules(rulesAfterForget.config.allowRules), 0, 'forget removed only the remembered rule')
const forgottenAgain = await callApi('/api/auto-approve/forget', 'POST', { eventId: pendingPathEvent.id })
assert.equal(forgottenAgain.json.removed, 0, 'forget is idempotent (no matching rule left)')

// B. judgeModel 可显式配置（默认跟随会话默认模型）
const jmSet = await callApi('/api/auto-approve/rules', 'POST', { op: 'set', kind: 'judgeModel', value: { provider: 'deepseek-official', model: 'deepseek-v4-flash' } })
assert.equal(jmSet.status, 200, 'judgeModel set accepted')
assert.deepEqual((await callApi('/api/auto-approve/rules', 'GET')).json.config.judgeModel, { provider: 'deepseek-official', model: 'deepseek-v4-flash' }, 'judgeModel persisted')
assert.equal((await callApi('/api/auto-approve/rules', 'POST', { op: 'set', kind: 'judgeModel', value: { provider: 'x' } })).status, 400, 'judgeModel requires provider and model')
assert.equal((await callApi('/api/auto-approve/rules', 'POST', { op: 'remove', kind: 'judgeModel' })).status, 200, 'judgeModel remove accepted')
assert.equal((await callApi('/api/auto-approve/rules', 'GET')).json.config.judgeModel, null, 'judgeModel falls back to session default')

// C. DENY 判定必须看真实工具入参：理由写得温和、命令是 rm -rf 时仍然拦下
writeFileSync(allowlistPath, JSON.stringify({ version: 3, shadow: false, allowRules: [{ mode: 'workspace-write' }], denyRules: [] }), 'utf8')
flashReply = 'SAFE'
const denySid = 'deny-args-test'
const denyAuditBefore = readAuditLog()
feedToolCall(denySid, 'call-deny-args', 'rm -rf ' + join(cwd, 'scratch'))
nextCalls = 0
const denyOut = await approval({
  agent: { session: { id: denySid, cwd } },
  toolName: 'bash',
  callId: 'call-deny-args',
  reason: '清理临时目录',
}, nextAllowed)
assert.equal(denyOut, 'allowed-once')
assert.equal(nextCalls, 1, 'benign reason + destructive command still goes to a human')
assert.match(readAuditLog().slice(denyAuditBefore.length), /DENY .*args=\d+B/, 'DENY path saw the real tool arguments')

// D. trustRoots 只认结构化目标路径：正文提到信任根、真实目标在根外时必须转人工
writeFileSync(allowlistPath, JSON.stringify({ version: 3, shadow: false, trustRoots: [cwd], allowRules: [], denyRules: [] }), 'utf8')
flashReply = 'RISKY:neutral'
const trustSid = 'trust-root-test'
const outsideTarget = join(process.env.DSH_HOME, 'outside-trust.txt')
writeFileSync(outsideTarget, 'x', 'utf8')
feedToolCallTool(trustSid, 'call-trust-outside', 'write', { file_path: outsideTarget, content: 'x' })
nextCalls = 0
const trustOutside = await approval({
  agent: { session: { id: trustSid, cwd } },
  toolName: 'write',
  callId: 'call-trust-outside',
  reason: 'escalate sandbox to workspace-write: write ' + outsideTarget + ' (信任根 ' + cwd + ')',
}, nextAllowed)
assert.equal(trustOutside, 'allowed-once')
assert.equal(nextCalls, 1, 'trustRoots ignore justification text; outside target is manual')
feedToolCallTool(trustSid, 'call-trust-inside', 'write', { file_path: join(cwd, 'trust-inside.txt'), content: 'x' })
nextCalls = 0
const trustInside = await approval({
  agent: { session: { id: trustSid, cwd } },
  toolName: 'write',
  callId: 'call-trust-inside',
  reason: 'escalate sandbox to workspace-write: write ' + join(cwd, 'trust-inside.txt'),
}, nextAllowed)
assert.equal(trustInside, 'allowed-once')
assert.equal(nextCalls, 0, 'trustRoots auto-allow requires the real target inside the root')

// E. 快照：只抄会话内文件、敏感文件跳过、文件权限 0600
writeFileSync(allowlistPath, JSON.stringify({ version: 3, shadow: false, allowRules: [{ mode: 'workspace-write' }], denyRules: [] }), 'utf8')
flashReply = 'SAFE'
const snapSid = 'snapshot-test'
const envFile = join(cwd, '.env')
writeFileSync(envFile, 'SECRET=1\n', 'utf8')
feedToolCallTool(snapSid, 'call-snap-sensitive', 'write', { file_path: envFile, content: 'SECRET=2\n' })
const envOut = await approval({ agent: { session: { id: snapSid, cwd } }, toolName: 'write', callId: 'call-snap-sensitive', reason: 'escalate sandbox to workspace-write: write ' + envFile }, nextAllowed)
assert.equal(envOut, 'allowed-once')
const envEvent = readEvents().filter((ev) => ev.sessionId === snapSid && ev.kind === 'auto').pop()
assert.ok(envEvent, 'auto event recorded for sensitive write')
assert.ok(!existsSync(join(dataDir, 'snapshots', String(envEvent.id) + '.json')), 'sensitive file (.env) is not snapshotted')
const plainFile = join(cwd, 'snap-plain.txt')
writeFileSync(plainFile, 'v1\n', 'utf8')
feedToolCallTool(snapSid, 'call-snap-plain', 'write', { file_path: plainFile, content: 'v2\n' })
const plainOut = await approval({ agent: { session: { id: snapSid, cwd } }, toolName: 'write', callId: 'call-snap-plain', reason: 'escalate sandbox to workspace-write: write ' + plainFile }, nextAllowed)
assert.equal(plainOut, 'allowed-once')
const plainEvent = readEvents().filter((ev) => ev.sessionId === snapSid && ev.kind === 'auto').pop()
const plainSnap = join(dataDir, 'snapshots', String(plainEvent.id) + '.json')
assert.ok(existsSync(plainSnap), 'in-session file is snapshotted')
assert.equal(statSync(plainSnap).mode & 0o777, 0o600, 'snapshot file is 0600')

// G. 配置文件损坏 → 隔离 + 降级（自动审批全转人工），绝不静默用默认值覆盖
writeFileSync(allowlistPath, '{ this is not json', 'utf8')
const degraded = await callApi('/api/auto-approve/rules', 'GET')
assert.equal(degraded.json.degraded, true, 'corrupt config puts the plugin in degraded mode')
assert.ok(String(degraded.json.degradedReason || '').length > 0, 'degraded mode explains why')
assert.ok(readdirSync(dataDir).some((n) => n.includes('.corrupt-')), 'corrupt config is quarantined, not overwritten')
flashReply = 'SAFE'
const degSid = 'degraded-test'
feedToolCallTool(degSid, 'call-degraded', 'write', { file_path: join(cwd, 'degraded.txt'), content: 'x' })
nextCalls = 0
const degOut = await approval({ agent: { session: { id: degSid, cwd } }, toolName: 'write', callId: 'call-degraded', reason: 'escalate sandbox to workspace-write: write ' + join(cwd, 'degraded.txt') }, nextAllowed)
assert.equal(degOut, 'allowed-once')
assert.equal(nextCalls, 1, 'degraded mode never auto-approves')
writeFileSync(allowlistPath, JSON.stringify({ version: 3, allowRules: [], denyRules: [] }), 'utf8')
const recovered = await callApi('/api/auto-approve/rules', 'GET')
assert.equal(recovered.json.degraded, false, 'restoring a valid config clears degraded mode')

// H. /revert 只生成能命中的确定性规则；拿不到约束时不生成退化规则
const originalGetForGateway = ctx.get
ctx.get = (name) => (name === 'typertGateway' ? { invoke: async () => ({ ok: true }) } : (name === 'connection' ? connectionMock : null))
const pendingForRevert = readEvents().filter((ev) => ev.sessionId === trustSid && ev.kind === 'manual-pending').pop()
assert.ok(pendingForRevert && pendingForRevert.targetPath, 'fixture: pending event with structural target')
const revertOk = await callApi('/api/auto-approve/revert', 'POST', { sessionId: trustSid, eventId: pendingForRevert.id })
assert.equal(revertOk.status, 200, 'revert delivers the undo instruction')
const revertRules = (await callApi('/api/auto-approve/rules', 'GET')).json.config.denyRules
const revertRule = revertRules.find((r) => r.tool === 'write' && r.contains === pendingForRevert.targetPath)
assert.ok(revertRule, 'revert adds a rule bound to the real target path')
assert.equal(revertRule.argsContains, true, 'revert rule is a structural path rule')
assert.ok(!revertRules.some((r) => r.tool === 'write' && !r.contains && !r.commandPattern), 'revert never degrades to a tool-only rule')
// 无任何确定性约束的事件：撤销成功但不写退化的 tool+mode 规则
const bareEventId = Math.max(...readEvents().map((ev) => Number(ev.id) || 0)) + 1
appendFileSync(eventsPath, JSON.stringify({ id: bareEventId, ts: new Date().toISOString(), sessionId: trustSid, tool: 'write', kind: 'manual-pending', justification: '用户说随便改一下' }) + '\n', 'utf8')
const denyRulesBeforeBare = (await callApi('/api/auto-approve/rules', 'GET')).json.config.denyRules.length
const revertBare = await callApi('/api/auto-approve/revert', 'POST', { sessionId: trustSid, eventId: bareEventId })
assert.equal(revertBare.status, 200, 'bare revert still delivers')
assert.equal((await callApi('/api/auto-approve/rules', 'GET')).json.config.denyRules.length, denyRulesBeforeBare, 'bare revert writes no constraint-free rule')
ctx.get = originalGetForGateway

// I. 事件文件超过阈值时轮转，避免无限增长
const filler = JSON.stringify({ id: 0, kind: 'filler', pad: 'x'.repeat(80) }) + '\n'
appendFileSync(eventsPath, filler.repeat(Math.ceil((21 * 1024 * 1024) / filler.length)), 'utf8')
nextCalls = 0
await approval(requestFor('rotate-test'), nextAllowed)
assert.ok(readdirSync(dataDir).some((n) => /^events\.jsonl\./.test(n)), 'oversized events.jsonl is rotated')

// J. 同一 profile 的重复实例（bundle 入口 + 插件市场热挂载）：第二个实例退让，
//    不抢答 approval/request、不重复注册 web 路由（否则第二个 register 会抛 duplicate route）。
const handlers2 = new Map()
const routes2 = new Map()
let flash2Calls = 0
let dupInjectCalls = 0
const ctx2 = {
  llm: {
    stream: async function* () {
      flash2Calls++
      yield { type: 'text-delta', text: 'SAFE' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  },
  permissionPresets: { current: () => 'auto-approve', names: ['workspace-write', 'auto-approve'] },
  get: (name) => (name === 'connection' ? connectionMock : null),
  // 重复实例不应注册准入注入（否则会覆盖 owner 的 admissionContext、退场时把 owner 的引用清掉）
  inject: () => { dupInjectCalls++; return () => {} },
  on: (name, fn) => { handlers2.set(name, fn); return () => {} },
  effect: (fn) => { const dispose = fn(); return () => { if (typeof dispose === 'function') dispose() } },
  webServer: { register: (spec) => { routes2.set(spec.path, spec.handler); return () => {} } },
}
plugin.apply(ctx2)
assert.equal(routes2.size, 0, 'duplicate instance registers no routes')
assert.equal(dupInjectCalls, 0, 'duplicate instance does not register the admission injection (must not clobber the owner context)')
assert.equal(typeof handlers2.get('approval/request'), 'function', 'duplicate instance still subscribes to approval/request')
let next2Calls = 0
const dupOut = await handlers2.get('approval/request')(requestFor('dup-instance-test'), async () => { next2Calls++; return 'allowed-once' })
assert.equal(dupOut, 'allowed-once', 'duplicate instance delegates to next')
assert.equal(next2Calls, 1, 'duplicate instance calls next exactly once')
assert.equal(flash2Calls, 0, 'duplicate instance never calls the judge')
// 原实例仍是 owner：路由与审批判定不受影响
assert.equal(typeof routes.get('/api/auto-approve/rules'), 'function', 'primary instance keeps its routes')
flashReply = 'SAFE'
nextCalls = 0
const primaryAfterDup = await approval(requestFor('primary-after-dup'), nextAllowed)
assert.equal(primaryAfterDup, 'allowed-once', 'primary still handles approvals after a duplicate instance joined')
assert.equal(nextCalls, 0, 'primary still judges and answers itself instead of delegating')

// K. bundle 补丁自带权限预设：cordis.patch.yml 必须包含 permission 覆盖行与 auto-approve 预设
const bundlePatch = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
assert.ok(/^- id: permission$/m.test(bundlePatch), 'bundle patch overrides the permission row by id')
assert.ok(bundlePatch.includes("name: '@deepseek-ai/dsh-permission-presets'"), 'bundle patch targets the permission-presets plugin entry')
for (const key of ['read-only:', 'workspace-write:', 'danger-full-access:', 'auto-approve:']) {
  assert.ok(bundlePatch.includes('      ' + key), `bundle patch defines preset ${key}`)
}
assert.ok(bundlePatch.includes('name: 自动审批（Flash）'), 'bundle patch names the auto-approve preset')
assert.ok(/^- insert:\n    - id: dsh-moongate\n      name: 'dsh-moongate'$/m.test(bundlePatch.trim()), 'bundle patch still inserts the plugin row')

// L. DSH 0.4 兼容：不再依赖宿主 timer 服务，Flash 超时仍由原生 setTimeout 触发并重试一次后回落人工
flashHang = true
writeFileSync(allowlistPath, JSON.stringify({ version: 3, shadow: false, allowRules: [], judgeTimeoutMs: 40 }), 'utf8')
let timeoutNextCalls = 0
const timeoutStart = Date.now()
const timeoutOut = await approval(requestFor('flash-timeout-test'), async () => { timeoutNextCalls += 1; return 'allowed-once' })
const timeoutElapsed = Date.now() - timeoutStart
assert.equal(timeoutOut, 'allowed-once', 'flash timeout falls back to manual approval')
assert.equal(timeoutNextCalls, 1, 'flash timeout asks the human')
assert.ok(timeoutElapsed >= 70 && timeoutElapsed < 2000, `native timeout fires and retries once (${timeoutElapsed}ms)`)
flashHang = false

console.log('smoke: ok')
