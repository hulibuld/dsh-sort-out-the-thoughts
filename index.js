/**
 * dsh-sort-out-the-thoughts — 宿主半边（v0.5）。
 *
 * 五件事：
 *   1. 按会话门控的 systemPrompt 段落（轻量规则说明）。
 *   2. agent/pre-step 钩子：首次进入某思路某段时注入完整段位指令，同段后续轮次只注入 1 行状态锚点。
 *   3. sort_out_thoughts / sort_out_debate 两个工具，让模型落盘进展与辩论裁决。
 *   4. 随包注册 4 个精简 skill（总控 + 三段各 1 个）。
 *   5. 本机 HTTP 路由，给开关、随想本和 Thoughts Center 用。
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import {
  createStore,
  GENRES,
  normalizePhase,
  PHASES,
  STAGES,
  VERDICT_STATUS,
} from './lib/store.js'
import { registerRoutes } from './lib/routes.js'

export const name = 'sort-out-the-thoughts'

export const inject = ['webServer', 'tools', 'systemPrompt', 'skills']

/** systemPrompt：简短规则说明，主力交给 pre-step 自适应注入。 */
const MODE_PROMPT = [
  '【梳理模式已开启】按三段推进，不跳段：①扩知识面 ②增深度（批判→自审→子代理辩论）③梳理清晰。',
  '每轮实质讨论结束前必须调用 sort_out_thoughts 落盘。当前段位与必读 skill 以注入指令为准；用户说定稿时调用 action=finish 归档。',
].join('')

/** 三段各对应 1 个合并后的精简 skill，彻底消除口径分歧与上下文膨胀。 */
const PHASE_SKILLS = {
  1: ['sot-phase1-expand'],
  2: ['sot-phase2-critique'],
  3: ['sot-phase3-structure'],
}

const PHASE_ACTION = {
  1: '读 `sot-phase1-expand`，按需选 2-3 种视角扩充知识面，产出至少 3 条知识增量（带 point，尽量标 source/angle），调用 sort_out_thoughts(action=save, phase=1, knowledge=[...], notes=..., content=...)。',
  2: '读 `sot-phase2-critique`，产出带证据的批判并过五问自审（没过标 self-rejected）。先 save 落盘，再调 action=audit 机检；通过后调 action=debate 获取反对者任务 prompt 并用原生 subagent 执行辩论，结果由子代理调 sort_out_debate 写回（或吐 JSON 由你代写）。最后只把 confirmed 和 disputed 呈现给用户，refuted 不出现。',
  3: '读 `sot-phase3-structure`，把前两段产物压成结论先行、MECE 分组、去冗余的成稿。调 sort_out_thoughts(action=save, phase=3, notes=..., content=含至少2个markdown标题, open_questions=...)。用户明确说定稿时调 action=finish。',
}

function buildDirective(current, isFirstInPhase) {
  const phase = current ? normalizePhase(current.phase) : 1
  const meta = PHASES.find((item) => item.id === phase) || PHASES[0]
  const skill = PHASE_SKILLS[phase][0]
  const title = current && current.title ? `《${current.title}》` : ''

  if (!isFirstInPhase) {
    const progress =
      phase === 1
        ? `已存知识 ${Array.isArray(current?.knowledge) ? current.knowledge.length : 0}/3`
        : phase === 2
          ? `已存批判 ${Array.isArray(current?.critiques) ? current.critiques.length : 0} 条`
          : `成稿${current?.content ? '已起草' : '未起草'}`
    return `【梳理模式 · 第${phase}段「${meta.label}」${title ? ` ${title}` : ''}｜${progress}】继续本段梳理；本轮实质讨论结束前调用 sort_out_thoughts(action=save, phase=${phase}, ...) 落盘。`
  }

  return [
    `【梳理模式 · 第${phase}段「${meta.label}」】硬流程，本轮不要跳过步骤直接给最终结论。`,
    `1. 先读 skill \`${skill}\`（总控规则见 \`sort-out-thoughts\`）。`,
    `2. ${PHASE_ACTION[phase]}`,
    `3. 本段产物齐备后，调 sort_out_thoughts(action=advance) 问一次用户是否换段。`,
    title ? `当前思路：${title}（id: ${current.id}）。` : '',
  ]
    .filter(Boolean)
    .join('\n')
}

const ACTION_LIST = ['save', 'list', 'get', 'advance', 'finish', 'audit', 'debate', 'debate_status']

/**
 * 解析用户自然语言中的换段/定稿意图（纯函数导出，便于单测）。
 * 返回：null（不触发）| 2 | 3（目标段）| 0（定稿归档）。
 */
export function parseAdvanceIntent(text, currentPhase) {
  const raw = typeof text === 'string' ? text.trim() : ''
  if (!raw || raw.length > 80 || raw.includes('\n')) return null
  // 排除否定、犹豫、疑问语境，防止「先别进第二段」「这篇文章怎么定稿」误触
  if (/(不|别|暂不|先不|不要|不用|还没|还未|怎么|如何|要不要|是否|能不能|是不是|[？?])/.test(raw)) {
    return null
  }
  const phase = normalizePhase(currentPhase, 1)
  const sayFinish = /(定稿|归档|就这(样|么)定|收尾定稿)/.test(raw)
  const sayNext = /(进(入|到)?第?\s*(二|三|2|3)\s*段|下一段|下一阶段|推进(到)?第?\s*(二|三|2|3)\s*段|继续(下一段|推进))/.test(raw)
  if (!sayNext && !sayFinish) return null

  if (sayFinish) return phase >= 3 ? 0 : null

  const explicit = raw.match(/第?\s*(二|三|2|3)\s*段/)
  if (explicit) {
    const target = /二|2/.test(explicit[0]) ? 2 : 3
    return target > phase ? target : null
  }
  // 泛指「下一段」：第 3 段不再越界推进到第 4 段
  return phase < 3 ? phase + 1 : null
}

/** 配置 schema 拿不到就退化成无 schema，插件照常用默认值跑。 */
async function loadConfigSchema() {
  try {
    const mod = await import('@deepseek-ai/schemastery')
    const Schema = mod.default || mod
    if (!Schema || typeof Schema.object !== 'function') return undefined
    return Schema.object({
      maxThoughts: Schema.number().default(500).description('思路库条目上限；写满后会优先淘汰最老的已归档非活跃条目。'),
    })
  } catch {
    return undefined
  }
}

export const Config = await loadConfigSchema()

function fallbackUserMessage(text, source) {
  return { role: 'user', content: [{ type: 'text', text }], ...(source ? { source } : {}) }
}
const makeUserMessage = await (async () => {
  try {
    const llm = await import('@deepseek-ai/dsh-llm')
    return llm && typeof llm.createUserMessage === 'function' ? llm.createUserMessage : fallbackUserMessage
  } catch {
    return fallbackUserMessage
  }
})()

/** 解析 SKILL.md 的 frontmatter（零依赖）。 */
function parseSkillFile(text) {
  const normalized = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  const match = /^---[ \t]*\n([\s\S]*?)\n---[ \t]*\n?/.exec(normalized)
  if (!match) return { name: '', description: '', content: normalized }
  let skillName = ''
  let description = ''
  for (const line of match[1].split('\n')) {
    const kv = /^([A-Za-z][A-Za-z0-9_-]*):[ \t]*(.*)$/.exec(line.trim())
    if (!kv) continue
    if (kv[1] === 'name') skillName = kv[2].trim().replace(/^['"]|['"]$/g, '')
    else if (kv[1] === 'description') description = kv[2].trim().replace(/^['"]|['"]$/g, '')
  }
  return { name: skillName, description, content: normalized.slice(match[0].length).trimStart() }
}

/** 随包 skill 目录名：4 个精简 skill（总控 + 三段各一）。 */
export const SKILL_NAMES = [
  'sort-out-thoughts',
  'sot-phase1-expand',
  'sot-phase2-critique',
  'sot-phase3-structure',
]

/** 生成反对者子代理任务 prompt：交由主 agent 用原生 subagent 工具执行。 */
function buildDebatePrompt(thought, critiques) {
  return [
    '你是「梳理模式」的反对者子代理。你的任务不是迎合，而是逐条检验以下批判是否站得住。',
    '',
    '## 被批判的思路',
    `标题：${thought.title || '未命名'}`,
    `主旨：${thought.summary || '（无）'}`,
    '',
    '## 待检验的批判',
    ...critiques.map((c) => `- [${c.id}] ${c.claim}\n  证据：${c.evidence || '（无）'}`),
    '',
    '## 裁决要求',
    '逐条检查：证据是否具体可复核？是否打稻草人？是否把个人取向当硬伤？是否可证伪？是否切题？',
    '每条给出三态之一：confirmed（批判成立、驳不倒）、disputed（双方各有依据、无定论）、refuted（批判被反证或逻辑推翻），并写明具体理由（不许空话）。',
    '',
    '## 写回方式（必须完成）',
    `调用 sort_out_debate 工具写回：{ thoughtId: "${thought.id}", verdicts: [{ critiqueId, status, reason }, ...] }。`,
    '若你的工具列表里没有 sort_out_debate，请在最后一行直接输出上述纯 JSON（不要包裹解释），由主 agent 代为调用 sort_out_debate 写回。',
  ].join('\n')
}

export function apply(ctx, config = {}) {
  const configured = Number(config && config.maxThoughts)
  const store = createStore({ maxThoughts: configured > 0 ? configured : 500 })
  store.hydrateMode().catch(() => {})
  store.hydrateThoughts().catch(() => {})

  // ---- 1. systemPrompt ----
  try {
    ctx.systemPrompt.section({
      name: 'sort-out-the-thoughts:mode',
      order: 60,
      text: (assembly) => {
        try {
          const scope = assembly && assembly.scope
          const sessionId =
            typeof scope === 'string' ? scope : scope && typeof scope.id === 'string' ? scope.id : ''
          if (!sessionId || !store.isActive(sessionId)) return ''
          const current = store.currentThoughtSync(sessionId)
          if (!current) return MODE_PROMPT
          const phase = normalizePhase(current.phase)
          const meta = PHASES.find((item) => item.id === phase) || PHASES[0]
          return MODE_PROMPT + `当前进度：第${phase}段「${meta.label}」，想法《${current.title || '未命名'}》（id: ${current.id}）。`
        } catch {
          return ''
        }
      },
    })
  } catch (error) {
    ctx.logger?.warn?.('sort-out-the-thoughts: 系统提示词注册失败 %s', error && error.message ? error.message : error)
  }

  // ---- 2. agent/pre-step 自适应注入 ----
  const injectedKeys = new Map() // sessionId -> latest userKey
  const injectedFullKeys = new Map() // `${sessionId}:${thoughtId}:${phase}` -> true（上限 500 防泄漏）

  function rememberFullInject(key) {
    if (injectedFullKeys.size >= 500) {
      const oldest = injectedFullKeys.keys().next().value
      if (oldest !== undefined) injectedFullKeys.delete(oldest)
    }
    injectedFullKeys.set(key, true)
  }

  function extractLatestUserMessage(messages) {
    if (!Array.isArray(messages)) return { key: '', text: '' }
    for (let i = messages.length - 1; i >= 0; i--) {
      const msg = messages[i]
      if (!msg || msg.role !== 'user') continue
      const content = msg.content
      let text = ''
      if (typeof content === 'string') text = content
      else if (Array.isArray(content)) {
        text = content
          .filter((part) => part && part.type === 'text' && typeof part.text === 'string')
          .map((part) => part.text)
          .join('\n')
      }
      if (text.includes('【梳理模式 · 第')) continue
      const trimmed = text.trim()
      if (!trimmed) continue
      const id = msg.id || msg.messageId
      return { key: typeof id === 'string' && id ? `id:${id}` : `text:${trimmed.slice(0, 500)}`, text: trimmed }
    }
    return { key: '', text: '' }
  }

  async function detectAdvance(sessionId, text) {
    if (!text) return null
    const current = await store.currentThought(sessionId)
    if (!current) return null
    const phase = normalizePhase(current.phase)
    const target = parseAdvanceIntent(text, phase)
    if (target === null) return null
    // 用户明确说出的短指令允许 force=true 推进
    const result = await store.advancePhase({ sessionId, id: current.id, force: true })
    if (!result.ok) return null
    if (target === 3 && result.phase === 2) {
      const second = await store.advancePhase({ sessionId, id: current.id, force: true })
      return second.ok ? second : result
    }
    return result
  }

  try {
    ctx.effect(
      () =>
        ctx.on('agent/pre-step', async ({ agent, signal }, next) => {
          const decision = await next()
          if (decision.kind === 'reject') return decision
          const sessionId = agent && typeof agent.id === 'string' ? agent.id : ''
          if (!sessionId || !store.isActive(sessionId)) return decision

          const { key: userKey, text: userText } = extractLatestUserMessage(decision.messages)
          if (!userKey || injectedKeys.get(sessionId) === userKey) return decision
          signal && signal.throwIfAborted && signal.throwIfAborted()
          injectedKeys.set(sessionId, userKey)

          let moved = null
          try {
            moved = await detectAdvance(sessionId, userText)
          } catch {
            /* 推进失败照常注入 */
          }

          const current = store.currentThoughtSync(sessionId)
          const phase = current ? normalizePhase(current.phase) : 1
          const fullKey = `${sessionId}:${current ? current.id : 'new'}:${phase}`
          const isFirstInPhase = Boolean(moved) || !injectedFullKeys.has(fullKey)
          if (isFirstInPhase) rememberFullInject(fullKey)

          const directive = buildDirective(current, isFirstInPhase)
          const moveNote = moved
            ? `\n【已按你的指令推进：${moved.archived ? '已定稿归档' : `进入第 ${moved.phase} 段「${PHASES.find((p) => p.id === moved.phase)?.label || ''}」`}。】`
            : ''
          const injected = makeUserMessage(directive + moveNote, { kind: 'sort-out-the-thoughts', phase })
          return { kind: 'enter', messages: [...decision.messages, injected] }
        }),
      'sort-out-the-thoughts: pre-step 自适应段位注入',
    )
  } catch (error) {
    ctx.logger?.warn?.('sort-out-the-thoughts: pre-step 钩子注册失败 %s', error && error.message ? error.message : error)
  }

  // ---- 3. 随包注册 4 个精简 skill ----
  try {
    const skillsDir = fileURLToPath(new URL('./skills/', import.meta.url))
    ctx.effect(() => {
      const disposers = []
      for (const skillName of SKILL_NAMES) {
        try {
          const text = readFileSync(join(skillsDir, skillName, 'SKILL.md'), 'utf8')
          const parsed = parseSkillFile(text)
          if (!parsed.name || !parsed.description) {
            ctx.logger?.warn?.('sort-out-the-thoughts: skill %s 的 frontmatter 不完整，跳过', skillName)
            continue
          }
          disposers.push(
            ctx.skills.register({
              name: parsed.name,
              description: parsed.description,
              content: parsed.content,
              provider: 'dsh-sort-out-the-thoughts',
              source: 'bundled',
              resourceBase: { kind: 'directory', path: join(skillsDir, skillName) },
              invocation: { modelInvocable: true, userInvocable: true },
            }),
          )
        } catch (error) {
          ctx.logger?.warn?.('sort-out-the-thoughts: skill %s 注册失败 %s', skillName, error && error.message ? error.message : error)
        }
      }
      return () => {
        for (const dispose of disposers) {
          try {
            dispose()
          } catch {
            /* ignore */
          }
        }
      }
    }, 'sort-out-the-thoughts: 随包 skill')
  } catch (error) {
    ctx.logger?.warn?.('sort-out-the-thoughts: skill 注册失败 %s', error && error.message ? error.message : error)
  }

  // ---- 4a. sort_out_thoughts 工具 ----
  const toolSpec = {
    name: 'sort_out_thoughts',
    description:
      '保存或读取梳理思路的进展。三段：1扩知识面 2增深度(自审+辩论) 3梳理清晰。action=audit 机检批判，debate 生成反对者子代理任务 prompt，debate_status 查辩论裁决。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: {
          type: 'string',
          enum: ACTION_LIST,
          description: 'save=新建/更新；advance=问一次是否换段；finish=定稿归档；list/get=回看；audit=机检有效批判；debate=生成反对者辩论 prompt；debate_status=查辩论裁决。',
        },
        id: { type: 'string', description: '已有思路 id。save 不传表示新建；get/finish/audit/debate/debate_status 必传。' },
        title: { type: 'string', description: '思路标题，可后改。' },
        genre: { type: 'string', enum: GENRES, description: '体裁：文章 / 演讲稿 / 自媒体文稿 / 其他。' },
        stage: { type: 'string', enum: STAGES, description: '可选状态（默认自动维护；归档请直接用 action=finish）。' },
        phase: { type: 'number', enum: [1, 2, 3], description: '当前第几段：1扩知识面 2增深度 3梳理清晰。' },
        from: { type: 'number', enum: [1, 2, 3], description: '要收尾的那一段，仅 action=advance 使用。' },
        notes: { type: 'string', description: '当前段结论（Markdown），按段分存不覆盖。' },
        summary: { type: 'string', description: '一句话核心主张。' },
        content: { type: 'string', description: '当前成形内容或成稿（Markdown）。' },
        knowledge: {
          type: 'array',
          description: '第 1 段产物：知识增量清单。',
          items: {
            type: 'object',
            properties: {
              point: { type: 'string', description: '新增知识点/角度/反例/参照。' },
              source: { type: 'string', description: '来源或方法。' },
              angle: { type: 'string', description: '所属视角。' },
            },
            required: ['point'],
          },
        },
        critiques: {
          type: 'array',
          description: '第 2 段产物：批判清单。未过五问自审的标 status=self-rejected；已有辩论裁决会被自动保留。',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              claim: { type: 'string', description: '批判主张。' },
              evidence: { type: 'string', description: '具体可复核证据。' },
              severity: { type: 'string', enum: ['fatal', 'major', 'minor'] },
              status: { type: 'string', enum: ['draft', 'self-rejected', 'pending', 'confirmed', 'disputed', 'refuted'] },
              selfAudit: {
                type: 'object',
                description: '自审五问，全正向 boolean。',
                properties: {
                  hasEvidence: { type: 'boolean' },
                  notStrawman: { type: 'boolean' },
                  notPreference: { type: 'boolean' },
                  falsifiable: { type: 'boolean' },
                  onTopic: { type: 'boolean' },
                },
              },
            },
            required: ['id', 'claim'],
          },
        },
        open_questions: { type: 'string', description: '还没想清的问题，一行一条。' },
      },
      required: ['action'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          action: { type: 'string' },
          id: { type: 'string' },
          title: { type: 'string' },
          stage: { type: 'string' },
          phase: { type: 'number' },
          shouldAsk: { type: 'boolean' },
          from: { type: 'number' },
          to: { type: 'number' },
          total: { type: 'number' },
          passed: { type: 'number' },
          selfRejected: { type: 'number' },
          reason: { type: 'string' },
          allPassed: { type: 'boolean' },
          rejected: { type: 'array', items: { type: 'string' } },
          debateId: { type: 'string' },
          hasDebate: { type: 'boolean' },
          debateSkipped: { type: 'string' },
          prompt: { type: 'string' },
          presentable: { type: 'array', items: { type: 'object' } },
          thoughts: { type: 'array', items: { type: 'string' } },
          detail: { type: 'string' },
        },
        required: ['ok', 'action'],
      },
      render: (args, value) => {
        let text
        if (value.action === 'audit') {
          if (!value.ok) {
            text = value.reason === 'all-self-rejected'
              ? `已有 ${value.selfRejected || 0} 条批判全部被标为 self-rejected，暂无有效批判。请补充带具体证据的新批判并 save 后再机检，不要重复调 audit。`
              : '这条思路还没有批判可机检。请先用 action=save 带上 critiques 落盘，再调 audit。'
          } else if (!value.allPassed) {
            text = `${value.detail || ''}。未过项：${(value.rejected || []).join('；')}。请修正或将不成立的条目标为 self-rejected 后 save，再进入 debate，不要重复调 audit。`
          } else {
            text = `${value.detail || '机检全部通过'}（有效批判 ${value.passed} 条${value.selfRejected ? `，已跳过 ${value.selfRejected} 条 self-rejected` : ''}）。可以调 action=debate 获取反对者任务 prompt。`
          }
        } else if (!value.ok) {
          text = value.detail || '操作没有完成。'
        } else if (value.action === 'list') {
          text = `思路库共 ${value.total} 条。\n${(value.thoughts || []).join('\n')}`
        } else if (value.action === 'advance') {
          text = value.shouldAsk
            ? `第 ${value.from} 段可以收尾了。停下来只问用户一次：留在本段继续挖，还是进第 ${value.to} 段？（同一段不再提醒。）`
            : `第 ${value.from} 段的推进提醒已问过，不要再问；用户没表态就留在本段。`
        } else if (value.action === 'get') {
          text = String(value.detail || '')
        } else if (value.action === 'debate') {
          if (value.prompt) {
            text = String(value.detail || '') + '\n\n--- 反对者子代理任务 prompt（原样复制给原生 subagent 工具）---\n' + String(value.prompt)
          } else {
            text = String(value.detail || '辩论状态已更新。')
          }
        } else if (value.action === 'debate_status') {
          if (!value.hasDebate && !value.debateSkipped) {
            text = '辩论裁决尚未回写，请先完成反对者子代理辩论并调用 sort_out_debate。'
          } else if (!value.hasDebate && value.debateSkipped === 'use-agent-subagent') {
            text = '已生成反对者任务 prompt，等待原生 subagent 辩论并调 sort_out_debate 写回裁决。'
          } else {
            const rows = (value.presentable || []).map((c) => `- [${c.status}] ${c.claim}`).join('\n')
            text = `辩论结果：\n${rows || '（无进入呈现的批判）'}\n只把 confirmed / disputed 呈现给用户，refuted 不出现。`
            if (value.debateSkipped) text += `\n注意：辩论已跳过（${value.debateSkipped}），批判未经对手验证。`
          }
        } else {
          text = `已${value.action === 'finish' ? '归档' : '保存'}「${value.title || '未命名'}」（第 ${value.phase || 1} 段，id: ${value.id || '?'}）。后续更新或归档请带回 id。`
        }
        const where = args && args.phase ? ` 当前第 ${args.phase} 段。` : ''
        return [{ type: 'text', text: text + where }]
      },
    },
    async execute(args, exec) {
      const action = ACTION_LIST.includes(args && args.action) ? args.action : 'save'
      const sessionId = exec && exec.agent && typeof exec.agent.id === 'string' ? exec.agent.id : ''

      try {
        if (action === 'list') {
          const rows = await store.list({})
          return { ok: true, action, total: rows.length, thoughts: rows.map((r) => `- ${r.id} [${r.genre}/第${r.phase}段${r.archived ? '/已归档' : ''}] ${r.title}`) }
        }
        if (action === 'get') {
          if (!args.id) return { ok: false, action, detail: '缺少 id' }
          const thought = await store.get(args.id)
          if (!thought) return { ok: false, action, detail: '找不到这条思路' }
          return { ok: true, action, id: thought.id, title: thought.title, stage: thought.stage, detail: await store.markdown(thought.id) }
        }
        if (action === 'advance') {
          if (!args.id) return { ok: false, action, detail: '缺少 id' }
          const gate = await store.markAdvanceAsked(args.id, args.from)
          if (!gate) return { ok: false, action, detail: '找不到这条思路' }
          return { ok: true, action, id: args.id, shouldAsk: gate.shouldAsk, from: gate.from, to: gate.to }
        }
        if (action === 'audit') {
          if (!args.id) return { ok: false, action, detail: '缺少 id' }
          const result = await store.inspectCritiques(args.id)
          if (!result) return { ok: false, action, detail: '找不到这条思路' }
          const rejectedLines = (result.rejected || []).map((r) => `${r.id}: ${(r.problems || []).join('、')}`)
          return {
            ok: result.ok,
            action,
            id: args.id,
            reason: result.reason || '',
            total: result.total || 0,
            passed: result.passed || 0,
            selfRejected: result.selfRejected || 0,
            allPassed: Boolean(result.allPassed),
            rejected: rejectedLines,
            detail: !result.ok
              ? result.reason === 'all-self-rejected'
                ? '批判已全部标为 self-rejected'
                : '这条思路还没有批判可机检'
              : result.allPassed
                ? '机检全部通过'
                : `机检完成：${result.total} 条有效批判里 ${result.passed} 条通过，${rejectedLines.length} 条未过`,
          }
        }
        if (action === 'debate_status') {
          if (!args.id) return { ok: false, action, detail: '缺少 id' }
          const st = await store.debateStatus(args.id)
          if (!st) return { ok: false, action, detail: '找不到这条思路' }
          return { ok: true, action, id: args.id, hasDebate: st.hasDebate, debateSkipped: st.debateSkipped, presentable: st.presentable }
        }
        if (action === 'debate') {
          if (!args.id) return { ok: false, action, detail: '缺少 id' }
          const thought = await store.get(args.id)
          if (!thought) return { ok: false, action, detail: '找不到这条思路' }
          if (thought.debateLogs && thought.debateLogs.length) {
            return { ok: true, action, id: args.id, debateId: 'already', detail: '这条思路已有辩论裁决记录，可用 action=debate_status 查看。' }
          }
          const critiques = Array.isArray(thought.critiques) ? thought.critiques : []
          const passed = critiques.filter((c) => c && c.status !== 'self-rejected' && String(c.evidence || '').trim())
          if (!passed.length) {
            return { ok: true, action, id: args.id, debateSkipped: 'no-valid-critiques', detail: '没有通过自审且带证据的批判可辩。' }
          }
          // 单路径：标记已进入辩论准备态，把标准反对者 prompt 交给主 agent 用原生 subagent 工具执行
          await store.save({ id: args.id, debateStarted: true, debateSkipped: 'use-agent-subagent' })
          const prompt = buildDebatePrompt(thought, passed)
          return {
            ok: true,
            action,
            id: args.id,
            debateSkipped: 'use-agent-subagent',
            prompt,
            detail: '请用原生 subagent 工具启动「反对者」子代理，将下方 prompt 原样作为任务；子代理结束时会调用 sort_out_debate 写回裁决（若无该工具则会输出 JSON，由你代为调用 sort_out_debate 落盘）。不要重复调用 action=debate。',
          }
        }

        // save / finish
        const patch = {
          id: args.id || undefined,
          title: args.title,
          genre: args.genre,
          stage: action === 'finish' ? 'archived' : args.stage,
          phase: args.phase,
          notes: args.notes,
          summary: args.summary,
          content: args.content,
          openQuestions: args.open_questions,
          knowledge: args.knowledge,
          critiques: args.critiques,
          sessionId,
        }
        if (action === 'finish' && !patch.id) return { ok: false, action, detail: '归档需要传 id' }
        const saved = await store.save(patch)
        return { ok: true, action, id: saved.id, title: saved.title, stage: saved.stage, phase: saved.phase }
      } catch (error) {
        return { ok: false, action, detail: error && error.message ? error.message : 'unknown' }
      }
    },
  }

  try {
    ctx.tools.register(toolSpec)
  } catch (error) {
    ctx.logger?.warn?.('sort-out-the-thoughts: 工具注册失败 %s', error && error.message ? error.message : error)
  }

  // ---- 4b. sort_out_debate 工具（辩论裁决写回） ----
  const debateTool = {
    name: 'sort_out_debate',
    description:
      '把反对者辩论后的逐条三态裁决写回思路库。参数 thoughtId 与 verdicts（每项含 critiqueId / status / reason，status 为 confirmed/disputed/refuted 之一）。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        thoughtId: { type: 'string', description: '被辩论的思路 id。' },
        verdicts: {
          type: 'array',
          description: '逐条裁决。',
          items: {
            type: 'object',
            properties: {
              critiqueId: { type: 'string' },
              status: { type: 'string', enum: VERDICT_STATUS },
              reason: { type: 'string' },
            },
            required: ['critiqueId', 'status'],
          },
        },
      },
      required: ['thoughtId', 'verdicts'],
    },
    output: {
      schema: {
        type: 'object',
        properties: { ok: { type: 'boolean' }, applied: { type: 'number' }, detail: { type: 'string' } },
        required: ['ok'],
      },
      render: (_args, value) => [
        { type: 'text', text: value.ok ? `辩论裁决已写回，共 ${value.applied || 0} 条。` : '写回失败。' },
      ],
    },
    async execute(args) {
      try {
        const result = await store.recordDebate({
          thoughtId: args.thoughtId,
          verdicts: args.verdicts,
          provider: 'debate-subagent',
        })
        return { ok: Boolean(result.ok), applied: result.applied || 0, detail: result.reason || '' }
      } catch (error) {
        return { ok: false, detail: error && error.message ? error.message : 'unknown' }
      }
    },
  }
  try {
    ctx.tools.register(debateTool)
  } catch (error) {
    ctx.logger?.warn?.('sort-out-the-thoughts: 辩论工具注册失败 %s', error && error.message ? error.message : error)
  }

  // ---- 5. 本机 HTTP 路由 ----
  try {
    ctx.effect(() => registerRoutes(ctx.webServer, store), 'sort-out-the-thoughts: 本机路由')
  } catch (error) {
    ctx.logger?.warn?.('sort-out-the-thoughts: 路由注册失败 %s', error && error.message ? error.message : error)
  }

  ctx.logger?.info?.('sort-out-the-thoughts v0.5 已就绪：思路库在 %s', store.dir)
}
