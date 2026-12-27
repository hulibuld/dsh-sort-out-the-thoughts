/**
 * 综合回归测试（无框架）。放在插件目录，不会随 /tmp 清理。
 * 跑法：node 测试-回归.mjs
 */
import { createStore, auditCritiques, checkGate, isCritiqueValid, parseSparkInput } from './lib/store.js'
import { registerRoutes } from './lib/routes.js'
import { parseAdvanceIntent } from './index.js'
import { EventEmitter } from 'node:events'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let pass = 0, fail = 0
function ok(c, n) { if (c) { pass++; console.log('  ✓ ' + n) } else { fail++; console.log('  ✗ ' + n) } }
const tmp = () => mkdtempSync(join(tmpdir(), 'sot-reg-'))
const ALL_TRUE = { hasEvidence: true, notStrawman: true, notPreference: true, falsifiable: true, onTopic: true }

console.log('== 数据层：三段闸门 ==')
{
  const s = createStore({ dir: tmp() })
  let t = await s.save({ sessionId: 'x', summary: '测' })
  ok(t.schemaVersion === 2, '新思路 schemaVersion=2')
  ok(checkGate(t, 1).ok === false, '空思路过不了第1段')
  t = await s.save({ id: t.id, phase: 1, knowledge: [{ point: 'a' }, { point: 'b' }, { point: 'c' }], content: '# 标题\n正文', notes: '结论' })
  ok(checkGate(t, 1).ok === true, '补齐知识增量过第1段')
  ok((await s.advancePhase({ sessionId: 'x' })).ok === true, '推进到第2段')
}

console.log('== audit 语义与 self-rejected 闸门（v0.5 修复）==')
{
  const s = createStore({ dir: tmp() })
  const t = await s.save({ sessionId: 'x', summary: '测' })
  await s.save({ id: t.id, phase: 2, critiques: [
    { id: 'c1', claim: '好', evidence: '证据', selfAudit: ALL_TRUE },
    { id: 'c2', claim: '差', evidence: '', selfAudit: { ...ALL_TRUE, hasEvidence: false } },
  ] })
  const r = await s.inspectCritiques(t.id)
  ok(r.ok === true, '有批判可查 → ok=true（不再误报操作失败）')
  ok(r.allPassed === false && r.reason === 'has-failures' && r.rejected[0].id === 'c2', 'allPassed=false 且指出未过的批判')
  ok((await s.inspectCritiques((await s.save({ sessionId: 'y', summary: '空' })).id)).ok === false, '没有批判 → ok=false')

  // self-rejected + 1 条合格批判 → 过闸门且 audit allPassed=true
  const t2 = await s.save({ sessionId: 'x2', summary: '测2', phase: 2, notes: '第二段结论', debateSkipped: 'user', critiques: [
    { id: 'c1', claim: '有效', evidence: '具体事实', status: 'pending', selfAudit: ALL_TRUE },
    { id: 'c2', claim: '自检淘汰', evidence: '', status: 'self-rejected', selfAudit: { ...ALL_TRUE, hasEvidence: false } },
  ] })
  ok(checkGate(t2, 2).ok === true, '含 self-rejected + 1 条有效批判可通过第2段闸门')
  const a2 = auditCritiques(t2.critiques)
  ok(a2.ok === true && a2.allPassed === true && a2.selfRejected === 1 && a2.total === 1, 'auditCritiques 跳过 self-rejected 并统计数量')

  // 全部 self-rejected → 不过闸门，audit 返回 all-self-rejected
  const t3 = await s.save({ sessionId: 'x3', summary: '测3', phase: 2, notes: '结论', debateSkipped: 'user', critiques: [
    { id: 'c1', claim: '淘汰', evidence: '', status: 'self-rejected', selfAudit: { ...ALL_TRUE, hasEvidence: false } },
  ] })
  ok(checkGate(t3, 2).ok === false, '全部 self-rejected 不能过第2段闸门')
  const a3 = auditCritiques(t3.critiques)
  ok(a3.ok === true && a3.allPassed === false && a3.reason === 'all-self-rejected', '全部 self-rejected 返回 all-self-rejected')

  // 自审有 false 但没标 self-rejected → 不过第2段闸门
  ok(isCritiqueValid({ evidence: '有', selfAudit: { ...ALL_TRUE, onTopic: false } }) === false, 'isCritiqueValid 严格校验全为 true')
}

console.log('== 辩论：跳过、回写与 save 合并保护 ==')
{
  const s = createStore({ dir: tmp() })
  const mk = async (sid, status) => {
    const t = await s.save({ sessionId: sid, summary: '辩' })
    await s.save({ id: t.id, phase: 2, critiques: [{ id: 'c1', claim: 'x', evidence: 'e', status, selfAudit: ALL_TRUE }] })
    return t
  }
  const a = await mk('a', 'pending')
  await s.markDebateSkipped(a.id, 'use-agent-subagent')
  ok((await s.get(a.id)).critiques[0].status === 'pending', '交给主agent辩论时不提前标 disputed')
  const b = await mk('b', 'pending')
  await s.markDebateSkipped(b.id, 'timeout')
  ok((await s.debateStatus(b.id)).presentable[0].status === 'disputed', '真超时→按无定论呈现')
  const c = await mk('c', 'pending')
  await s.recordDebate({ thoughtId: c.id, verdicts: [{ critiqueId: 'c1', status: 'confirmed', reason: '成立' }] })
  ok((await s.debateStatus(c.id)).presentable[0].status === 'confirmed', '裁决回写→confirmed')
  // 再次 save 传入 draft/pending 且无 debate 字段时，不能覆盖已有 confirmed 和 opponentReason
  await s.save({ id: c.id, phase: 2, critiques: [{ id: 'c1', claim: 'x', evidence: 'e', status: 'draft', selfAudit: ALL_TRUE }] })
  const afterSave = await s.get(c.id)
  ok(afterSave.critiques[0].status === 'confirmed' && afterSave.critiques[0].debate.opponentReason === '成立', 'save 合并保留终态裁决与辩论记录')
  const d = await mk('d', 'pending')
  await s.recordDebate({ thoughtId: d.id, verdicts: [{ critiqueId: 'c1', status: 'refuted', reason: '推翻' }] })
  ok((await s.debateStatus(d.id)).presentable.length === 0, 'refuted 不进入呈现')
}

console.log('== 自然语言推进意图识别（parseAdvanceIntent）==')
{
  ok(parseAdvanceIntent('进入下一段', 1) === 2, '第1段肯定推进返回 2')
  ok(parseAdvanceIntent('好了，定稿吧', 3) === 0, '第3段定稿返回 0')
  ok(parseAdvanceIntent('不要进入下一段', 1) === null, '否定句不误触发')
  ok(parseAdvanceIntent('还没准备好，先别推进', 2) === null, '暂缓否定不误触发')
  ok(parseAdvanceIntent('我们可以进入下一段吗？', 1) === null, '疑问句不误触发')
  ok(parseAdvanceIntent('这是我写的一篇关于下一段旅程的长文：' + '字'.repeat(80), 1) === null, '长文讨论不误触发')
  ok(parseAdvanceIntent('进入下一段', 3) === null && parseAdvanceIntent('进第二段', 2) === null, '第3段不越界、同段不回退')
}

console.log('== maxThoughts 淘汰保护活跃会话 ==')
{
  const s = createStore({ dir: tmp(), maxThoughts: 2 })
  await s.setActive('active-sess', true)
  const t1 = await s.save({ sessionId: 'active-sess', summary: '活跃1', stage: 'archived' })
  const t2 = await s.save({ sessionId: 'idle-sess', summary: '非活跃2', stage: 'raw' })
  await s.save({ sessionId: 'new-sess', summary: '新3' })
  ok((await s.get(t1.id)) !== null && (await s.get(t2.id)) === null, '淘汰优先跳过活跃会话，清理非活跃条目')
}

console.log('== 随想：标签/星标/搜索/本地时区分组/合并 ==')
{
  const s = createStore({ dir: tmp() })
  ok(parseSparkInput('想法 #地理 #选题').tags.length === 2, '行尾 #标签解析')
  const a = await s.addSpark({ text: '第一条 #地理' })
  const b = await s.addSpark({ text: '第二条' })
  await s.toggleSparkStar(b.spark.id)
  ok((await s.sparkList({})).sparks[0].id === b.spark.id, '星标排最前')
  ok((await s.sparkList({ q: '地理' })).sparks.length === 1, '按正文/标签搜索')
  const dayRes = await s.sparkList({ group: 'day' })
  const dNow = new Date(a.spark.createdAt)
  const expectedDay = `${dNow.getFullYear()}-${String(dNow.getMonth() + 1).padStart(2, '0')}-${String(dNow.getDate()).padStart(2, '0')}`
  ok(Array.isArray(dayRes.groups) && dayRes.groups[0].key === expectedDay, '按天分组使用本地时区 YYYY-MM-DD')
  const m = await s.mergeSparks({ ids: [a.spark.id, b.spark.id], sessionId: 's' })
  ok(m.ok && m.merged === 2, '多条合并成思路')
}

console.log('== 路由：18 条路由、精简 /state 与 /thought/continue ==')
{
  const s = createStore({ dir: tmp() })
  const routes = new Map()
  registerRoutes({ register(r) { routes.set(r.path, r.handler); return () => {} } }, s)
  ok(routes.size === 18, `18 条路由（实际 ${routes.size}）`)
  ok(!routes.has('/plugins/dsh-sort-out-the-thoughts/critiques'), '已移除死路由 /critiques')
  const PREFIX = '/plugins/dsh-sort-out-the-thoughts'
  const call = (path, qs = '', method = 'GET', bodyObj = null) => new Promise((resolve) => {
    const req = new EventEmitter()
    req.method = method; req.url = PREFIX + path + qs
    req.headers = { host: '127.0.0.1:63022' }; req.socket = { remoteAddress: '127.0.0.1' }
    const res = { headersSent: false, writeHead(st) { this.status = st }, end(d) { let b; try { b = JSON.parse(d) } catch { b = d } resolve({ status: this.status, body: b }) } }
    routes.get(PREFIX + path)(req, res)
    setTimeout(() => {
      if (bodyObj !== null) req.emit('data', Buffer.from(JSON.stringify(bodyObj)))
      req.emit('end')
    }, 0)
  })
  ok((await call('/sparks', '?group=day')).status === 200, '/sparks?group=day')
  ok((await call('/debate/status', '?id=x')).status === 404, '/debate/status 不存在 id 返回 404')
  const st = await call('/state', '?sessionId=s1')
  ok(st.status === 200 && !('genres' in st.body) && !('stages' in st.body) && !('phases' in st.body), '/state 精简返回不含静态枚举')

  const t = await s.save({ sessionId: 'old-s', title: '旧思路', stage: 'archived', phase: 2, summary: '继续聊' })
  const cont = await call('/thought/continue', '', 'POST', { id: t.id, sessionId: 'new-s' })
  ok(cont.status === 200 && cont.body.ok === true && cont.body.active === true && cont.body.thought.stage === 'probing', '/thought/continue 绑定新会话、解归档并开启开关')
  const md = await s.markdown(t.id)
  ok(typeof md === 'string' && !md.includes('推进提醒'), '导出 Markdown 不再包含内部推进提醒噪声')
}

console.log('== 旧数据兼容 ==')
{
  const d = tmp()
  writeFileSync(join(d, 'sparks.json'), JSON.stringify({ version: 1, sparks: [{ id: 'old', text: '老随想', createdAt: '2026-01-01' }] }))
  const s = createStore({ dir: d })
  const l = await s.sparkList({})
  ok(l.sparks[0].starred === false && Array.isArray(l.sparks[0].tags), '旧随想补默认字段')
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`)
process.exit(fail ? 1 : 0)
