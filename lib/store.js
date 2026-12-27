/**
 * 思路库的落盘层。
 *
 * 只做三件事：读、写、查。不做任何 UI 或提示词决定，方便单独测。
 * 两个文件，都在 <DSH_HOME>/plugin-data/dsh-sort-out-the-thoughts/ 下面：
 *
 *   thoughts.json  { version, thoughts: Thought[] }
 *   mode.json      { activeSessions: string[] }
 *
 * 写入一律走「临时文件 + rename」，避免半截 JSON 把整个库读崩；
 * 并发写用一条 Promise 链串起来，不允许多个 save 互相覆盖。
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { randomUUID } from 'node:crypto'

export const GENRES = ['文章', '演讲稿', '自媒体文稿', '其他']

export const STAGES = ['raw', 'probing', 'shaped', 'outlined', 'drafted', 'archived']

/**
 * 三段推进（v0.4 重定义）：1 扩知识面（广度）→ 2 增深度（压力测试）→ 3 梳理清晰（秩序）。
 * 旧版第 3 段「跨领域调研」已并入第 1 段；旧版第 1 段「分清观点来源」降级为可选动作。
 * 由用户在对话里驱动，模型用工具记录当前段与本段结论。
 */
export const PHASES = [
  { id: 1, label: '扩知识面', hint: '换视角、找参照、跨领域类比、补反例、列利益相关方，把点摊成网' },
  { id: 2, label: '增深度', hint: '批判 → 每条自审是否成立 → 子代理辩论 → 只留站得住的' },
  { id: 3, label: '梳理清晰', hint: '结论先行、MECE 分组、砍冗余、定结构、落下一步' },
]

/** 批判裁决的三态，以及批判本身的生命周期。与 skill 数据契约保持一致。 */
export const CRITIQUE_STATUS = ['draft', 'self-rejected', 'pending', 'confirmed', 'disputed', 'refuted']
export const VERDICT_STATUS = ['confirmed', 'disputed', 'refuted']
/** 自审五问的字段名，全 boolean。机检只查字段齐不齐、evidence 空不空，质量留给模型。 */
export const SELF_AUDIT_KEYS = ['hasEvidence', 'notStrawman', 'notPreference', 'falsifiable', 'onTopic']

export function normalizePhase(value, fallback = 1) {
  const n = Number(value)
  return Number.isInteger(n) && n >= 1 && n <= 3 ? n : fallback
}

/** 单条批判是否合格：证据非空且自审五问全为 true。 */
export function isCritiqueValid(c) {
  return Boolean(
    c &&
    typeof c === 'object' &&
    String(c.evidence || '').trim() &&
    c.selfAudit &&
    SELF_AUDIT_KEYS.every((k) => c.selfAudit[k] === true),
  )
}

/**
 * 每一段的「产物清单」——借鉴论衡（lunheng-article-pipeline）的交付边界：
 * 换段之前先看这一段到底留下了什么。
 *
 * 全部是机械可判的「有 / 没有」，不做语义评判：写得好不好是人的事，
 * 机器只回答「这一段有没有产出」，免得用户一点推进就把空白段带进下一段。
 */
export const PHASE_DELIVERABLES = {
  1: [
    {
      id: 'knowledge',
      label: '知识增量清单（至少 3 条：新角度/事实/反例/参照）',
      has: (t) => Array.isArray(t.knowledge) && t.knowledge.length >= 3,
    },
    { id: 'notes', label: '第一段结论（知识面扩到了哪）', has: (t) => Boolean(phaseNote(t, 1)) },
    {
      id: 'content',
      label: '当前成形的东西（提纲、骨架或一段话）',
      has: (t) => Boolean(t.content && String(t.content).trim()),
    },
  ],
  2: [
    {
      id: 'critiques',
      label: '批判清单（至少 1 条通过自审且带证据）',
      has: (t) => {
        if (!Array.isArray(t.critiques)) return false
        const active = t.critiques.filter((c) => c && c.status !== 'self-rejected')
        return active.length >= 1 && active.every(isCritiqueValid)
      },
    },
    { id: 'notes', label: '第二段结论（哪些批判站得住）', has: (t) => Boolean(phaseNote(t, 2)) },
    {
      id: 'debate',
      label: '辩论已进行，或已显式标注跳过（provider 不可用/超时/用户跳过）',
      has: (t) => (Array.isArray(t.debateLogs) && t.debateLogs.length > 0) || Boolean(t.debateSkipped) || Boolean(t.debateStarted),
    },
  ],
  3: [
    { id: 'notes', label: '第三段结论（最终梳理结果）', has: (t) => Boolean(phaseNote(t, 3)) },
    {
      id: 'content',
      label: '成稿内容（有层级：至少 2 个 markdown 标题）',
      has: (t) => {
        const text = t && typeof t.content === 'string' ? t.content : ''
        return (text.match(/^#{1,6}\s+/gm) || []).length >= 2
      },
    },
    {
      id: 'questions',
      label: '还没想清的问题（至少一条）',
      has: (t) => Array.isArray(t.openQuestions) && t.openQuestions.length > 0,
    },
  ],
}

function phaseNote(thought, phase) {
  const notes = thought && thought.phaseNotes
  if (!notes || typeof notes !== 'object') return ''
  const value = notes[String(phase)]
  return typeof value === 'string' ? value.trim() : ''
}

/** 机检：这一段够不够格换到下一段。ok=false 时把缺哪几项原样交出去，让用户自己决定硬推。 */
export function checkGate(thought, phase) {
  const id = normalizePhase(phase !== undefined ? phase : thought && thought.phase)
  const items = (PHASE_DELIVERABLES[id] || []).map((deliverable) => {
    let ok = false
    try {
      ok = Boolean(deliverable.has(thought))
    } catch {
      ok = false
    }
    return { id: deliverable.id, label: deliverable.label, ok }
  })
  return { phase: id, ok: items.every((item) => item.ok), items }
}

export const STAGE_LABELS = {
  raw: '刚起念',
  probing: '追问中',
  shaped: '有骨架',
  outlined: '大纲定型',
  drafted: '成稿',
  archived: '已归档',
}

const MAX_REVISIONS = 40

function nowIso() {
  return new Date().toISOString()
}

/** 标题兜底：没给标题就拿主旨第一句，再不行给「未命名想法」。 */
function deriveTitle(patch, previous) {
  const given = typeof patch.title === 'string' ? patch.title.trim() : ''
  if (given) return given.slice(0, 120)
  if (previous && previous.title) return previous.title
  const summary = typeof patch.summary === 'string' ? patch.summary.trim() : ''
  const firstLine = summary.split(/\r?\n/).find((line) => line.trim()) || ''
  const cut = firstLine.replace(/^#+\s*/, '').slice(0, 40)
  if (cut) return cut
  return '未命名想法'
}

function normalizeGenre(value, fallback) {
  const text = typeof value === 'string' ? value.trim() : ''
  if (GENRES.includes(text)) return text
  return fallback || GENRES[0]
}

function normalizeStage(value, fallback) {
  const text = typeof value === 'string' ? value.trim() : ''
  if (STAGES.includes(text)) return text
  return fallback || 'raw'
}

/** 把工具传进来的一行一条问题串成数组，去空去重。 */
function normalizeQuestions(value, fallback) {
  if (Array.isArray(value)) {
    return value.map((item) => String(item).trim()).filter(Boolean).slice(0, 20)
  }
  if (typeof value === 'string') {
    const lines = value
      .split(/\r?\n/)
      .map((line) => line.replace(/^[-*\d.、\s]+/, '').trim())
      .filter(Boolean)
    if (lines.length) return lines.slice(0, 20)
  }
  return Array.isArray(fallback) ? fallback : []
}

/** 知识增量清单：只留 point 非空的对象，source/angle 兜底成空串。 */
function normalizeKnowledge(value, fallback) {
  if (!Array.isArray(value)) return Array.isArray(fallback) ? fallback : []
  return value
    .filter((item) => item && typeof item === 'object' && String(item.point || '').trim())
    .map((item) => ({
      point: String(item.point).trim().slice(0, 2000),
      source: typeof item.source === 'string' ? item.source.trim() : '',
      angle: typeof item.angle === 'string' ? item.angle.trim() : '',
    }))
    .slice(0, 100)
}

/** 批判清单：补齐默认字段与自审五问；status 只接受生命周期内的值。 */
function normalizeCritiques(value, fallback) {
  if (!Array.isArray(value)) return Array.isArray(fallback) ? fallback : []
  return value
    .filter((item) => item && typeof item === 'object' && String(item.claim || '').trim())
    .map((item, index) => {
      const audit = item.selfAudit && typeof item.selfAudit === 'object' ? item.selfAudit : {}
      const selfAudit = {}
      for (const key of SELF_AUDIT_KEYS) selfAudit[key] = audit[key] === true
      const severity = ['fatal', 'major', 'minor'].includes(item.severity) ? item.severity : 'major'
      const status = CRITIQUE_STATUS.includes(item.status) ? item.status : 'draft'
      return {
        id: typeof item.id === 'string' && item.id ? item.id : `crit_${index + 1}`,
        claim: String(item.claim).trim().slice(0, 4000),
        evidence: typeof item.evidence === 'string' ? item.evidence.trim() : '',
        severity,
        status,
        selfAudit,
        debate:
          item.debate && typeof item.debate === 'object'
            ? {
                rounds: Number(item.debate.rounds) || 0,
                opponentReason: typeof item.debate.opponentReason === 'string' ? item.debate.opponentReason : '',
                verdictAt: typeof item.debate.verdictAt === 'string' ? item.debate.verdictAt : '',
              }
            : { rounds: 0, opponentReason: '', verdictAt: '' },
      }
    })
    .slice(0, 50)
}

/** 辩论日志：裁决三态只接受 confirmed/disputed/refuted。 */
function normalizeDebateLogs(value, fallback) {
  if (!Array.isArray(value)) return Array.isArray(fallback) ? fallback : []
  return value
    .filter((item) => item && typeof item === 'object')
    .map((item, index) => ({
      id: typeof item.id === 'string' && item.id ? item.id : `debate_${index + 1}`,
      at: typeof item.at === 'string' ? item.at : nowIso(),
      provider: typeof item.provider === 'string' ? item.provider : '',
      verdicts: Array.isArray(item.verdicts)
        ? item.verdicts
            .filter((v) => v && typeof v === 'object' && typeof v.critiqueId === 'string')
            .map((v) => ({
              critiqueId: v.critiqueId,
              status: VERDICT_STATUS.includes(v.status) ? v.status : 'disputed',
              reason: typeof v.reason === 'string' ? v.reason.trim() : '',
            }))
        : [],
    }))
    .slice(0, 50)
}

const TERMINAL_CRITIQUE_STATUS = new Set(['confirmed', 'disputed', 'refuted'])

/** 合并批判列表：保留已有辩论记录，防止终态裁决回退成 draft/pending。 */
function mergeCritiques(incoming, previous) {
  const next = normalizeCritiques(incoming, previous)
  const prevList = Array.isArray(previous) ? previous : []
  if (!prevList.length) return next
  const byId = new Map()
  const byClaim = new Map()
  for (const p of prevList) {
    if (p && typeof p.id === 'string' && p.id) byId.set(p.id, p)
    if (p && typeof p.claim === 'string' && p.claim.trim()) byClaim.set(p.claim.trim(), p)
  }
  return next.map((item) => {
    const prev = byId.get(item.id) || byClaim.get(item.claim)
    if (!prev) return item
    const merged = { ...item }
    const prevDebate = prev.debate && typeof prev.debate === 'object' ? prev.debate : null
    const hasIncomingDebate =
      merged.debate && (merged.debate.rounds > 0 || merged.debate.opponentReason || merged.debate.verdictAt)
    if (prevDebate && !hasIncomingDebate && (prevDebate.rounds > 0 || prevDebate.opponentReason || prevDebate.verdictAt)) {
      merged.debate = {
        rounds: Number(prevDebate.rounds) || 0,
        opponentReason: typeof prevDebate.opponentReason === 'string' ? prevDebate.opponentReason : '',
        verdictAt: typeof prevDebate.verdictAt === 'string' ? prevDebate.verdictAt : '',
      }
    }
    if (TERMINAL_CRITIQUE_STATUS.has(prev.status) && (merged.status === 'draft' || merged.status === 'pending')) {
      merged.status = prev.status
    }
    return merged
  })
}

/**
 * 机检自审：跳过已标记 self-rejected 的条目，对其余批判检查 evidence 非空 + 自审五问全为 true。
 * 只回答"字段合不合规"，不评判批判质量——那是模型和子代理的事。
 */
export function auditCritiques(critiques) {
  const rows = normalizeCritiques(critiques, [])
  if (!rows.length) {
    return {
      ok: false,
      allPassed: false,
      reason: 'empty',
      total: 0,
      passed: 0,
      selfRejected: 0,
      rejected: [],
      items: [],
    }
  }
  const active = rows.filter((c) => c.status !== 'self-rejected')
  const selfRejected = rows.length - active.length
  if (!active.length) {
    return {
      ok: true,
      allPassed: false,
      reason: 'all-self-rejected',
      total: 0,
      passed: 0,
      selfRejected,
      rejected: [],
      items: [],
    }
  }
  const items = active.map((c) => {
    const problems = []
    if (!String(c.evidence || '').trim()) problems.push('没有证据')
    for (const key of SELF_AUDIT_KEYS) {
      if (c.selfAudit[key] !== true) problems.push(`自审未过：${key}`)
    }
    return { id: c.id, claim: c.claim, ok: problems.length === 0, problems }
  })
  const passed = items.filter((item) => item.ok).length
  const allPassed = items.length > 0 && passed === items.length
  return {
    ok: true,
    allPassed,
    reason: allPassed ? 'ok' : 'has-failures',
    total: items.length,
    passed,
    selfRejected,
    rejected: items.filter((item) => !item.ok),
    items,
  }
}

/** 把一行输入拆成正文与 #标签（模块级导出，便于单独测试与前端预览）。 */
export function parseSparkInput(raw) {
  const full = String(raw || '').trim()
  const tags = []
  let text = full
  const tagRe = /(?:^|\s)#([^\s#]+)/g
  let match
  while ((match = tagRe.exec(full)) !== null) tags.push(match[1].slice(0, 20))
  if (tags.length) text = full.replace(tagRe, ' ').replace(/\s+/g, ' ').trim()
  return { text: text.slice(0, 2000), tags: [...new Set(tags)].slice(0, 10) }
}

export function createStore({ dir, maxThoughts = 500 } = {}) {
  const base = dir || join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'plugin-data', 'dsh-sort-out-the-thoughts')
  const thoughtsFile = join(base, 'thoughts.json')
  const modeFile = join(base, 'mode.json')
  const sparksFile = join(base, 'sparks.json')
  const prefsFile = join(base, 'prefs.json')
  const MAX_SPARKS = 500

  const PREF_DEFAULTS = { dockHidden: false }

  let data = null
  let mode = null
  let sparkBox = null
  let prefs = null
  let chain = Promise.resolve()

  function serialize(task) {
    const run = chain.then(task, task)
    chain = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  async function ensureDir() {
    await mkdir(base, { recursive: true })
  }

  async function atomicWrite(file, payload) {
    await ensureDir()
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
    await writeFile(tmp, JSON.stringify(payload, null, 2), 'utf8')
    await rename(tmp, file)
  }

  async function loadThoughts() {
    if (data) return data
    try {
      const raw = await readFile(thoughtsFile, 'utf8')
      const parsed = JSON.parse(raw)
      const list = Array.isArray(parsed) ? parsed : parsed && Array.isArray(parsed.thoughts) ? parsed.thoughts : []
      data = { version: 1, thoughts: list.filter((item) => item && typeof item.id === 'string') }
    } catch {
      data = { version: 1, thoughts: [] }
    }
    return data
  }

  async function loadSparks() {
    if (sparkBox) return sparkBox
    try {
      const raw = await readFile(sparksFile, 'utf8')
      const parsed = JSON.parse(raw)
      sparkBox = { version: 1, sparks: Array.isArray(parsed && parsed.sparks) ? parsed.sparks : [] }
    } catch {
      sparkBox = { version: 1, sparks: [] }
    }
    sparkBox.sparks = sparkBox.sparks
      .filter((item) => item && typeof item.id === 'string')
      // 旧随想没有 starred / tags 字段，补齐默认，别让界面读到 undefined。
      .map((item) => ({
        ...item,
        starred: item.starred === true,
        tags: Array.isArray(item.tags) ? item.tags : [],
      }))
    return sparkBox
  }

  /**
   * 同步读一次开关状态。
   *
   * 提示词装配是同步的，等不了 await；如果这里走异步，进程刚起来的那几毫秒里
   * 「上个会话开着开关」就会读成关，第一句话白丢。文件只有几十字节，同步读值得。
   */
  function loadMode() {
    if (mode) return mode
    try {
      const parsed = JSON.parse(readFileSync(modeFile, 'utf8'))
      mode = { activeSessions: Array.isArray(parsed && parsed.activeSessions) ? parsed.activeSessions : [] }
    } catch {
      mode = { activeSessions: [] }
    }
    return mode
  }

  // ---------- 读 ----------

  function list({ query, genre, includeArchived = true } = {}) {
    return serialize(async () => {
      const store = await loadThoughts()
      const needle = typeof query === 'string' ? query.trim().toLowerCase() : ''
      const rows = store.thoughts
        .filter((item) => (includeArchived ? true : item.stage !== 'archived'))
        .filter((item) => (genre && GENRES.includes(genre) ? item.genre === genre : true))
        .filter((item) => {
          if (!needle) return true
          const haystack = `${item.title || ''}\n${item.summary || ''}\n${item.content || ''}`.toLowerCase()
          return haystack.includes(needle)
        })
        .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))
        .map((item) => ({
          id: item.id,
          title: item.title,
          genre: item.genre,
          stage: item.stage,
          phase: normalizePhase(item.phase),
          summary: item.summary || '',
          updatedAt: item.updatedAt || item.createdAt || '',
          openQuestions: Array.isArray(item.openQuestions) ? item.openQuestions.length : 0,
          archived: item.stage === 'archived',
        }))
      return rows
    })
  }

  function get(id) {
    return serialize(async () => {
      const store = await loadThoughts()
      const found = store.thoughts.find((item) => item.id === id)
      if (found && (!found.advanceAsked || typeof found.advanceAsked !== 'object')) found.advanceAsked = {}
      return found || null
    })
  }

  // ---------- 写 ----------

  function save(patch = {}) {
    return serialize(async () => {
      const store = await loadThoughts()
      const existing = patch.id ? store.thoughts.find((item) => item.id === patch.id) : null
      const timestamp = nowIso()

      if (existing) {
        if (typeof patch.title === 'string') existing.title = deriveTitle(patch, existing)
        if (typeof patch.genre === 'string') existing.genre = normalizeGenre(patch.genre, existing.genre)
        if (typeof patch.stage === 'string') existing.stage = normalizeStage(patch.stage, existing.stage)
        if (patch.phase !== undefined) {
          // 模型有时会拿着旧上下文把段位写回更靠前的一段，这里只准往前，
          // 倒退只能靠人手点按钮（或 advance 工具），不然按钮和会话就打架。
          const asked = normalizePhase(patch.phase, existing.phase)
          existing.phase = Math.max(Number(existing.phase) || 1, asked)
        }
        if (typeof patch.summary === 'string') existing.summary = patch.summary.trim()
        if (typeof patch.content === 'string') existing.content = patch.content
        if (patch.openQuestions !== undefined) {
          existing.openQuestions = normalizeQuestions(patch.openQuestions, existing.openQuestions)
        }
        if (patch.knowledge !== undefined) existing.knowledge = normalizeKnowledge(patch.knowledge, existing.knowledge)
        if (patch.critiques !== undefined) existing.critiques = mergeCritiques(patch.critiques, existing.critiques)
        if (patch.debateLogs !== undefined) existing.debateLogs = normalizeDebateLogs(patch.debateLogs, existing.debateLogs)
        if (typeof patch.debateSkipped === 'string' || patch.debateSkipped === true) {
          existing.debateSkipped = patch.debateSkipped === true ? 'user' : patch.debateSkipped
        }
        if (patch.debateStarted === true) existing.debateStarted = true
        if (typeof patch.notes === 'string' && patch.notes.trim()) {
          if (!existing.phaseNotes || typeof existing.phaseNotes !== 'object') existing.phaseNotes = {}
          existing.phaseNotes[String(existing.phase || 1)] = patch.notes.trim()
        }
        if (typeof patch.sessionId === 'string' && patch.sessionId) existing.sessionId = patch.sessionId
        existing.updatedAt = timestamp
        pushRevision(existing, timestamp)
        await atomicWrite(thoughtsFile, store)
        return existing
      }

      if (store.thoughts.length >= maxThoughts) {
        // 满了就优先淘汰非活跃会话里最老的已归档条目，再兜底最老的非活跃条目；全部活跃时跳过淘汰。
        const activeIds = new Set(loadMode().activeSessions)
        const candidates = store.thoughts
          .filter((item) => !item.sessionId || !activeIds.has(item.sessionId))
          .sort((a, b) => String(a.updatedAt || '').localeCompare(String(b.updatedAt || '')))
        const victim = candidates.find((item) => item.stage === 'archived') || candidates[0]
        if (victim) store.thoughts = store.thoughts.filter((item) => item.id !== victim.id)
      }

      const created = {
        id: patch.id || `thought_${randomUUID().slice(0, 8)}`,
        schemaVersion: 2,
        title: deriveTitle(patch, null),
        genre: normalizeGenre(patch.genre, GENRES[0]),
        stage: normalizeStage(patch.stage, 'raw'),
        phase: normalizePhase(patch.phase, 1),
        phaseNotes: {},
        advanceAsked: {},
        summary: typeof patch.summary === 'string' ? patch.summary.trim() : '',
        content: typeof patch.content === 'string' ? patch.content : '',
        openQuestions: normalizeQuestions(patch.openQuestions, []),
        knowledge: normalizeKnowledge(patch.knowledge, []),
        critiques: normalizeCritiques(patch.critiques, []),
        debateLogs: normalizeDebateLogs(patch.debateLogs, []),
        debateSkipped: typeof patch.debateSkipped === 'string' ? patch.debateSkipped : '',
        debateStarted: patch.debateStarted === true,
        sessionId: typeof patch.sessionId === 'string' ? patch.sessionId : '',
        createdAt: timestamp,
        updatedAt: timestamp,
        revisions: [],
      }
      if (typeof patch.notes === 'string' && patch.notes.trim()) {
        created.phaseNotes[String(created.phase)] = patch.notes.trim()
      }
      pushRevision(created, timestamp)
      store.thoughts.push(created)
      await atomicWrite(thoughtsFile, store)
      return created
    })
  }

  function pushRevision(thought, timestamp) {
    if (!Array.isArray(thought.revisions)) thought.revisions = []
    const last = thought.revisions[thought.revisions.length - 1]
    const snapshot = {
      at: timestamp,
      stage: thought.stage,
      phase: normalizePhase(thought.phase),
      summary: thought.summary,
      title: thought.title,
    }
    if (last && last.stage === snapshot.stage && last.phase === snapshot.phase && last.summary === snapshot.summary && last.title === snapshot.title) {
      return
    }
    thought.revisions.push(snapshot)
    if (thought.revisions.length > MAX_REVISIONS) {
      thought.revisions = thought.revisions.slice(-MAX_REVISIONS)
    }
  }

  function remove(id) {
    return serialize(async () => {
      const store = await loadThoughts()
      const before = store.thoughts.length
      store.thoughts = store.thoughts.filter((item) => item.id !== id)
      if (store.thoughts.length === before) return false
      await atomicWrite(thoughtsFile, store)
      return true
    })
  }

  // ---------- 导出 ----------

  function markdown(id) {
    return serialize(async () => {
      const store = await loadThoughts()
      const item = store.thoughts.find((row) => row.id === id)
      if (!item) return null
      const lines = []
      lines.push(`# ${item.title || '未命名想法'}`)
      lines.push('')
      lines.push(`- 体裁：${item.genre}`)
      lines.push(`- 阶段：${STAGE_LABELS[item.stage] || item.stage}`)
      lines.push(`- 创建：${item.createdAt || ''}`)
      lines.push(`- 最近更新：${item.updatedAt || ''}`)
      lines.push('')
      if (item.summary) {
        lines.push('## 主旨')
        lines.push('')
        lines.push(item.summary)
        lines.push('')
      }
      if (Array.isArray(item.openQuestions) && item.openQuestions.length) {
        lines.push('## 还没想清的问题')
        lines.push('')
        for (const question of item.openQuestions) lines.push(`- ${question}`)
        lines.push('')
      }
      const knowledge = normalizeKnowledge(item.knowledge, [])
      if (knowledge.length) {
        lines.push('## 第一段 · 知识增量')
        lines.push('')
        for (const k of knowledge) {
          lines.push(`- ${k.point}${k.source ? `（来源：${k.source}）` : ''}${k.angle ? `〔${k.angle}〕` : ''}`)
        }
        lines.push('')
      }
      const critiques = normalizeCritiques(item.critiques, [])
      const shown = critiques.filter((c) => c.status === 'confirmed' || c.status === 'disputed' || c.status === 'draft')
      if (shown.length) {
        lines.push('## 第二段 · 批判（经自审与辩论）')
        lines.push('')
        for (const c of shown) {
          const tag = c.status === 'confirmed' ? '确实成立' : c.status === 'disputed' ? '无定论' : '草稿'
          lines.push(`- [${tag}｜${c.severity}] ${c.claim}`)
          if (c.evidence) lines.push(`  - 证据：${c.evidence}`)
          if (c.debate && c.debate.opponentReason) lines.push(`  - 对手意见：${c.debate.opponentReason}`)
        }
        lines.push('')
        if (item.debateSkipped) lines.push(`> 辩论未进行：${item.debateSkipped}（批判未经对手验证）`, '')
      }
      if (item.content) {
        lines.push('## 当前成形的内容')
        lines.push('')
        lines.push(item.content)
        lines.push('')
      }
      const notes = item.phaseNotes || {}
      const filled = PHASES.filter((p) => typeof notes[String(p.id)] === 'string' && notes[String(p.id)].trim())
      if (filled.length) {
        lines.push('## 三段推进')
        lines.push('')
        for (const p of PHASES) {
          const body = notes[String(p.id)]
          if (!body || !String(body).trim()) continue
          lines.push(`### ${p.id}. ${p.label}——${p.hint}`)
          lines.push('')
          lines.push(String(body).trim())
          lines.push('')
        }
      }
      if (Array.isArray(item.revisions) && item.revisions.length > 1) {
        lines.push('## 演化轨迹')
        lines.push('')
        for (const rev of item.revisions) {
          const label = STAGE_LABELS[rev.stage] || rev.stage
          lines.push(`- ${rev.at} · ${label} · 第${rev.phase || 1}段 · ${rev.summary || rev.title || ''}`.trimEnd())
        }
        lines.push('')
      }
      return lines.join('\n')
    })
  }

  // ---------- 会话开关 ----------

  function isActive(sessionId) {
    if (!sessionId) return false
    return loadMode().activeSessions.includes(sessionId)
  }

  async function hydrateMode() {
    return loadMode()
  }

  function activeSessions() {
    return loadMode().activeSessions.slice()
  }

  function setActive(sessionId, on) {
    return serialize(async () => {
      if (!sessionId) return false
      const current = loadMode()
      const has = current.activeSessions.includes(sessionId)
      if (on && !has) current.activeSessions.push(sessionId)
      if (!on && has) current.activeSessions = current.activeSessions.filter((id) => id !== sessionId)
      await atomicWrite(modeFile, current)
      return current.activeSessions.includes(sessionId)
    })
  }


  /**
   * 「这一段该收尾了」的提醒闸门：同一段只放行一次。
   * 返回 shouldAsk=false 时，调用方必须闭嘴——不能再问第二次。
   */
  function markAdvanceAsked(id, phase) {
    return serialize(async () => {
      const store = await loadThoughts()
      const found = store.thoughts.find((item) => item.id === id)
      if (!found) return null
      const from = normalizePhase(phase !== undefined ? phase : found.phase)
      if (!found.advanceAsked || typeof found.advanceAsked !== 'object') found.advanceAsked = {}
      const already = Boolean(found.advanceAsked[String(from)])
      if (!already) {
        found.advanceAsked[String(from)] = true
        found.updatedAt = nowIso()
        await atomicWrite(thoughtsFile, store)
      }
      return { shouldAsk: !already, from, to: from < 3 ? from + 1 : 0 }
    })
  }

  // ---------- 批判自审 / 辩论裁决（v0.4） ----------

  /** 已保存批判的机检视图；调 action=audit 时用。 */
  function inspectCritiques(id) {
    return serialize(async () => {
      const store = await loadThoughts()
      const found = store.thoughts.find((item) => item.id === id)
      if (!found) return null
      const result = auditCritiques(found.critiques || [])
      return { ...result, critiques: normalizeCritiques(found.critiques, []) }
    })
  }

  /**
   * 辩论子代理把裁决写回。每条 verdict 对应一个 critiqueId，三态之一。
   * 写回时同时更新对应批判的 status 和 debate 字段，保持两处一致。
   */
  function recordDebate({ thoughtId, verdicts, provider } = {}) {
    return serialize(async () => {
      const store = await loadThoughts()
      const found = store.thoughts.find((item) => item.id === thoughtId)
      if (!found) return { ok: false, reason: 'not-found' }
      if (!Array.isArray(found.debateLogs)) found.debateLogs = []
      if (!Array.isArray(found.critiques)) found.critiques = []

      const at = nowIso()
      const clean = Array.isArray(verdicts)
        ? verdicts
            .filter((v) => v && typeof v === 'object' && typeof v.critiqueId === 'string')
            .map((v) => ({
              critiqueId: v.critiqueId,
              status: VERDICT_STATUS.includes(v.status) ? v.status : 'disputed',
              reason: typeof v.reason === 'string' ? v.reason.trim() : '',
            }))
        : []
      const log = {
        id: `debate_${randomUUID().slice(0, 8)}`,
        at,
        provider: typeof provider === 'string' ? provider : '',
        verdicts: clean,
      }
      found.debateLogs.push(log)
      if (found.debateLogs.length > 50) found.debateLogs = found.debateLogs.slice(-50)

      // 用最新一轮裁决覆盖每条批判的状态；被驳倒的也留档，只是不再呈现给用户。
      for (const verdict of clean) {
        const critique = found.critiques.find((c) => c.id === verdict.critiqueId)
        if (!critique) continue
        critique.status = verdict.status
        if (!critique.debate || typeof critique.debate !== 'object') critique.debate = {}
        critique.debate.rounds = (Number(critique.debate.rounds) || 0) + 1
        critique.debate.opponentReason = verdict.reason
        critique.debate.verdictAt = at
      }
      // 辩论真的发生了，就清掉发起标记和跳过标记。
      found.debateStarted = false
      found.debateSkipped = ''
      found.updatedAt = at
      pushRevision(found, at)
      await atomicWrite(thoughtsFile, store)
      return { ok: true, id: found.id, debateId: log.id, applied: clean.length }
    })
  }

  /** 辩论状态内核：不碰 serialize，供已持有 store 锁的调用方复用，避免自己等自己。 */
  function debateStatusOf(found) {
    if (!found) return null
    const logs = normalizeDebateLogs(found.debateLogs, [])
    const critiques = normalizeCritiques(found.critiques, [])
    const presentable = critiques.filter((c) => c.status === 'confirmed' || c.status === 'disputed')
    return {
      id: found.id,
      hasDebate: logs.length > 0,
      debateStarted: Boolean(found.debateStarted),
      debateSkipped: found.debateSkipped || '',
      lastDebateAt: logs.length ? logs[logs.length - 1].at : '',
      total: critiques.length,
      presentable: presentable.map((c) => ({ id: c.id, claim: c.claim, severity: c.severity, status: c.status })),
      refuted: critiques.filter((c) => c.status === 'refuted').length,
      selfRejected: critiques.filter((c) => c.status === 'self-rejected').length,
    }
  }

  /** 辩论状态：有没有裁决回写、通过自审的批判各自什么状态。 */
  function debateStatus(id) {
    return serialize(async () => {
      const store = await loadThoughts()
      return debateStatusOf(store.thoughts.find((item) => item.id === id))
    })
  }

  /** 标记辩论跳过（provider 不可用 / 超时 / 用户跳过），如实留痕。 */
  function markDebateSkipped(id, reason) {
    return serialize(async () => {
      const store = await loadThoughts()
      const found = store.thoughts.find((item) => item.id === id)
      if (!found) return { ok: false, reason: 'not-found' }
      found.debateSkipped = typeof reason === 'string' && reason ? reason : 'user'
      // use-agent-subagent 是把辩论交给主 agent 用原生 subagent 真去做，
      // 辩论还在进行，不能提前把批判标成 disputed，否则真正裁决回来会覆盖，
      // 用户也可能提前看到"无定论"。只有真跳过（超时/无provider）才按无定论标注。
      if (found.debateSkipped === 'use-agent-subagent') {
        found.updatedAt = nowIso()
        await atomicWrite(thoughtsFile, store)
        return { ok: true, id: found.id, debateSkipped: found.debateSkipped }
      }
      // 辩论没起来，通过自审的批判按「无定论」处理，用户才能看到它们；
      // 不冒充 confirmed，界面照样标注"未经对手验证"。
      if (Array.isArray(found.critiques)) {
        for (const c of found.critiques) {
          if (c && (c.status === 'pending' || c.status === 'draft') && String(c.evidence || '').trim()) {
            c.status = 'disputed'
            if (!c.debate || typeof c.debate !== 'object') c.debate = {}
            c.debate.opponentReason = '辩论未进行，按无定论处理'
            c.debate.verdictAt = nowIso()
          }
        }
      }
      found.updatedAt = nowIso()
      await atomicWrite(thoughtsFile, store)
      return { ok: true, id: found.id, debateSkipped: found.debateSkipped }
    })
  }

  // ---------- 当前想法 / 换段 ----------

  /** 一个会话里只有一条「正在推进」的想法：最近更新、且没归档的那条。 */
  function pickCurrent(thoughts, sessionId) {
    if (!sessionId) return null
    const rows = thoughts
      .filter((item) => item && item.sessionId === sessionId && item.stage !== 'archived')
      .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))
    return rows[0] || null
  }

  function currentThought(sessionId) {
    return serialize(async () => {
      const store = await loadThoughts()
      return pickCurrent(store.thoughts, sessionId)
    })
  }

  /**
   * 同步版：系统提示词装配是同步的，等不了 await。
   * 只在内存里已经载入过思路库时才有值，载入前返回 null——最多第一轮少一行进度提示。
   */
  function currentThoughtSync(sessionId) {
    if (!sessionId || !data) return null
    return pickCurrent(data.thoughts, sessionId)
  }

  async function hydrateThoughts() {
    return loadThoughts()
  }

  /**
   * 用户点「推进」：把当前想法换到下一段。
   *
   * force=false 时先过机检，缺产物就不动、把缺哪几项交回去；
   * force=true 是用户看完清单仍然要硬推，那就推。
   * 已经在第 3 段时，推进 = 定稿归档。
   */
  function advancePhase({ sessionId, id, force = false } = {}) {
    return serialize(async () => {
      const store = await loadThoughts()
      let found = null
      if (id) found = store.thoughts.find((item) => item.id === id) || null
      if (!found) found = pickCurrent(store.thoughts, sessionId)
      if (!found) return { ok: false, reason: 'no-thought' }

      const phase = normalizePhase(found.phase)
      const gate = checkGate(found, phase)

      if (found.stage === 'archived') return { ok: false, reason: 'archived', id: found.id, phase, gate }
      if (!force && !gate.ok) return { ok: false, reason: 'gate', id: found.id, phase, gate }

      const at = nowIso()
      if (!Array.isArray(found.advanceHistory)) found.advanceHistory = []

      if (phase >= 3) {
        found.stage = 'archived'
        found.updatedAt = at
        found.advanceHistory.push({ from: 3, to: 0, at, forced: Boolean(force) })
        pushRevision(found, at)
        await atomicWrite(thoughtsFile, store)
        return { ok: true, id: found.id, phase: 3, archived: true, gate, forced: Boolean(force) }
      }

      const to = phase + 1
      found.phase = to
      found.updatedAt = at
      if (!found.advanceAsked || typeof found.advanceAsked !== 'object') found.advanceAsked = {}
      // 进了新的一段，就重新给模型一次「该收尾了」的提醒额度。
      delete found.advanceAsked[String(to)]
      found.advanceHistory.push({ from: phase, to, at, forced: Boolean(force) })
      pushRevision(found, at)
      await atomicWrite(thoughtsFile, store)
      return { ok: true, id: found.id, phase: to, archived: false, gate, forced: Boolean(force) }
    })
  }

  /**
   * 这条想法里到底有没有东西。
   * 刚点「去研究」建出来的那条是空的——那会儿还一句话都没聊，
   * 前端不该把「推进到第 N 段」摆出来，等真落下东西再说。
   */
  function hasMaterial(thought) {
    if (!thought) return false
    if (String(thought.content || '').trim()) return true
    const notes = thought.phaseNotes || {}
    for (const phase of PHASES) {
      if (typeof notes[String(phase.id)] === 'string' && notes[String(phase.id)].trim()) return true
    }
    if (Array.isArray(thought.openQuestions) && thought.openQuestions.length > 0) return true
    return false
  }

  /** 给前端一次拿全：开关、当前想法、这段的产物机检。 */
  function status(sessionId) {
    return serialize(async () => {
      const store = await loadThoughts()
      const current = pickCurrent(store.thoughts, sessionId)
      return {
        active: isActive(sessionId),
        current: current
          ? {
              id: current.id,
              title: current.title,
              stage: current.stage,
              phase: normalizePhase(current.phase),
              genre: current.genre,
              filled: hasMaterial(current),
              schemaVersion: Number(current.schemaVersion) || 1,
              knowledgeCount: Array.isArray(current.knowledge) ? current.knowledge.length : 0,
              critiqueCount: Array.isArray(current.critiques) ? current.critiques.length : 0,
              debate: debateStatusOf(current),
            }
          : null,
        gate: current ? checkGate(current, current.phase) : null,
      }
    })
  }

  // ---- 随想记录本 ----
  // 想法还碎的时候先丢进这里，别逼用户当场给它起标题、定体裁。

  /** 随想列表。可选 q 关键词 / starred 只看星标 / group 分组方式。排序：星标在前，再按时间倒序。 */
  function sparkList({ q, starredOnly = false, group } = {}) {
    return serialize(async () => {
      const box = await loadSparks()
      const needle = typeof q === 'string' ? q.trim().toLowerCase() : ''
      let rows = box.sparks.filter((item) => {
        if (starredOnly && item.starred !== true) return false
        if (!needle) return true
        return String(item.text || '').toLowerCase().includes(needle) ||
          (Array.isArray(item.tags) && item.tags.some((tag) => String(tag).toLowerCase().includes(needle)))
      })
      rows = [...rows].sort((a, b) => {
        if (a.starred !== b.starred) return a.starred ? -1 : 1
        return String(b.createdAt || '').localeCompare(String(a.createdAt || ''))
      })
      const result = { sparks: rows, total: box.sparks.length, starred: box.sparks.filter((s) => s.starred).length }
      if (group === 'starred') {
        result.groups = [
          { key: 'starred', label: '星标', items: rows.filter((s) => s.starred) },
          { key: 'recent', label: '最近', items: rows.filter((s) => !s.starred) },
        ].filter((g) => g.items.length)
      } else if (group === 'day') {
        const byDay = new Map()
        for (const spark of rows) {
          let day = '未知日期'
          if (spark.createdAt) {
            const d = new Date(spark.createdAt)
            if (!Number.isNaN(d.getTime())) {
              const y = d.getFullYear()
              const m = String(d.getMonth() + 1).padStart(2, '0')
              const dd = String(d.getDate()).padStart(2, '0')
              day = `${y}-${m}-${dd}`
            } else {
              day = String(spark.createdAt).slice(0, 10) || '未知日期'
            }
          }
          if (!byDay.has(day)) byDay.set(day, [])
          byDay.get(day).push(spark)
        }
        result.groups = [...byDay.entries()].map(([key, items]) => ({ key, label: key, items }))
      }
      return result
    })
  }

  function addSpark({ text, tags } = {}) {
    return serialize(async () => {
      const parsed = parseSparkInput(text)
      if (!parsed.text) return { ok: false, reason: 'empty' }
      const cleanTags = Array.isArray(tags) ? tags.map((t) => String(t).trim().slice(0, 20)).filter(Boolean) : parsed.tags
      const box = await loadSparks()
      const at = nowIso()
      const spark = {
        id: `spark_${randomUUID().slice(0, 8)}`,
        text: parsed.text,
        tags: [...new Set(cleanTags)].slice(0, 10),
        starred: false,
        createdAt: at,
        updatedAt: at,
        thoughtId: '',
      }
      box.sparks.unshift(spark)
      if (box.sparks.length > MAX_SPARKS) box.sparks = box.sparks.slice(0, MAX_SPARKS)
      await atomicWrite(sparksFile, box)
      return { ok: true, spark }
    })
  }

  function updateSpark({ id, text, tags, starred } = {}) {
    return serialize(async () => {
      const box = await loadSparks()
      const spark = box.sparks.find((item) => item.id === id)
      if (!spark) return { ok: false, reason: 'not-found' }
      if (text !== undefined) {
        const parsed = parseSparkInput(text)
        if (!parsed.text) return { ok: false, reason: 'empty' }
        spark.text = parsed.text
        if (!Array.isArray(tags)) spark.tags = parsed.tags
      }
      if (Array.isArray(tags)) spark.tags = tags.map((t) => String(t).trim().slice(0, 20)).filter(Boolean).slice(0, 10)
      if (typeof starred === 'boolean') spark.starred = starred
      spark.updatedAt = nowIso()
      await atomicWrite(sparksFile, box)
      return { ok: true, spark }
    })
  }

  /** 切换星标，返回新状态。 */
  function toggleSparkStar(id) {
    return serialize(async () => {
      const box = await loadSparks()
      const spark = box.sparks.find((item) => item.id === id)
      if (!spark) return { ok: false, reason: 'not-found' }
      spark.starred = !spark.starred
      spark.updatedAt = nowIso()
      await atomicWrite(sparksFile, box)
      return { ok: true, id, starred: spark.starred }
    })
  }

  function removeSpark({ id } = {}) {
    return serialize(async () => {
      const box = await loadSparks()
      const before = box.sparks.length
      box.sparks = box.sparks.filter((item) => item.id !== id)
      if (box.sparks.length === before) return { ok: false, reason: 'not-found' }
      await atomicWrite(sparksFile, box)
      return { ok: true }
    })
  }

  /**
   * 从一条随想直接开一条思路。
   * 注意：这里不能把 save() 套进 serialize() 里——save 自己也会排队，套起来就是自己等自己。
   * 所以拆成「读随想 → 存思路 → 回写随想」三段顺序 await。
   */
  function startFromSpark({ id, sessionId, opening, title } = {}) {
    return (async () => {
      const found = await serialize(async () => {
        const box = await loadSparks()
        const spark = box.sparks.find((item) => item.id === id)
        return spark ? { id: spark.id, text: spark.text } : null
      })
      if (!found) return { ok: false, reason: 'not-found' }

      const thought = await save({
        sessionId: sessionId || '',
        title: typeof title === 'string' && title.trim() ? title.trim() : undefined,
        summary: found.text,
        stage: 'raw',
        phase: 1,
      })

      const at = nowIso()
      await serialize(async () => {
        const box = await loadSparks()
        const spark = box.sparks.find((item) => item.id === id)
        if (spark) {
          spark.thoughtId = thought.id
          spark.usedAt = at
          spark.updatedAt = at
        }
        await atomicWrite(sparksFile, box)
      })

      return {
        ok: true,
        spark: { id: found.id },
        thought: { id: thought.id, title: thought.title, phase: normalizePhase(thought.phase) },
        opening: typeof opening === 'string' && opening.trim() ? opening.trim() : '',
      }
    })()
  }

  /**
   * 把多条随想合成一条思路：正文按顺序列在 knowledge 里，summary 用第一行。
   * 不删原随想，只回写 thoughtId——用户还能回去看原始碎片。
   */
  function mergeSparks({ ids, sessionId, title } = {}) {
    return (async () => {
      if (!Array.isArray(ids) || !ids.length) return { ok: false, reason: 'no-ids' }
      const found = await serialize(async () => {
        const box = await loadSparks()
        return ids
          .map((id) => box.sparks.find((item) => item.id === id))
          .filter((item) => item && typeof item.text === 'string' && item.text.trim())
          .map((item) => ({ id: item.id, text: item.text.trim(), tags: item.tags || [] }))
      })
      if (!found.length) return { ok: false, reason: 'not-found' }

      const body = found.map((s, i) => `## 随想 ${i + 1}\n${s.text}`).join('\n\n')
      const allTags = [...new Set(found.flatMap((s) => s.tags))].slice(0, 10)
      const thought = await save({
        sessionId: sessionId || '',
        title: typeof title === 'string' && title.trim() ? title.trim() : undefined,
        summary: found[0].text,
        content: body,
        stage: 'raw',
        phase: 1,
      })
      if (allTags.length) await save({ id: thought.id, knowledge: allTags.map((t) => ({ point: t, angle: '随想标签' })) })

      const at = nowIso()
      await serialize(async () => {
        const box = await loadSparks()
        for (const id of found.map((s) => s.id)) {
          const spark = box.sparks.find((item) => item.id === id)
          if (spark) {
            spark.thoughtId = thought.id
            spark.usedAt = at
            spark.updatedAt = at
          }
        }
        await atomicWrite(sparksFile, box)
      })
      return { ok: true, merged: found.length, thought: { id: thought.id, title: thought.title } }
    })()
  }

  // ---------------- 偏好（挂件显隐） ----------------

  function loadPrefs() {
    if (prefs) return prefs
    try {
      const parsed = JSON.parse(readFileSync(prefsFile, 'utf8'))
      prefs = { dockHidden: parsed && parsed.dockHidden === true }
    } catch {
      prefs = { ...PREF_DEFAULTS }
    }
    return prefs
  }

  function getPrefs() {
    return { ...loadPrefs() }
  }

  function setPrefs(patch) {
    return serialize(async () => {
      const current = { ...loadPrefs() }
      if (patch && typeof patch.dockHidden === 'boolean') current.dockHidden = patch.dockHidden
      prefs = current
      await atomicWrite(prefsFile, current)
      return { ...current }
    })
  }

  /** 将已有思路重新绑定到新会话继续梳理；若已归档则恢复为 probing。 */
  function continueThought({ id, sessionId } = {}) {
    return serialize(async () => {
      if (!id || !sessionId) return { ok: false, reason: 'missing-params' }
      const store = await loadThoughts()
      const found = store.thoughts.find((item) => item.id === id)
      if (!found) return { ok: false, reason: 'not-found' }
      const at = nowIso()
      found.sessionId = sessionId
      if (found.stage === 'archived') found.stage = 'probing'
      found.updatedAt = at
      pushRevision(found, at)
      await atomicWrite(thoughtsFile, store)
      return {
        ok: true,
        thought: {
          id: found.id,
          title: found.title,
          phase: normalizePhase(found.phase),
          stage: found.stage,
          summary: found.summary || '',
          genre: found.genre,
        },
      }
    })
  }

  return {
    dir: base,
    markAdvanceAsked,
    inspectCritiques,
    recordDebate,
    debateStatus,
    markDebateSkipped,
    list,
    get,
    save,
    remove,
    markdown,
    hydrateMode,
    hydrateThoughts,
    isActive,
    activeSessions,
    setActive,
    currentThought,
    currentThoughtSync,
    advancePhase,
    status,
    continueThought,
    sparkList,
    addSpark,
    updateSpark,
    toggleSparkStar,
    removeSpark,
    startFromSpark,
    mergeSparks,
    parseSparkInput,
    getPrefs,
    setPrefs,
  }
}
