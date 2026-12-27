/**
 * dsh-sort-out-the-thoughts — 浏览器半边。
 *
 * 只挂两个位置：
 *   conversation.input.left  输入框左边的「梳理」开关（session 作用域，宿主给 sessionId）
 *   settings.section         设置里的 Thoughts Center 页
 *   shell.overlay            随想悬浮球 + 草稿本挂件（整框之上，不会被会话内容压住）
 *
 * 不 import 宿主包，只用注入的 react，所以换宿主版本时炸的机会最小。
 */
window.__ModuleLoader__.load({
  id: 'dsh-sort-out-the-thoughts',
  factory(require, module, exports) {
    const out = exports || (module && module.exports) || {}
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useMemo, useCallback, useRef, useSyncExternalStore } = React

    const API = '/plugins/dsh-sort-out-the-thoughts'
    const GENRES = ['文章', '演讲稿', '自媒体文稿', '其他']
    const PHASE_LABELS = { 1: '扩知识面', 2: '增深度', 3: '梳理清晰' }
    const PHASE_SHORT = { 1: '扩面', 2: '深挖', 3: '梳理' }
    const STAGE_LABELS = {
      raw: '刚起念',
      probing: '追问中',
      shaped: '有骨架',
      outlined: '大纲定型',
      drafted: '成稿',
      archived: '已归档',
    }

    // 主题色一律走宿主变量，取不到就退到一套能看的中性色。
    const C = {
      text: 'var(--dsw-alias-label-primary, currentColor)',
      muted: 'var(--dsw-alias-label-secondary, rgba(128,128,128,0.9))',
      faint: 'var(--dsw-alias-label-tertiary, rgba(128,128,128,0.62))',
      border: 'var(--dsw-alias-border-l2, rgba(128,128,128,0.22))',
      borderSoft: 'var(--dsw-alias-border-l1, rgba(128,128,128,0.14))',
      surface: 'var(--dsw-alias-bg-elevated, rgba(128,128,128,0.06))',
      accent: 'var(--dsw-alias-brand-primary, #4D6BFE)',
    }

    async function apiGet(path) {
      const res = await fetch(API + path, { headers: { accept: 'application/json' } })
      if (!res.ok) throw new Error('HTTP ' + res.status)
      return await res.json()
    }

    async function apiPost(path, body) {
      const res = await fetch(API + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body || {}),
      })
      if (!res.ok) throw new Error('HTTP ' + res.status)
      return await res.json()
    }

    function formatTime(iso) {
      if (!iso) return ''
      const date = new Date(iso)
      if (Number.isNaN(date.getTime())) return ''
      const pad = (n) => String(n).padStart(2, '0')
      return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
    }

    // ============================================================
    // 全局偏好：现在只有「悬浮挂件显示 / 隐藏」。
    // 设置页和挂件是两处独立的挂载点，用一个模块级缓存 + 订阅让它们同步。
    // ============================================================

    const PREF_DEFAULTS = { dockHidden: false }
    const prefListeners = new Set()
    let prefCache = null

    function readPrefs() {
      return prefCache || PREF_DEFAULTS
    }

    function publishPrefs(next) {
      prefCache = next
      for (const listener of prefListeners) {
        try {
          listener(next)
        } catch {
          /* 某个监听者炸了不该连累其他人 */
        }
      }
    }

    function usePrefs() {
      const [prefs, setPrefs] = useState(readPrefs)

      useEffect(() => {
        if (!prefCache) {
          let alive = true
          apiGet('/prefs')
            .then((data) => {
              if (alive) publishPrefs({ ...PREF_DEFAULTS, ...(data || {}) })
            })
            .catch(() => {
              /* 服务没起来就先用默认值，挂件照常显示 */
            })
        }
        const listener = (next) => setPrefs(next)
        prefListeners.add(listener)
        return () => {
          prefListeners.delete(listener)
        }
      }, [])

      const update = useCallback((patch) => {
        const next = { ...readPrefs(), ...patch }
        publishPrefs(next)
        apiPost('/prefs', patch).catch(() => {})
      }, [])

      return [prefs, update]
    }

    // ============================================================
    // 随想记录本：碎想法先丢进来。做成一颗悬浮球，点开是一本带横线的草稿本。
    // ============================================================

    const DOCK_STORAGE_KEY = 'dsh-sort-out-the-thoughts:dock:v5'
    const DOCK_WIDTH = 372
    const BALL_SIZE = 58
    const NOTE_LINE = 28
    const PANEL_SHORT = 332
    const PANEL_TALL = 592
    const HAND_FONT = '"Kaiti SC","STKaiti","KaiTi","Songti SC","STSong",serif'

    const LINES_RULE =
      'repeating-linear-gradient(to bottom, transparent 0 ' + (NOTE_LINE - 1) + 'px, var(--st-line) ' +
      (NOTE_LINE - 1) + 'px ' + NOTE_LINE + 'px)'
    const MARGIN_RULE = {
      position: 'absolute',
      left: 34,
      top: 0,
      bottom: 0,
      width: 1,
      background: 'var(--st-margin)',
      pointerEvents: 'none',
    }

    // 四种纸色。球和本子共用一套，换色是换整本。
    const THEMES = [
      {
        id: 'paper',
        name: '纸米黄',
        swatch: '#F0E4C4',
        base: '#FBF6E4',
        sheet: '#F1E9D1',
        line: 'rgba(128, 96, 56, 0.22)',
        margin: 'rgba(196, 86, 74, 0.42)',
        ink: '#453C30',
        faint: '#8D7F64',
        cover: '#EADCB8',
        coverEdge: '#D6C49B',
        ring: '#B3A181',
        accent: '#B4553C',
      },
      {
        id: 'green',
        name: '护眼绿',
        swatch: '#CFE3C6',
        base: '#E9F2E1',
        sheet: '#DDEBD2',
        line: 'rgba(74, 108, 66, 0.20)',
        margin: 'rgba(180, 92, 74, 0.36)',
        ink: '#2F3A2C',
        faint: '#75866F',
        cover: '#D3E4C8',
        coverEdge: '#BFD3B2',
        ring: '#93A98A',
        accent: '#A7573F',
      },
      {
        id: 'white',
        name: '白纸',
        swatch: '#FFFFFF',
        base: '#FFFFFF',
        sheet: '#F2F4F7',
        line: 'rgba(88, 104, 128, 0.20)',
        margin: 'rgba(96, 132, 190, 0.34)',
        ink: '#2A3038',
        faint: '#8B939E',
        cover: '#F4F6F9',
        coverEdge: '#DCE1E8',
        ring: '#B7C0CB',
        accent: '#3B6FD4',
      },
      {
        id: 'dark',
        name: '黑（深灰）',
        swatch: '#3A3F46',
        base: '#2E3238',
        sheet: '#33383F',
        line: 'rgba(255, 255, 255, 0.11)',
        margin: 'rgba(255, 128, 112, 0.40)',
        ink: '#E7E9EC',
        faint: '#9BA2AB',
        cover: '#3B4047',
        coverEdge: '#4C525A',
        ring: '#7B838D',
        accent: '#E8937C',
      },
    ]

    const THEME_BY_ID = {}
    THEMES.forEach((theme) => {
      THEME_BY_ID[theme.id] = theme
    })

    function readDockState() {
      const fallback = { x: null, y: null, px: null, py: null, open: false, theme: 'paper', expanded: false }
      try {
          let raw = window.localStorage.getItem(DOCK_STORAGE_KEY)
        if (!raw) raw = window.localStorage.getItem('dsh-sort-out-the-thoughts:dock:v4')
        if (!raw) return fallback
        const parsed = JSON.parse(raw)
        if (!parsed || typeof parsed !== 'object') return fallback
        const num = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null)
        return {
          x: num(parsed.x),
          y: num(parsed.y),
          px: num(parsed.px),
          py: num(parsed.py),
          open: parsed.open === true,
          theme: typeof parsed.theme === 'string' && THEME_BY_ID[parsed.theme] ? parsed.theme : 'paper',
          expanded: parsed.expanded === true,
        }
      } catch (error) {
        return fallback
      }
    }

    function writeDockState(state) {
      try {
        window.localStorage.setItem(DOCK_STORAGE_KEY, JSON.stringify(state))
      } catch (error) {
        /* 存不上不影响用 */
      }
    }

    function viewportSize() {
      return {
        w: typeof window === 'undefined' ? 1440 : window.innerWidth,
        h: typeof window === 'undefined' ? 900 : window.innerHeight,
      }
    }

    const VIEW_MARGIN = 12

    function clampToViewport(x, y, width, height) {
      const view = viewportSize()
      return {
        x: Math.min(Math.max(VIEW_MARGIN, x), Math.max(VIEW_MARGIN, view.w - width - VIEW_MARGIN)),
        y: Math.min(Math.max(VIEW_MARGIN, y), Math.max(VIEW_MARGIN, view.h - height - VIEW_MARGIN)),
      }
    }

    // 根作用域的组件拿不到会话 id，改从客户端 uiSession 绑定里读当前会话。
    function useCurrentSession(binding) {
      const subscribe = useCallback(
        (listener) => (binding && typeof binding.subscribe === 'function' ? binding.subscribe(listener) : () => {}),
        [binding],
      )
      const getSnapshot = useCallback(() => {
        if (!binding || typeof binding.getSnapshot !== 'function') return ''
        const value = binding.getSnapshot()
        const key = value && typeof value === 'object' ? value.key : undefined
        return typeof key === 'string' ? key : ''
      }, [binding])
      return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
    }

    // ============================================================
    // 「去研究」：新开一条会话，把随想直接写进那条会话的输入框
    // ============================================================
    // 客户端服务只有在 apply(ctx) 里拿得到，而组件是纯函数，所以留一个模块级引用，
    // 点到按钮的那一刻再去取服务，不把服务对象一路当 props 传下去。
    let runtimeCtx = null

    function sleep(ms) {
      return new Promise((resolve) => setTimeout(resolve, ms))
    }

    function sessionCatalog(ctx) {
      try {
        const list = ctx && ctx.sessions && ctx.sessions.list
        const snap = list && typeof list.getSnapshot === 'function' ? list.getSnapshot() : null
        return snap && snap.byId && typeof snap.byId === 'object' ? snap.byId : {}
      } catch (error) {
        return {}
      }
    }

    // 主区当前显示哪条会话：catalog 的行上带 retainedBy.mainView 计数。
    function mainViewSessionId(byId) {
      for (const row of Object.values(byId || {})) {
        if (row && typeof row.id === 'string' && ((row.retainedBy && row.retainedBy.mainView) || 0) > 0) return row.id
      }
      return ''
    }

    // 固定开场：兜底用。默认仍是一句，保持"点下去就能开、不用先懂概念"。
    const RESEARCH_OPENING = '先把这条想法梳理清楚：它到底在说什么，哪里还含糊，下一步该往哪儿想。'

    // 按随想的样子挑一个更贴的开场角度。纯前端、看几个词就够，不调模型。
    // 用户可以在弹出的输入框里改，所以这里只给一个合理的起点，不追求准。
    function suggestOpening(spark) {
      const t = String((spark && spark.text) || '')
      if (/[？?]$/.test(t.trim())) return '先把这个问题问准：它到底在问什么，能不能拆成更好回答的小问题。'
      if (/\d|多少|几|%|率|数据|统计/.test(t)) return '先把这个数字或事实核准：它从哪来、口径是什么，再想它能支撑什么判断。'
      if (/为什么|为啥|原因|因为/.test(t)) return '先追问原因链：表层原因下面还有没有更根本的一层，用 5 Why 往下走。'
      if (/怎么|如何|方法|步骤|做一期|选题/.test(t)) return '先把它变成一个能动手的方案：第一步做什么、要什么条件、怎么算做成。'
      if (/该不该|要不要|是否|值不值/.test(t)) return '先把这个取舍讲清：两边各是什么、代价分别是什么、你更看重哪个。'
      return RESEARCH_OPENING
    }

    function researchDraft(spark, opening) {
      const body = String((spark && spark.text) || '').trim()
      const lead = opening && String(opening).trim() ? String(opening).trim() : RESEARCH_OPENING
      if (!body) return lead
      return body + '\n\n' + lead
    }

    // 开关状态变了（比如刚点过「去研究」），让所有还挂着的开关都去对一次账。
    function announceModeChanged() {
      try {
        window.dispatchEvent(new CustomEvent('dsh-sort-out-the-thoughts:mode'))
      } catch (error) {
        /* 老浏览器没有 CustomEvent 就靠轮询兜 */
      }
    }

    // startSession 是官方的“新会话”，可以顺带把初始内容（prompt）写进草稿；
    // 但它不返回 id，只能盯着会话清单里新冒出来的那一条。
    async function waitForNewSession(ctx, before) {
      for (let i = 0; i < 10; i += 1) {
        const byId = sessionCatalog(ctx)
        const fresh = Object.keys(byId).filter((id) => !before.has(id))
        if (fresh.length > 0) {
          const shown = mainViewSessionId(byId)
          return fresh.includes(shown) ? shown : fresh[fresh.length - 1]
        }
        await sleep(60)
      }
      return ''
    }

    function composerOf(ctx, sessionId) {
      const conversation = ctx && typeof ctx.get === 'function' ? ctx.get('conversation') : undefined
      const input = conversation && conversation.input
      if (!input || typeof input.for !== 'function') return null
      const scope = ctx.sessions && typeof ctx.sessions.scope === 'function' ? ctx.sessions.scope(sessionId) : undefined
      if (scope === undefined || scope === null) return null
      try {
        return input.for(scope)
      } catch (error) {
        return null
      }
    }

    function draftOf(ctx, sessionId) {
      const composer = composerOf(ctx, sessionId)
      if (!composer || !composer.state || typeof composer.state.getSnapshot !== 'function') return null
      try {
        const snapshot = composer.state.getSnapshot()
        return snapshot && typeof snapshot.draft === 'string' ? snapshot.draft : null
      } catch (error) {
        return null
      }
    }

    // 官方通道偶尔还没把字落进 composer。只补一次，不在这儿死等：
    // 草稿本身不是关键，真丢了用户也能从本子里复制，宁可快一点。
    async function ensureDraft(ctx, sessionId, text) {
      if (draftOf(ctx, sessionId) === text) return ''
      const composer = composerOf(ctx, sessionId)
      if (composer && typeof composer.setDraft === 'function') {
        try {
          composer.setDraft(text)
        } catch (error) {
          /* 落不下去就交给用户手填 */
        }
      }
      await sleep(60)
      return draftOf(ctx, sessionId) === text ? '' : '输入框没能自动填上，本子里那句话可以直接复制'
    }

    // 公共辅助：在当前工作区开一条新会话并写入草稿，返回 { ok, ctx, uiWorkspace, sessionId, reason }。
    async function createSessionWithDraft(text) {
      const ctx = runtimeCtx
      if (!ctx || typeof ctx.get !== 'function') return { ok: false, reason: '插件还没挂好' }

      const uiWorkspace = ctx.get('uiWorkspace')
      if (!uiWorkspace || typeof uiWorkspace.startSession !== 'function') {
        return { ok: false, reason: '这个版本不支持新建会话' }
      }
      if (!ctx.sessions || typeof ctx.sessions.scope !== 'function') {
        return { ok: false, reason: '会话服务没就绪，再点一次' }
      }

      const registry = ctx.get('workspaces')
      const before = new Set(Object.keys(sessionCatalog(ctx)))
      const here = mainViewSessionId(sessionCatalog(ctx))

      let workspaceId = ''
      try {
        const snap = registry && registry.list ? registry.list.getSnapshot() : null
        const items = snap && Array.isArray(snap.items) ? snap.items : []
        const owner = items.find((item) => Array.isArray(item.sessionIds) && item.sessionIds.includes(here))
        const target = owner || items[0]
        if (target) workspaceId = target.workspaceId || target.id || ''
      } catch (error) {
        workspaceId = ''
      }
      if (!workspaceId) return { ok: false, reason: '先打开一个工作区' }

      try {
        uiWorkspace.startSession(workspaceId, { prompt: text, clearPreviousDraft: true, whenDraftExists: 'replace' })
      } catch (error) {
        /* 降级到下面的兜底 */
      }

      let sessionId = await waitForNewSession(ctx, before)
      if (!sessionId) sessionId = mainViewSessionId(sessionCatalog(ctx)) || here
      if (!sessionId && typeof uiWorkspace.connectWorkspace === 'function') {
        try {
          const value = await uiWorkspace.connectWorkspace(workspaceId)
          if (typeof value === 'string') sessionId = value
        } catch (error) {
          sessionId = ''
        }
      }
      if (!sessionId) return { ok: false, reason: '新会话没建成，再点一次' }
      return { ok: true, ctx, uiWorkspace, sessionId }
    }

    // 返回 { ok, sessionId, reason }；reason 只在要提示用户时给。
    async function openResearchSession(spark, opening) {
      const text = researchDraft(spark, opening)
      const created = await createSessionWithDraft(text)
      if (!created.ok) return created
      const { ctx, uiWorkspace, sessionId } = created

      let started = null
      try {
        started = await apiPost('/spark/start', { id: spark.id, sessionId, opening })
      } catch (error) {
        started = null
      }
      if (!started || !started.ok || started.active !== true) {
        try { await apiPost('/toggle', { sessionId, on: true }) } catch (inner) { /* 用户可自己点 */ }
      }

      try {
        if (typeof uiWorkspace.openSession === 'function') uiWorkspace.openSession(sessionId)
      } catch (error) {
        /* 已经在新会话里就算了 */
      }
      announceModeChanged()

      const problem = await ensureDraft(ctx, sessionId, text)
      return { ok: true, sessionId, reason: problem }
    }

    // 从已有思路打开新会话继续梳理。
    async function openContinueThoughtSession(thought) {
      const phase = Number(thought.phase) || 1
      const phaseName = PHASE_LABELS[phase] || `第${phase}段`
      const lines = [
        `请继续梳理我之前的思路「${thought.title || '未命名想法'}」（id: ${thought.id}），当前在第 ${phase} 段「${phaseName}」。`,
      ]
      if (thought.summary) lines.push(`主旨：${thought.summary}`)
      lines.push('请先读取这条思路的现有内容，帮我接着往下推进。')
      const text = lines.join('\n')

      const created = await createSessionWithDraft(text)
      if (!created.ok) return created
      const { ctx, uiWorkspace, sessionId } = created

      let bound = null
      try {
        bound = await apiPost('/thought/continue', { id: thought.id, sessionId })
      } catch (error) {
        bound = null
      }
      if (!bound || !bound.ok || bound.active !== true) {
        try { await apiPost('/toggle', { sessionId, on: true }) } catch (inner) { /* 用户可自己点 */ }
      }

      try {
        if (typeof uiWorkspace.openSession === 'function') uiWorkspace.openSession(sessionId)
      } catch (error) {
        /* 已经在新会话里就算了 */
      }
      announceModeChanged()

      const problem = await ensureDraft(ctx, sessionId, text)
      return { ok: true, sessionId, reason: problem }
    }

    // 随想的读写与状态，挂件页和整页共用一套。
    function useSparkBook() {
      const [text, setText] = useState('')
      const [items, setItems] = useState([])
      const [groups, setGroups] = useState([])
      const [busy, setBusy] = useState('')
      const [flash, setFlash] = useState('')
      const [loaded, setLoaded] = useState(false)
      const [query, setQuery] = useState('')
      const [starredOnly, setStarredOnly] = useState(false)
      const [group, setGroup] = useState('')
      const [total, setTotal] = useState(0)
      const [starred, setStarred] = useState(0)

      // 过滤一律走服务端：/sparks 支持 q / starred / group，前端只管传参和显示。
      const load = useCallback(
        () => {
          const params = []
          if (query.trim()) params.push('q=' + encodeURIComponent(query.trim()))
          if (starredOnly) params.push('starred=1')
          if (group) params.push('group=' + encodeURIComponent(group))
          const url = '/sparks' + (params.length ? '?' + params.join('&') : '')
          return apiGet(url)
            .then((data) => {
              setItems(data && Array.isArray(data.sparks) ? data.sparks : [])
              setGroups(data && Array.isArray(data.groups) ? data.groups : [])
              if (data && typeof data.total === 'number') setTotal(data.total)
              if (data && typeof data.starred === 'number') setStarred(data.starred)
            })
            .catch(() => {})
            .then(() => setLoaded(true))
        },
        [query, starredOnly, group],
      )

      useEffect(() => {
        load()
      }, [load])

      useEffect(() => {
        if (!flash) return undefined
        const timer = setTimeout(() => setFlash(''), 2800)
        return () => clearTimeout(timer)
      }, [flash])

      const add = useCallback(() => {
        const value = text.trim()
        if (!value || busy) return
        setBusy('add')
        apiPost('/spark/add', { text: value })
          .then(() => {
            setText('')
            return load().then(() => setFlash('记下了'))
          })
          .catch(() => setFlash('没记上，再试一次'))
          .then(() => setBusy(''))
      }, [text, busy, load])

      const remove = useCallback(
        (id) => {
          if (busy) return
          setBusy(id)
          apiPost('/spark/delete', { id })
            .then(() => load())
            .catch(() => setFlash('没删掉'))
            .then(() => setBusy(''))
        },
        [busy, load],
      )

      const toggleStar = useCallback(
        (id) => {
          if (busy) return
          apiPost('/spark/star', { id })
            .then(() => load())
            .catch(() => setFlash('星标没存上'))
        },
        [busy, load],
      )

      // 编辑：以后端为准，改完重新拉一次。
      const edit = useCallback(
        (id, value) => {
          if (busy || !String(value || '').trim()) return
          setBusy(id)
          apiPost('/spark/update', { id, text: value })
            .then(() => load().then(() => setFlash('改好了')))
            .catch(() => setFlash('没改成'))
            .then(() => setBusy(''))
        },
        [busy, load],
      )

      // 把勾选的随想合成一条思路。
      const merge = useCallback(
        (ids, sessionId, onDone) => {
          if (busy || !ids.length) return
          setBusy('merge')
          apiPost('/spark/merge', { ids, sessionId })
            .then((data) => {
              if (data && data.ok) {
                setFlash(`合成 ${data.merged} 条随想`)
                load()
                if (onDone) onDone()
              } else setFlash('没合成，再试一次')
            })
            .catch(() => setFlash('没合成，再试一次'))
            .then(() => setBusy(''))
        },
        [busy, load],
      )

      // 从一条随想开新会话；opening 是可改的开场角度，不传就按内容猜一个。
      const start = useCallback(
        (id, opening) => {
          if (busy) return
          const spark = (items || []).find((item) => item.id === id)
          if (!spark) return
          setBusy(id)
          openResearchSession(spark, opening)
            .then((result) => {
              if (result && result.ok) {
                setFlash(result.reason || '新会话开好了，输入框里已经写好')
                load()
              } else {
                setFlash((result && result.reason) || '没开成，再试一次')
              }
            })
            .catch(() => setFlash('没开成，再试一次'))
            .then(() => setBusy(''))
        },
        [busy, items, load],
      )

      return {
        text, setText, items, groups, busy, flash, loaded, query, setQuery, starredOnly, setStarredOnly,
        group, setGroup, total, starred, add, remove, toggleStar, edit, merge, start,
      }
    }

    function SparkComposer(props) {
      const { text, setText, add, busy, flash } = props
      const ready = Boolean(text.trim()) && !busy
      return h(
        'div',
        {
          style: {
            position: 'relative',
            display: 'flex',
            flexDirection: 'column',
            flex: '1 1 auto',
            minHeight: 0,
            padding: '2px 14px 6px 44px',
            backgroundImage: LINES_RULE,
            backgroundAttachment: 'local',
          },
        },
        h('div', { 'aria-hidden': 'true', style: MARGIN_RULE }),
        h('textarea', {
          value: text,
          rows: props.rows || 3,
          placeholder: '想到什么就写下来，一句话也行',
          onChange: (event) => setText(event.target.value),
          onKeyDown: (event) => {
            if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
              event.preventDefault()
              add()
            }
          },
          style: {
            width: '100%',
            boxSizing: 'border-box',
            resize: 'none',
            border: 'none',
            outline: 'none',
            background: 'transparent',
            color: 'var(--st-ink)',
            fontFamily: HAND_FONT,
            fontSize: 14,
            lineHeight: NOTE_LINE + 'px',
            padding: 0,
            flex: '1 1 auto',
            minHeight: 56,
          },
        }),
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: 8, paddingBottom: 4 } },
          h(
            'button',
            {
              type: 'button',
              onClick: add,
              disabled: !ready,
              style: {
                padding: '0 10px',
                borderRadius: 3,
                fontFamily: HAND_FONT,
                fontSize: 12.5,
                lineHeight: '20px',
                cursor: ready ? 'pointer' : 'default',
                border: '1px solid var(--st-edge)',
                background: 'var(--st-cover)',
                color: 'var(--st-ink)',
                opacity: ready ? 1 : 0.5,
              },
            },
            busy === 'add' ? '记着呢' : '记下',
          ),
          flash ? h('span', { style: { fontFamily: HAND_FONT, fontSize: 11.5, color: 'var(--st-faint)' } }, flash) : null,
        ),
      )
    }

    function SparkRow(props) {
      const { spark, busy, sessionId, onStart, onRemove, onStar, onEdit, selected, onSelect, selectable } = props
      const [editing, setEditing] = useState(false)
      const [draft, setDraft] = useState(spark.text)
      const [openingOpen, setOpeningOpen] = useState(false)
      const [openingDraft, setOpeningDraft] = useState('')

      useEffect(() => {
        if (!editing) setDraft(spark.text)
      }, [spark.text, editing])

      const beginEdit = () => {
        setDraft(spark.text)
        setEditing(true)
      }
      const save = () => {
        const value = draft.trim()
        if (value && value !== spark.text) onEdit(spark.id, value)
        setEditing(false)
      }
      const openResearchPrompt = () => {
        if (openingOpen) {
          setOpeningOpen(false)
          return
        }
        setOpeningDraft(suggestOpening(spark))
        setOpeningOpen(true)
      }
      const submitResearch = () => {
        setOpeningOpen(false)
        onStart(spark.id, openingDraft)
      }

      const tinyBtn = { padding: 0, border: 'none', background: 'transparent', fontFamily: HAND_FONT, lineHeight: '20px', cursor: 'pointer' }
      return h(
        'div',
        { key: spark.id, style: { paddingTop: 4, borderTop: '1px dashed var(--st-line)' } },
        h(
          'div',
          { style: { display: 'flex', alignItems: 'flex-start', gap: 6 } },
          selectable
            ? h('input', { type: 'checkbox', checked: Boolean(selected), onChange: () => onSelect(spark.id), style: { marginTop: 4, accentColor: 'var(--st-accent)' } })
            : null,
          h(
            'button',
            {
              type: 'button',
              onClick: () => onStar(spark.id),
              disabled: Boolean(busy),
              title: spark.starred ? '取消星标' : '标星标（会排到最前）',
              style: { ...tinyBtn, fontSize: 14, color: spark.starred ? 'var(--st-accent)' : 'var(--st-faint)' },
            },
            spark.starred ? '★' : '☆',
          ),
          h(
            'div',
            {
              onDoubleClick: beginEdit,
              title: '双击改字',
              style: {
                flex: '1 1 auto', fontFamily: HAND_FONT, fontSize: 14, lineHeight: NOTE_LINE + 'px',
                color: 'var(--st-ink)', whiteSpace: 'pre-wrap', wordBreak: 'break-word',
              },
            },
            editing
              ? h('input', {
                  autoFocus: true, value: draft,
                  onChange: (e) => setDraft(e.target.value),
                  onBlur: save,
                  onKeyDown: (e) => { if (e.key === 'Enter' && !(e.nativeEvent && e.nativeEvent.isComposing)) { e.preventDefault(); save() } if (e.key === 'Escape') setEditing(false) },
                  style: { width: '100%', boxSizing: 'border-box', fontFamily: HAND_FONT, fontSize: 14, border: 'none', borderBottom: '1px solid var(--st-accent)', outline: 'none', background: 'transparent', color: 'var(--st-ink)' },
                })
              : spark.text,
          ),
        ),
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: 8, paddingBottom: 4, paddingLeft: selectable ? 26 : 20 } },
          h('button', {
            type: 'button', onClick: openResearchPrompt, disabled: Boolean(busy),
            title: '新开一条会话，把这条随想写进输入框，并打开梳理模式',
            style: { ...tinyBtn, fontSize: 12.5, color: 'var(--st-accent)', textDecoration: 'underline', textDecorationStyle: 'dotted' },
          }, spark.thoughtId ? '再研究一次 →' : '去研究 →'),
          h('button', {
            type: 'button', onClick: beginEdit, disabled: Boolean(busy),
            style: { ...tinyBtn, fontSize: 11, color: 'var(--st-faint)' },
          }, '改字'),
          h('button', {
            type: 'button', onClick: () => onRemove(spark.id), disabled: Boolean(busy),
            title: '删掉这条随想',
            style: { ...tinyBtn, fontSize: 11, color: 'var(--st-faint)' },
          }, '撕掉'),
          Array.isArray(spark.tags) && spark.tags.length
            ? h('span', { style: { fontSize: 10, color: 'var(--st-faint)' } }, spark.tags.map((t) => '#' + t).join(' '))
            : null,
          sessionId ? null : h('span', { style: { fontSize: 10, color: 'var(--st-faint)' } }, '（先开个对话）'),
          h('span', { style: { marginLeft: 'auto', fontFamily: HAND_FONT, fontSize: 10.5, color: 'var(--st-faint)' } }, formatTime(spark.createdAt)),
        ),
        openingOpen
          ? h(
              'div',
              { style: { display: 'flex', alignItems: 'center', gap: 6, padding: '2px 0 6px ' + (selectable ? 26 : 20) + 'px' } },
              h('input', {
                type: 'text',
                autoFocus: true,
                value: openingDraft,
                onChange: (e) => setOpeningDraft(e.target.value),
                placeholder: '开场角度（可留空，回车开梳）',
                onKeyDown: (e) => {
                  if (e.key === 'Enter' && !(e.nativeEvent && e.nativeEvent.isComposing)) {
                    e.preventDefault()
                    submitResearch()
                  } else if (e.key === 'Escape') {
                    setOpeningOpen(false)
                  }
                },
                style: {
                  flex: '1 1 auto',
                  minWidth: 0,
                  boxSizing: 'border-box',
                  padding: '2px 6px',
                  border: '1px solid var(--st-accent)',
                  borderRadius: 4,
                  background: 'var(--st-sheet)',
                  color: 'var(--st-ink)',
                  fontFamily: HAND_FONT,
                  fontSize: 12,
                  outline: 'none',
                },
              }),
              h('button', {
                type: 'button',
                onClick: submitResearch,
                disabled: Boolean(busy),
                style: {
                  padding: '2px 7px',
                  border: '1px solid var(--st-accent)',
                  borderRadius: 4,
                  background: 'var(--st-accent)',
                  color: '#FFF8EC',
                  fontFamily: HAND_FONT,
                  fontSize: 11.5,
                  cursor: 'pointer',
                },
              }, '开梳'),
              h('button', {
                type: 'button',
                onClick: () => setOpeningOpen(false),
                style: { ...tinyBtn, fontSize: 11, color: 'var(--st-faint)' },
              }, '取消'),
            )
          : null,
      )
    }

    function SparkRows(props) {
      const { items, groups, busy, sessionId, loaded, onStart, onRemove, onStar, onEdit, selected, onSelect, selectable } = props
      if (!items.length) {
        return h(
          'div',
          { style: { fontFamily: HAND_FONT, fontSize: 13, lineHeight: NOTE_LINE + 'px', color: 'var(--st-faint)', paddingTop: 4 } },
          loaded ? '这里没有随想。想想是不是筛选条件太窄了。' : '翻页中…',
        )
      }
      const renderRow = (spark) =>
        h(SparkRow, {
          key: spark.id,
          spark, busy, sessionId, onStart, onRemove, onStar, onEdit,
          selected: selected && selected.has(spark.id), onSelect, selectable,
        })
      if (Array.isArray(groups) && groups.length > 0) {
        return h(
          'div',
          { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
          groups.map((g) =>
            h(
              'div',
              { key: g.key },
              h(
                'div',
                { style: { fontFamily: HAND_FONT, fontSize: 11, fontWeight: 700, color: 'var(--st-faint)', padding: '6px 0 2px', letterSpacing: '0.04em' } },
                g.label,
              ),
              ...(Array.isArray(g.items) ? g.items.map(renderRow) : []),
            ),
          ),
        )
      }
      return h('div', { style: { display: 'flex', flexDirection: 'column' } }, items.map(renderRow))
    }

    // 悬浮挂件：同一颗东西两种形态。球 ↔ 本子，位置共享，收起来就变回球。
    function SparkDock(props) {
      const sessionId = useCurrentSession(props.currentSession)
      const book = useSparkBook()
      const [prefs, updatePrefs] = usePrefs()
      const [state, setState] = useState(readDockState)
      const [drag, setDrag] = useState(null)
      const [selected, setSelected] = useState(() => new Set())
      const [mergeMode, setMergeMode] = useState(false)
      const [hideToast, setHideToast] = useState(false)
      const [ballMenu, setBallMenu] = useState(null)
      const gesture = useRef(null)
      const shown = useRef({ x: 0, y: 0 })
      const panelDragged = useRef(false)
      const hideToastTimer = useRef(null)

      const clearHideToast = useCallback(() => {
        if (hideToastTimer.current) {
          clearTimeout(hideToastTimer.current)
          hideToastTimer.current = null
        }
        setHideToast(false)
      }, [])

      const hideDock = useCallback(() => {
        setBallMenu(null)
        setState((prev) => ({ ...prev, open: false }))
        updatePrefs({ dockHidden: true })
        if (hideToastTimer.current) clearTimeout(hideToastTimer.current)
        setHideToast(true)
        hideToastTimer.current = setTimeout(() => {
          hideToastTimer.current = null
          setHideToast(false)
        }, 4000)
      }, [updatePrefs])

      const undoHide = useCallback(() => {
        clearHideToast()
        updatePrefs({ dockHidden: false })
      }, [clearHideToast, updatePrefs])

      useEffect(() => () => {
        if (hideToastTimer.current) clearTimeout(hideToastTimer.current)
      }, [])

      useEffect(() => {
        if (!ballMenu) return undefined
        const close = () => setBallMenu(null)
        const onKey = (e) => { if (e.key === 'Escape') setBallMenu(null) }
        window.addEventListener('pointerdown', close)
        window.addEventListener('keydown', onKey)
        return () => {
          window.removeEventListener('pointerdown', close)
          window.removeEventListener('keydown', onKey)
        }
      }, [ballMenu])

      const toggleSelect = (id) => {
        setSelected((prev) => {
          const next = new Set(prev)
          if (next.has(id)) next.delete(id)
          else next.add(id)
          return next
        })
      }
      const doMerge = () => {
        book.merge([...selected], sessionId, () => { setSelected(new Set()); setMergeMode(false) })
      }

      const theme = THEME_BY_ID[state.theme] || THEMES[0]
      const panelHeight = state.expanded ? PANEL_TALL : PANEL_SHORT

      // 球和本子各记各的位置：收起时球回到它自己原来待的地方，不会跟着本子的左上角跑。
      const fallbackAt = { x: viewportSize().w - BALL_SIZE - 26, y: viewportSize().h - BALL_SIZE - 96 }
      const ballAt = clampToViewport(
        state.x === null ? fallbackAt.x : state.x,
        state.y === null ? fallbackAt.y : state.y,
        BALL_SIZE,
        BALL_SIZE,
      )
      const panelAt = clampToViewport(
        state.px === null ? ballAt.x : state.px,
        state.py === null ? ballAt.y : state.py,
        DOCK_WIDTH,
        panelHeight,
      )
      shown.current = state.open ? { x: panelAt.x, y: panelAt.y } : { x: ballAt.x, y: ballAt.y }

      useEffect(() => {
        writeDockState(state)
      }, [state])

      useEffect(() => {
        if (!drag) return undefined
        const move = (event) => {
          const dx = event.clientX - drag.atX
          const dy = event.clientY - drag.atY
          const size = drag.kind === 'ball' ? BALL_SIZE : panelHeight
          const width = drag.kind === 'ball' ? BALL_SIZE : DOCK_WIDTH
          const next = clampToViewport(drag.fromX + dx, drag.fromY + dy, width, size)
          if (drag.kind === 'panel') panelDragged.current = true
          setState((prev) =>
            drag.kind === 'ball' ? { ...prev, x: next.x, y: next.y } : { ...prev, px: next.x, py: next.y },
          )
        }
        const up = () => {
          const moved = gesture.current ? gesture.current.moved : 99
          gesture.current = null
          setDrag(null)
          if (drag.kind === 'ball' && moved < 6) {
            // 球当场摊开成本子：原地长，长不下就往左/往上借空间，仍然贴着球原来的位置。
            const from = shown.current
            const view = viewportSize()
            const fitsRight = from.x + DOCK_WIDTH <= view.w - VIEW_MARGIN
            const fitsDown = from.y + panelHeight <= view.h - VIEW_MARGIN
            const anchorX = fitsRight ? from.x : from.x + BALL_SIZE - DOCK_WIDTH
            const anchorY = fitsDown ? from.y : from.y + BALL_SIZE - panelHeight
            const next = clampToViewport(anchorX, anchorY, DOCK_WIDTH, panelHeight)
            panelDragged.current = false
            setState((prev) => ({ ...prev, open: true, px: next.x, py: next.y }))
          }
        }
        window.addEventListener('pointermove', move)
        window.addEventListener('pointerup', up)
        window.addEventListener('pointercancel', up)
        return () => {
          window.removeEventListener('pointermove', move)
          window.removeEventListener('pointerup', up)
          window.removeEventListener('pointercancel', up)
        }
      }, [drag, panelHeight])

      const startDrag = (kind, event) => {
        if (event.button !== 0) return
        if (event.target && event.target.closest && event.target.closest('[data-no-drag]')) return
        setBallMenu(null)
        gesture.current = { moved: 0 }
        setDrag({ kind, atX: event.clientX, atY: event.clientY, fromX: shown.current.x, fromY: shown.current.y })
        event.preventDefault()
      }

      const track = () => {
        if (gesture.current) gesture.current.moved += 1
      }

      const vars = {
        '--st-base': theme.base,
        '--st-sheet': theme.sheet,
        '--st-line': theme.line,
        '--st-margin': theme.margin,
        '--st-ink': theme.ink,
        '--st-faint': theme.faint,
        '--st-cover': theme.cover,
        '--st-edge': theme.coverEdge,
        '--st-ring': theme.ring,
        '--st-accent': theme.accent,
      }

      // 隐藏后若还在 4 秒撤销期内，仅显示右下角撤销条，不渲染球和面板。
      if (prefs.dockHidden && !hideToast) return null
      if (prefs.dockHidden) {
        return h(
          'div',
          {
            role: 'status',
            style: {
              position: 'fixed',
              right: 20,
              bottom: 20,
              zIndex: 960,
              display: 'flex',
              alignItems: 'center',
              gap: 10,
              padding: '8px 12px',
              borderRadius: 10,
              border: '1px solid ' + theme.coverEdge,
              background: theme.base,
              color: theme.ink,
              boxShadow: '0 8px 22px rgba(40,32,20,0.22)',
              fontSize: 12,
              lineHeight: 1.4,
            },
          },
          h('span', null, '悬浮球已隐藏，可在 设置 → Thoughts Center 重新显示'),
          h(
            'button',
            {
              type: 'button',
              onClick: undoHide,
              style: {
                padding: '2px 8px',
                borderRadius: 6,
                border: '1px solid ' + theme.accent,
                background: theme.accent,
                color: '#FFF8EC',
                fontSize: 11.5,
                fontWeight: 600,
                cursor: 'pointer',
              },
            },
            '撤销',
          ),
        )
      }

      if (!state.open) {
        return h(
          React.Fragment,
          null,
          h(
            'div',
            {
              onPointerDown: (event) => startDrag('ball', event),
              onPointerMove: track,
              onContextMenu: (event) => {
                event.preventDefault()
                const view = viewportSize()
                setBallMenu({
                  x: Math.max(8, Math.min(event.clientX, view.w - 136)),
                  y: Math.max(8, Math.min(event.clientY, view.h - 46)),
                })
              },
              title: '随想记录本：点击展开，拖动换位，右键可隐藏',
              role: 'button',
              'aria-label': '打开随想记录本',
              'aria-expanded': 'false',
              style: {
                ...vars,
                position: 'fixed',
                left: ballAt.x,
                top: ballAt.y,
                width: BALL_SIZE,
                height: BALL_SIZE,
                borderRadius: '50%',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                background: 'radial-gradient(circle at 32% 26%, color-mix(in srgb, ' + theme.base + ' 92%, white) 0%, ' + theme.base + ' 46%, ' + theme.coverEdge + ' 100%)',
                border: '1px solid ' + theme.coverEdge,
                boxShadow: '0 10px 24px rgba(40,32,20,0.26), inset 0 1px 0 rgba(255,255,255,0.7)',
                cursor: drag ? 'grabbing' : 'grab',
                zIndex: 950,
                touchAction: 'none',
                userSelect: 'none',
              },
            },
            h('span', { 'aria-hidden': 'true', style: { fontSize: 26, lineHeight: 1 } }, '📒'),
            book.total
              ? h(
                  'span',
                  {
                    style: {
                      position: 'absolute',
                      top: -2,
                      right: -2,
                      minWidth: 18,
                      height: 18,
                      padding: '0 4px',
                      borderRadius: 9,
                      background: theme.accent,
                      color: '#FFF8EC',
                      fontSize: 10,
                      lineHeight: '18px',
                      textAlign: 'center',
                      fontWeight: 600,
                    },
                  },
                  String(book.total),
                )
              : null,
          ),
          ballMenu
            ? h(
                'div',
                {
                  role: 'menu',
                  onPointerDown: (e) => e.stopPropagation(),
                  style: {
                    position: 'fixed',
                    left: ballMenu.x,
                    top: ballMenu.y,
                    zIndex: 965,
                    minWidth: 120,
                    padding: 4,
                    borderRadius: 8,
                    border: '1px solid ' + theme.coverEdge,
                    background: theme.base,
                    boxShadow: '0 8px 20px rgba(40,32,20,0.24)',
                  },
                },
                h(
                  'button',
                  {
                    type: 'button',
                    role: 'menuitem',
                    onClick: hideDock,
                    style: {
                      display: 'block',
                      width: '100%',
                      padding: '5px 10px',
                      border: 'none',
                      borderRadius: 5,
                      background: 'transparent',
                      color: theme.ink,
                      fontSize: 12,
                      textAlign: 'left',
                      cursor: 'pointer',
                    },
                  },
                  '隐藏悬浮球',
                ),
              )
            : null,
        )
      }

      const rings = h(
        'div',
        {
          'aria-hidden': 'true',
          onPointerDown: (event) => startDrag('panel', event),
          onPointerMove: track,
          title: '按住这里拖本子',
          style: {
            cursor: drag ? 'grabbing' : 'grab',
            touchAction: 'none',
            display: 'flex',
            justifyContent: 'space-evenly',
            alignItems: 'center',
            height: 16,
            padding: '0 14px',
            background: 'linear-gradient(' + theme.cover + ', ' + theme.coverEdge + ')',
            borderBottom: '1px solid ' + theme.line,
          },
        },
        [0, 1, 2, 3, 4, 5, 6, 7].map((index) =>
          h('span', {
            key: index,
            style: {
              width: 11,
              height: 11,
              borderRadius: '50%',
              border: '2px solid ' + theme.ring,
              background: 'linear-gradient(160deg, ' + theme.base + ', ' + theme.sheet + ')',
              boxShadow: 'inset 0 1px 2px rgba(0,0,0,0.18)',
            },
          }),
        ),
      )

      const swatches = THEMES.map((candidate) =>
        h(
          'button',
          {
            key: candidate.id,
            type: 'button',
            'data-no-drag': 'true',
            onClick: () => setState((prev) => ({ ...prev, theme: candidate.id })),
            title: candidate.name,
            'aria-label': '纸色：' + candidate.name,
            'aria-pressed': candidate.id === theme.id ? 'true' : 'false',
            style: {
              width: 15,
              height: 15,
              padding: 0,
              borderRadius: '50%',
              cursor: 'pointer',
              background: candidate.swatch,
              border: candidate.id === theme.id ? '2px solid ' + theme.accent : '1px solid ' + theme.coverEdge,
              boxShadow: candidate.id === theme.id ? '0 0 0 2px color-mix(in srgb, ' + theme.accent + ' 22%, transparent)' : 'none',
            },
          },
        ),
      )

      const head = h(
        'div',
        {
          onPointerDown: (event) => startDrag('panel', event),
          onPointerMove: track,
          style: {
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            padding: '8px 12px 6px 16px',
            cursor: drag ? 'grabbing' : 'grab',
            userSelect: 'none',
            touchAction: 'none',
          },
        },
        h('span', { style: { fontFamily: HAND_FONT, fontSize: 15.5, fontWeight: 700, letterSpacing: '0.04em', color: theme.ink } }, '随想记录本'),
        h('div', { 'data-no-drag': 'true', style: { display: 'flex', alignItems: 'center', gap: 5, marginLeft: 'auto' } }, swatches),
        h(
          'button',
          {
            type: 'button',
            'data-no-drag': 'true',
            onClick: hideDock,
            title: '隐藏悬浮球（可在 设置 → Thoughts Center 重新显示）',
            style: {
              height: 22,
              padding: '0 6px',
              marginLeft: 4,
              border: '1px solid ' + theme.coverEdge,
              borderRadius: 11,
              background: 'transparent',
              color: theme.faint,
              fontSize: 11,
              lineHeight: '20px',
              cursor: 'pointer',
            },
          },
          '隐藏',
        ),
        h(
          'button',
          {
            type: 'button',
            'data-no-drag': 'true',
            onClick: () => {
              const at = shown.current
              if (!panelDragged.current) {
                // 没动过本子：球原地回来，位置一点不变。
                setState((prev) => ({ ...prev, open: false }))
                return
              }
              // 本子被拖走过：球跟到本子的右下角，别让它在老地方凭空冒出来。
              const back = clampToViewport(
                at.x + DOCK_WIDTH - BALL_SIZE,
                at.y + panelHeight - BALL_SIZE,
                BALL_SIZE,
                BALL_SIZE,
              )
              panelDragged.current = false
              setState((prev) => ({ ...prev, open: false, x: back.x, y: back.y }))
            },
            title: '收起（变回球）',
            style: {
              width: 22,
              height: 22,
              marginLeft: 4,
              border: '1px solid ' + theme.coverEdge,
              borderRadius: 11,
              background: 'transparent',
              color: theme.faint,
              fontSize: 13,
              lineHeight: 1,
              cursor: 'pointer',
            },
          },
          '×',
        ),
      )

      const toggleRow = h(
        'button',
        {
          type: 'button',
          'data-no-drag': 'true',
          onClick: () => setState((prev) => ({ ...prev, expanded: !prev.expanded })),
          style: {
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            width: '100%',
            padding: '2px 14px 8px 44px',
            border: 'none',
            background: 'transparent',
            color: theme.faint,
            fontFamily: HAND_FONT,
            fontSize: 12,
            lineHeight: '22px',
            cursor: 'pointer',
            textAlign: 'left',
          },
        },
        h('span', { 'aria-hidden': 'true', style: { fontSize: 10 } }, state.expanded ? '▾' : '▸'),
        '随想记录',
        h('span', { style: { color: theme.ink } }, String(book.items.length)),
        h('span', null, '条'),
        h('span', { style: { marginLeft: 'auto', fontSize: 11 } }, state.expanded ? '收起' : '展开'),
      )

      return h(
        'div',
        {
          style: {
            ...vars,
            position: 'fixed',
            left: panelAt.x,
            top: panelAt.y,
            width: DOCK_WIDTH,
            maxWidth: 'calc(100vw - 16px)',
            height: panelHeight,
            maxHeight: 'calc(100vh - 16px)',
            display: 'flex',
            flexDirection: 'column',
            borderRadius: 6,
            background: theme.base,
            border: '1px solid ' + theme.coverEdge,
            boxShadow:
              '0 2px 0 ' + theme.sheet + ', 0 3px 0 ' + theme.base + ', 0 4px 0 ' + theme.sheet +
              ', 0 20px 44px rgba(30,24,14,0.34)',
            overflow: 'hidden',
            color: theme.ink,
            font: 'inherit',
            zIndex: 951,
          },
        },
        rings,
        head,
        h(SparkComposer, { text: book.text, setText: book.setText, add: book.add, busy: book.busy, flash: book.flash }),
        toggleRow,
        state.expanded
          ? h(
              'div',
              {
                'data-no-drag': 'true',
                style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6, padding: '0 14px 6px 44px' },
              },
              h('input', {
                type: 'search', value: book.query,
                onChange: (e) => book.setQuery(e.target.value),
                placeholder: '搜随想 / #标签',
                title: '输入就筛选，正文和 #标签都能搜',
                style: { flex: '1 1 120px', minWidth: 90, boxSizing: 'border-box', padding: '3px 8px', border: '1px solid var(--st-line)', borderRadius: 4, background: 'var(--st-sheet)', color: 'var(--st-ink)', fontFamily: HAND_FONT, fontSize: 12, outline: 'none' },
              }),
              h('button', {
                type: 'button', onClick: () => book.setStarredOnly(!book.starredOnly),
                title: '只看星标随想',
                style: { padding: '3px 7px', border: '1px solid var(--st-line)', borderRadius: 4, background: book.starredOnly ? 'var(--st-cover)' : 'transparent', color: book.starredOnly ? 'var(--st-accent)' : 'var(--st-faint)', fontFamily: HAND_FONT, fontSize: 12, cursor: 'pointer' },
              }, '★ ' + book.starred),
              h('button', {
                type: 'button', onClick: () => book.setGroup(book.group === 'day' ? '' : 'day'),
                title: '按日期分组',
                style: { padding: '3px 7px', border: '1px solid var(--st-line)', borderRadius: 4, background: book.group === 'day' ? 'var(--st-cover)' : 'transparent', color: 'var(--st-faint)', fontFamily: HAND_FONT, fontSize: 12, cursor: 'pointer' },
              }, '按天'),
              h('button', {
                type: 'button', onClick: () => { setMergeMode(!mergeMode); setSelected(new Set()) },
                title: '勾选多条随想，合成一条思路',
                style: { padding: '3px 7px', border: '1px solid var(--st-line)', borderRadius: 4, background: mergeMode ? 'var(--st-cover)' : 'transparent', color: 'var(--st-faint)', fontFamily: HAND_FONT, fontSize: 12, cursor: 'pointer' },
              }, mergeMode ? '取消' : '合并'),
              mergeMode && selected.size
                ? h('button', {
                    type: 'button', onClick: doMerge, disabled: Boolean(book.busy),
                    title: '把勾选的随想合成一条思路',
                    style: { padding: '3px 8px', border: '1px solid var(--st-accent)', borderRadius: 4, background: 'var(--st-accent)', color: 'var(--st-base)', fontFamily: HAND_FONT, fontSize: 12, cursor: 'pointer' },
                  }, `合成 ${selected.size} 条`)
                : null,
            )
          : null,
        state.expanded
          ? h(
              'div',
              {
                style: {
                  position: 'relative',
                  flex: 1,
                  minHeight: 0,
                  overflow: 'auto',
                  padding: '0 14px 12px 44px',
                  backgroundImage: LINES_RULE,
                  backgroundAttachment: 'local',
                },
              },
              h('div', { 'aria-hidden': 'true', style: MARGIN_RULE }),
              h(SparkRows, {
                items: book.items,
                groups: book.groups,
                busy: book.busy,
                loaded: book.loaded,
                sessionId,
                onStart: (id, opening) => book.start(id, opening),
                onRemove: book.remove,
                onStar: book.toggleStar,
                onEdit: book.edit,
                selectable: mergeMode,
                selected,
                onSelect: toggleSelect,
              }),
            )
          : null,
      )
    }

    // ============================================================
    // 输入框左边的开关
    // ============================================================

    function ThoughtsToggle(props) {
      const sessionId = typeof props.sessionId === 'string' ? props.sessionId : ''
      const [on, setOn] = useState(false)
      const [busy, setBusy] = useState(false)
      const [ready, setReady] = useState(false)
      const [current, setCurrent] = useState(null)
      const [pending, setPending] = useState(null)
      const [flash, setFlash] = useState('')

      // 段位有两个来源：用户点按钮改一次，AI 自己调工具又改一次。
      // 所以本地不自己算段位，一律以 /state 为准，跟宿主对不上就重新拉。
      const applyState = useCallback((data) => {
        setOn(data && data.active === true)
        setCurrent(data && data.current ? data.current : null)
        setReady(true)
      }, [])

      const refresh = useCallback(() => {
        if (!sessionId) return Promise.resolve()
        return apiGet('/state?sessionId=' + encodeURIComponent(sessionId))
          .then(applyState)
          .catch(() => {})
      }, [sessionId, applyState])

      useEffect(() => {
        if (!sessionId) return undefined
        let dead = false
        apiGet('/state?sessionId=' + encodeURIComponent(sessionId))
          .then((data) => {
            if (!dead) applyState(data)
          })
          .catch(() => {
            if (!dead) setReady(true)
          })
        return () => {
          dead = true
        }
      }, [sessionId, applyState])

      // 仅在梳理模式开启时轮询对账；关闭时停掉定时器，靠 focus 与 mode 事件即时同步。
      useEffect(() => {
        if (!sessionId || !ready) return undefined
        let timer = null
        if (on) {
          const tick = () => {
            if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
            refresh()
          }
          timer = setInterval(tick, 2500)
        }
        const onFocus = () => refresh()
        const onMode = () => refresh()
        window.addEventListener('focus', onFocus)
        window.addEventListener('dsh-sort-out-the-thoughts:mode', onMode)
        return () => {
          if (timer) clearInterval(timer)
          window.removeEventListener('focus', onFocus)
          window.removeEventListener('dsh-sort-out-the-thoughts:mode', onMode)
        }
      }, [sessionId, on, ready, refresh])

      useEffect(() => {
        if (!flash) return undefined
        const timer = setTimeout(() => setFlash(''), 2600)
        return () => clearTimeout(timer)
      }, [flash])

      const toggle = useCallback(() => {
        if (!sessionId || busy) return
        const next = !on
        setOn(next)
        if (!next) {
          setPending(null)
          setCurrent(null)
        }
        setBusy(true)
        apiPost('/toggle', { sessionId, on: next })
          .then((data) => setOn(data && data.active === true))
          .catch(() => setOn(!next))
          .then(() => setBusy(false))
          .then(() => refresh())
      }, [sessionId, on, busy, refresh])

      // 用户自己判断「这一段够了」，点一下就换段，不用等 AI 来问。
      // 第一次点先过机检；缺东西就把缺的摆出来，再点一次仍然可以硬推。
      const advance = useCallback(() => {
        if (!sessionId || busy) return
        const force = Boolean(pending)
        setBusy(true)
        fetch(API + '/advance', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId, force }),
        })
          .then((res) =>
            res
              .json()
              .then((data) => ({ data }))
              .catch(() => ({ data: {} })),
          )
          .then(({ data }) => {
            if (data && data.ok) {
              setPending(null)
              setFlash(data.archived ? '已归档' : '进第 ' + (Number(data.phase) || 1) + ' 段')
              refresh()
            } else if (data && data.reason === 'gate') {
              setPending(data.gate || { items: [] })
              setFlash('')
              refresh()
            } else if (data && data.reason === 'no-thought') {
              setFlash('先聊几句，让 AI 存一次')
            } else if (data && data.reason === 'archived') {
              setFlash('这条已经归档了')
            } else {
              setFlash('没成功，再试一次')
            }
          })
          .catch(() => setFlash('没成功，再试一次'))
          .then(() => setBusy(false))
      }, [sessionId, busy, pending, refresh])

      // 拿不到 sessionId 就不显示：宁缺勿错，别把开关的状态写到别的会话上。
      if (!sessionId) return null

      const phase = current ? Number(current.phase) || 1 : 0
      const missing = pending && Array.isArray(pending.items) ? pending.items.filter((item) => !item.ok) : []
      const debate = current && current.debate ? current.debate : null
      const advanceTitle = !current
        ? '先跟 AI 聊两句，让它把这一段记一次；存过之后这里就能推进了。'
        : pending
          ? '这一段还缺：' + missing.map((item) => item.label).join('；') + '。再点一次就不管这些直接推进。'
          : phase >= 3
            ? '三段的活都干完了：点一下把这条想法定稿归档，之后可以在 设置 → Thoughts Center 回看。'
            : `你觉得第${phase}段「${PHASE_LABELS[phase] || ''}」聊够了就点这里，不用等 AI 来问。` +
              (phase === 2 && debate
                ? debate.hasDebate
                  ? ` 辩论已完成：${debate.presentable ? debate.presentable.length : 0} 条批判进入结果。`
                  : debate.debateStarted || debate.debateSkipped === 'use-agent-subagent'
                    ? ' 辩论进行中，等裁决回写。'
                    : debate.debateSkipped
                      ? ` 辩论未进行（${debate.debateSkipped}），批判未经对手验证。`
                      : ' 尚未发起辩论。'
                : '')

      const noRecord = !current
      // 段位、推进、开关全塞进同一个按钮：主体点开关，右边内嵌一小块点推进。
      // 这样插件只占一个按键，不再"开/段位/推进"三块并排。
      const mainTitle = on
        ? `梳理中 · 第${phase || 1}段「${PHASE_LABELS[phase || 1] || ''}」。点主体关掉；点右边的「${phase >= 3 ? '归档' : '推进'}」进下一段。也可以直接在输入框说"进第二段"。${flash || ''}`
        : '开启梳理：把模糊想法聊成成稿。开启后这里会显示当前第几段。'

      // 推进区（按钮内部的一小块，点击不触发开关）
      const advanceZone = on
        ? h(
            'span',
            {
              key: 'adv',
              role: 'button',
              title: advanceTitle,
              onClick: (event) => {
                if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
                if (!noRecord && !busy) advance()
              },
              style: {
                display: 'inline-flex',
                alignItems: 'center',
                gap: 2,
                padding: '2px 6px',
                marginLeft: 4,
                borderRadius: 9,
                borderLeft: '1px solid ' + (pending ? '#d9534f' : C.border),
                color: pending ? '#d9534f' : C.accent,
                fontSize: 10.5,
                fontWeight: 700,
                cursor: noRecord ? 'default' : busy ? 'progress' : 'pointer',
                opacity: noRecord ? 0.55 : 1,
              },
            },
            phase >= 3 ? '归档' : `→${phase ? phase + 1 : 2}`,
          )
        : null

      return h(
        'button',
        {
          key: 'toggle',
          type: 'button',
          onClick: toggle,
          disabled: busy || !ready,
          title: mainTitle,
          'aria-pressed' : on ? 'true' : 'false',
          style: {
            display: 'inline-flex',
            alignItems: 'center',
            gap: 5,
            height: 26,
            padding: '0 8px',
            borderRadius: 13,
            cursor: busy ? 'progress' : 'pointer',
            fontSize: 11,
            fontWeight: 600,
            lineHeight: 1,
            whiteSpace: 'nowrap',
            border: '1px solid ' + (on ? C.accent : C.border),
            background: on ? 'color-mix(in srgb, ' + C.accent + ' 16%, transparent)' : 'transparent',
            color: on ? C.accent : C.muted,
            transition: 'background 120ms ease, color 120ms ease, border-color 120ms ease',
            opacity: ready ? 1 : 0.6,
          },
        },
        h('span', { 'aria-hidden': 'true', style: { fontSize: 12 } }, '💭'),
        on
          ? h('span', null, phase ? `${phase}·${PHASE_SHORT[phase] || ''}` : '梳理·开')
          : h('span', null, '梳理'),
        advanceZone,
      )
    }

    // ============================================================
    // 设置里的 Thoughts Center
    // ============================================================

    function Chip(props) {
      const active = props.active === true
      return h(
        'button',
        {
          type: 'button',
          onClick: props.onClick,
          style: {
            padding: '3px 10px',
            borderRadius: 999,
            fontSize: 11,
            lineHeight: 1.6,
            cursor: 'pointer',
            border: '1px solid ' + (active ? C.accent : C.border),
            background: active ? 'color-mix(in srgb, ' + C.accent + ' 14%, transparent)' : 'transparent',
            color: active ? C.accent : C.muted,
            fontWeight: active ? 600 : 400,
          },
        },
        props.label,
      )
    }

    function ThoughtCard(props) {
      const row = props.row
      const [confirming, setConfirming] = useState(false)
      const [busy, setBusy] = useState(false)

      // 点一次只是问一句，再点一下才真删——列表里直接删，不用点进详情。
      useEffect(() => {
        if (!confirming) return undefined
        const timer = setTimeout(() => setConfirming(false), 6000)
        return () => clearTimeout(timer)
      }, [confirming])

      const remove = () => {
        if (busy) return
        setBusy(true)
        apiPost('/delete', { id: row.id })
          .then(() => {
            setConfirming(false)
            setBusy(false)
            if (props.onDeleted) props.onDeleted()
          })
          .catch(() => {
            setBusy(false)
            setConfirming(false)
          })
      }

      return h(
        'div',
        {
          role: 'button',
          tabIndex: 0,
          onClick: () => props.onOpen(row.id),
          onKeyDown: (event) => {
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault()
              props.onOpen(row.id)
            }
          },
          style: {
            display: 'block',
            width: '100%',
            textAlign: 'left',
            padding: '10px 12px',
            borderRadius: 10,
            border: '1px solid ' + C.borderSoft,
            background: C.surface,
            color: C.text,
            cursor: 'pointer',
            font: 'inherit',
          },
        },
        h(
          'div',
          { style: { display: 'flex', alignItems: 'baseline', gap: 8, marginBottom: 4 } },
          h('span', { style: { fontSize: 13, fontWeight: 600, flex: '1 1 auto', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, row.title || '未命名想法'),
          h(
            'span',
            {
              style: {
                flex: 'none',
                fontSize: 10,
                padding: '1px 6px',
                borderRadius: 999,
                border: '1px solid ' + C.borderSoft,
                color: row.archived ? C.faint : C.accent,
              },
            },
            (STAGE_LABELS[row.stage] || row.stage) + ' · ' + (PHASE_LABELS[row.phase] || '第1段'),
          ),
        ),
        row.summary
          ? h(
              'div',
              {
                style: {
                  fontSize: 12,
                  color: C.muted,
                  lineHeight: 1.55,
                  display: '-webkit-box',
                  WebkitLineClamp: 2,
                  WebkitBoxOrient: 'vertical',
                  overflow: 'hidden',
                },
              },
              row.summary,
            )
          : null,
        h(
          'div',
          { style: { marginTop: 6, fontSize: 10, color: C.faint, display: 'flex', alignItems: 'center', gap: 10 } },
          h('span', null, formatTime(row.updatedAt)),
          row.openQuestions ? h('span', null, `${row.openQuestions} 个待解问题`) : null,
          h(
            'span',
            {
              style: { marginLeft: 'auto', display: 'inline-flex', alignItems: 'center', gap: 8 },
              onClick: (event) => event.stopPropagation(),
            },
            confirming
              ? [
                  h(
                    'button',
                    {
                      key: 'yes',
                      type: 'button',
                      disabled: busy,
                      onClick: remove,
                      style: {
                        padding: 0,
                        border: 'none',
                        background: 'transparent',
                        color: '#d9534f',
                        fontSize: 10,
                        fontWeight: 600,
                        cursor: busy ? 'default' : 'pointer',
                      },
                    },
                    busy ? '删着…' : '确认删掉',
                  ),
                  h(
                    'button',
                    {
                      key: 'no',
                      type: 'button',
                      onClick: () => setConfirming(false),
                      style: {
                        padding: 0,
                        border: 'none',
                        background: 'transparent',
                        color: C.faint,
                        fontSize: 10,
                        cursor: 'pointer',
                      },
                    },
                    '算了',
                  ),
                ]
              : h(
                  'button',
                  {
                    type: 'button',
                    onClick: () => setConfirming(true),
                    title: '从思路库里删掉这条',
                    style: {
                      padding: 0,
                      border: 'none',
                      background: 'transparent',
                      color: C.faint,
                      fontSize: 10,
                      cursor: 'pointer',
                    },
                  },
                  '删掉',
                ),
          ),
        ),
      )
    }

    function ThoughtDetail(props) {
      const [thought, setThought] = useState(null)
      const [gate, setGate] = useState(null)
      const [failed, setFailed] = useState(false)
      const [continuing, setContinuing] = useState(false)
      const [skipBusy, setSkipBusy] = useState(false)
      const [notice, setNotice] = useState('')

      const reload = useCallback(() => {
        return apiGet('/thought?id=' + encodeURIComponent(props.id))
          .then((data) => {
            setThought(data && data.thought ? data.thought : null)
            setGate(data && data.gate ? data.gate : null)
          })
      }, [props.id])

      useEffect(() => {
        let dead = false
        apiGet('/thought?id=' + encodeURIComponent(props.id))
          .then((data) => {
            if (!dead) {
              setThought(data && data.thought ? data.thought : null)
              setGate(data && data.gate ? data.gate : null)
            }
          })
          .catch(() => {
            if (!dead) setFailed(true)
          })
        return () => {
          dead = true
        }
      }, [props.id])

      const continueInChat = useCallback(() => {
        if (!thought || continuing) return
        setContinuing(true)
        setNotice('')
        openContinueThoughtSession(thought)
          .then((res) => {
            if (res && res.ok) setNotice(res.reason || '已在新会话打开，输入框已填好')
            else setNotice((res && res.reason) || '没能打开会话，再试一次')
          })
          .catch(() => setNotice('没能打开会话，再试一次'))
          .then(() => setContinuing(false))
      }, [thought, continuing])

      const skipDebate = useCallback(() => {
        if (!thought || skipBusy) return
        setSkipBusy(true)
        apiPost('/debate/skip', { id: thought.id, reason: 'user' })
          .then(() => reload())
          .catch(() => setNotice('标记跳过失败，再试一次'))
          .then(() => setSkipBusy(false))
      }, [thought, skipBusy, reload])

      const remove = useCallback(() => {
        if (!thought) return
        const sure = typeof window !== 'undefined' && typeof window.confirm === 'function'
          ? window.confirm(`删除「${thought.title}」？删了就找不回来了。`)
          : true
        if (!sure) return
        apiPost('/delete', { id: thought.id })
          .then(() => props.onDeleted(thought.id))
          .catch(() => setFailed(true))
      }, [thought, props.onDeleted])

      const sectionStyle = { marginTop: 16 }
      const h3Style = { fontSize: 11, fontWeight: 600, color: C.faint, margin: '0 0 6px', letterSpacing: '0.04em' }

      if (failed) {
        return h('div', { style: { fontSize: 12, color: C.muted } }, '这条想法读不出来，可能已经被删了。')
      }
      if (!thought) {
        return h('div', { style: { fontSize: 12, color: C.faint } }, '读取中…')
      }

      const revisions = Array.isArray(thought.revisions) ? thought.revisions.slice(-12) : []

      return h(
        'div',
        null,
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', gap: 10, marginBottom: 10 } },
          h('button', {
            type: 'button',
            onClick: props.onBack,
            style: {
              padding: '3px 10px',
              borderRadius: 8,
              border: '1px solid ' + C.border,
              background: 'transparent',
              color: C.muted,
              cursor: 'pointer',
              fontSize: 11,
            },
          }, '← 全部'),
          h('span', { style: { fontSize: 10, color: C.faint } }, `${thought.genre} · ${STAGE_LABELS[thought.stage] || thought.stage} · ${PHASE_LABELS[thought.phase] || '梳理'} · ${formatTime(thought.updatedAt)}`),
          h('span', { style: { flex: '1 1 auto' } }),
          h('button', {
            type: 'button',
            onClick: continueInChat,
            disabled: continuing,
            title: '新开对话并绑定这条思路，继续往下梳理',
            style: {
              padding: '3px 10px',
              borderRadius: 8,
              border: '1px solid ' + C.accent,
              background: 'color-mix(in srgb, ' + C.accent + ' 14%, transparent)',
              color: C.accent,
              cursor: continuing ? 'progress' : 'pointer',
              fontSize: 11,
              fontWeight: 600,
            },
          }, continuing ? '打开中…' : '继续梳理 →'),
          h('a', {
            href: API + '/export?id=' + encodeURIComponent(thought.id),
            download: `thought-${thought.id}.md`,
            style: { fontSize: 11, color: C.accent, textDecoration: 'none' },
          }, '导出 .md'),
          h('button', {
            type: 'button',
            onClick: remove,
            style: {
              padding: '3px 10px',
              borderRadius: 8,
              border: '1px solid ' + C.border,
              background: 'transparent',
              color: C.muted,
              cursor: 'pointer',
              fontSize: 11,
            },
          }, '删除'),
        ),
        notice ? h('div', { style: { fontSize: 11, color: C.accent, marginBottom: 8 } }, notice) : null,
        h('h2', { style: { fontSize: 17, fontWeight: 650, margin: '0 0 10px', color: C.text, lineHeight: 1.35 } }, thought.title || '未命名想法'),

        (Number(thought.schemaVersion) || 1) < 2
          ? h('div', { style: { fontSize: 11, color: '#d18b00', marginBottom: 10 } }, '旧版三段（梳理·批判·调研），按当时的口径存档，未套用新的扩面·深挖·梳理流程。')
          : null,

        thought.summary
          ? h(
              'div',
              { style: sectionStyle },
              h('div', { style: h3Style }, '主旨'),
              h('div', { style: { fontSize: 13, lineHeight: 1.7, color: C.text } }, thought.summary),
            )
          : null,

        gate && Array.isArray(gate.items) && gate.items.length
          ? h(
              'div',
              { style: { marginBottom: 12 } },
              h('div', { style: h3Style }, `第${gate.phase}段的产物清单（换段前先看这里）`),
              h(
                'div',
                { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
                gate.items.map((item) =>
                  h(
                    'div',
                    { key: item.id, style: { fontSize: 11.5, lineHeight: 1.6, color: item.ok ? C.muted : C.text } },
                    (item.ok ? '✓ ' : '○ ') + item.label,
                  ),
                ),
              ),
            )
          : null,

        (() => {
          const notes = (thought && thought.phaseNotes) || {}
          const ids = [1, 2, 3].filter((id) => notes[String(id)] && String(notes[String(id)]).trim())
          if (!ids.length) return null
          const current = Number(thought.phase) || 1
          return h(
            'div',
            { style: sectionStyle },
            h('div', { style: h3Style }, '三段推进'),
            ids.map((id) =>
              h(
                'div',
                { key: id, style: { marginBottom: 10 } },
                h(
                  'div',
                  { style: { fontSize: 11.5, fontWeight: 600, color: id === current ? C.accent : C.muted, marginBottom: 4 } },
                  `${id}. ${PHASE_LABELS[id] || id}${id === current ? '（当前）' : ''}`,
                ),
                h(
                  'div',
                  { style: { fontSize: 12.5, lineHeight: 1.75, color: C.text, whiteSpace: 'pre-wrap', wordBreak: 'break-word' } },
                  String(notes[String(id)]).trim(),
                ),
              ),
            ),
          )
        })(),

        // 第一段：知识增量清单。
        (() => {
          const knowledge = Array.isArray(thought.knowledge) ? thought.knowledge : []
          if (!knowledge.length) return null
          return h(
            'div',
            { style: sectionStyle },
            h('div', { style: h3Style }, '知识增量（第一段）'),
            h(
              'ul',
              { style: { margin: 0, paddingLeft: 18, fontSize: 12.5, lineHeight: 1.75, color: C.text } },
              knowledge.map((k, index) =>
                h(
                  'li',
                  { key: index },
                  String(k.point || ''),
                  k.source ? h('span', { style: { color: C.faint } }, ` · 来源：${k.source}`) : null,
                  k.angle ? h('span', { style: { color: C.faint } }, ` 〔${k.angle}〕`) : null,
                ),
              ),
            ),
          )
        })(),

        // 第二段：批判的辩论结论。只显示确实成立 / 无定论两类，被驳倒的不呈现。
        (() => {
          const critiques = Array.isArray(thought.critiques) ? thought.critiques : []
          if (!critiques.length) return null
          const shown = critiques.filter((c) => c && (c.status === 'confirmed' || c.status === 'disputed' || c.status === 'draft' || c.status === 'pending'))
          const verdictLabel = { confirmed: '确实成立', disputed: '无定论', draft: '草稿', pending: '待辩论' }
          const verdictColor = { confirmed: '#d9534f', disputed: '#d18b00', draft: C.muted, pending: C.muted }
          const skipped = thought.debateSkipped
          const hasLogs = Array.isArray(thought.debateLogs) && thought.debateLogs.length > 0
          const canSkip = !hasLogs && (!skipped || skipped === 'use-agent-subagent')
          return h(
            'div',
            { style: sectionStyle },
            h(
              'div',
              { style: { display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6 } },
              h('div', { style: { ...h3Style, margin: 0 } }, '批判 · 自审与辩论结果'),
              canSkip
                ? h('button', {
                    type: 'button',
                    onClick: skipDebate,
                    disabled: skipBusy,
                    style: {
                      padding: '1px 7px',
                      borderRadius: 6,
                      border: '1px solid ' + C.border,
                      background: 'transparent',
                      color: C.muted,
                      fontSize: 10.5,
                      cursor: skipBusy ? 'progress' : 'pointer',
                    },
                  }, skipBusy ? '标记中…' : '标记跳过辩论')
                : null,
            ),
            skipped && skipped !== 'use-agent-subagent'
              ? h('div', { style: { fontSize: 11, color: '#d18b00', marginBottom: 8 } }, `辩论未进行（${skipped}），以下批判未经对手验证。`)
              : null,
            h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
              shown.map((c) =>
                h(
                  'div',
                  { key: c.id || c.claim, style: { borderLeft: '3px solid ' + (verdictColor[c.status] || C.border), paddingLeft: 10 } },
                  h(
                    'div',
                    { style: { fontSize: 12.5, lineHeight: 1.6, color: C.text } },
                    `[${verdictLabel[c.status] || c.status}] ${c.claim || ''}`,
                  ),
                  c.evidence
                    ? h('div', { style: { fontSize: 11, lineHeight: 1.6, color: C.faint, marginTop: 2 } }, `证据：${c.evidence}`)
                    : null,
                  c.debate && c.debate.opponentReason
                    ? h('div', { style: { fontSize: 11, lineHeight: 1.6, color: C.muted, marginTop: 2 } }, `对手意见：${c.debate.opponentReason}`)
                    : null,
                ),
              ),
            ),
          )
        })(),

        Array.isArray(thought.openQuestions) && thought.openQuestions.length
          ? h(
              'div',
              { style: sectionStyle },
              h('div', { style: h3Style }, '还没想清的问题'),
              h(
                'ul',
                { style: { margin: 0, paddingLeft: 18, fontSize: 13, lineHeight: 1.8, color: C.text } },
                thought.openQuestions.map((question, index) => h('li', { key: index }, question)),
              ),
            )
          : null,

        thought.content
          ? h(
              'div',
              { style: sectionStyle },
              h('div', { style: h3Style }, '当前成形的内容'),
              h(
                'pre',
                {
                  style: {
                    margin: 0,
                    padding: '12px 14px',
                    borderRadius: 10,
                    border: '1px solid ' + C.borderSoft,
                    background: C.surface,
                    fontSize: 12.5,
                    lineHeight: 1.75,
                    color: C.text,
                    whiteSpace: 'pre-wrap',
                    wordBreak: 'break-word',
                    fontFamily: 'inherit',
                    maxHeight: 460,
                    overflow: 'auto',
                  },
                },
                thought.content,
              ),
            )
          : null,

        revisions.length > 1
          ? h(
              'div',
              { style: sectionStyle },
              h('div', { style: h3Style }, '演化轨迹'),
              h(
                'ol',
                { style: { margin: 0, paddingLeft: 18, fontSize: 12, lineHeight: 1.9, color: C.muted } },
                revisions.map((rev, index) =>
                  h('li', { key: index }, `${formatTime(rev.at)} · ${STAGE_LABELS[rev.stage] || rev.stage} · 第${rev.phase || 1}段 · ${rev.summary || rev.title || ''}`),
                ),
              ),
            )
          : null,
      )
    }

    function ThoughtsCenter(props) {
      const [prefs, updatePrefs] = usePrefs()
      const [rows, setRows] = useState(null)
      const [error, setError] = useState('')
      const [query, setQuery] = useState('')
      const [genre, setGenre] = useState('')
      const [openId, setOpenId] = useState('')
      const [tab, setTab] = useState('thoughts')
      const [sparks, setSparks] = useState(null)

      const loadSparks = useCallback(() => {
        apiGet('/sparks')
          .then((data) => setSparks(Array.isArray(data.sparks) ? data.sparks : []))
          .catch(() => setSparks([]))
      }, [])

      useEffect(() => {
        loadSparks()
      }, [loadSparks])

      const load = useCallback(() => {
        apiGet('/thoughts')
          .then((data) => {
            setRows(Array.isArray(data.thoughts) ? data.thoughts : [])
            setError('')
          })
          .catch(() => {
            setRows([])
            setError('读不到思路库，插件服务可能没起来。')
          })
      }, [])

      useEffect(() => {
        load()
      }, [load])

      const filtered = useMemo(() => {
        const list = Array.isArray(rows) ? rows : []
        const needle = query.trim().toLowerCase()
        return list
          .filter((row) => (genre ? row.genre === genre : true))
          .filter((row) => {
            if (!needle) return true
            return `${row.title || ''}\n${row.summary || ''}`.toLowerCase().includes(needle)
          })
      }, [rows, query, genre])

      const grouped = useMemo(() => {
        const buckets = new Map()
        for (const row of filtered) {
          const key = row.genre || '其他'
          if (!buckets.has(key)) buckets.set(key, [])
          buckets.get(key).push(row)
        }
        const order = GENRES.filter((item) => buckets.has(item))
        for (const key of buckets.keys()) if (!order.includes(key)) order.push(key)
        return order.map((key) => ({ genre: key, items: buckets.get(key) }))
      }, [filtered])

      if (openId) {
        return h(ThoughtDetail, {
          id: openId,
          onBack: () => {
            setOpenId('')
            load()
          },
          onDeleted: () => {
            setOpenId('')
            load()
          },
        })
      }

      const tabRow = h(
        'div',
        { style: { display: 'flex', gap: 6, margin: '0 0 14px' } },
        h(Chip, { label: '思路', active: tab === 'thoughts', onClick: () => setTab('thoughts') }),
        h(Chip, {
          label: sparks === null ? '随想' : '随想 · ' + sparks.length,
          active: tab === 'sparks',
          onClick: () => {
            setTab('sparks')
            loadSparks()
          },
        }),
      )

      const sparksBody = h(
        'div',
        null,
        h(
          'p',
          { style: { fontSize: 12, color: C.muted, margin: '0 0 12px', lineHeight: 1.65 } },
          '悬浮挂件里记下的随想都在这儿。点「去研究」会新开一个对话，把那条随想当成起点。',
        ),
        sparks === null
          ? h('div', { style: { fontSize: 12, color: C.faint, padding: '18px 0' } }, '读取中…')
          : sparks.length === 0
            ? h(
                'div',
                {
                  style: {
                    padding: '26px 18px',
                    borderRadius: 12,
                    border: '1px dashed ' + C.border,
                    textAlign: 'center',
                    color: C.muted,
                    fontSize: 12.5,
                    lineHeight: 1.8,
                  },
                },
                '还是一条随想都没有。右下角那颗小球点开，先记一句。',
              )
            : h(
                'div',
                { style: { display: 'grid', gap: 8 } },
                sparks.map((spark) =>
                  h(
                    'div',
                    {
                      key: spark.id,
                      style: {
                        padding: '10px 12px',
                        borderRadius: 10,
                        border: '1px solid ' + C.borderSoft,
                        background: C.surface,
                      },
                    },
                    h(
                      'div',
                      { style: { fontSize: 12.5, lineHeight: 1.6, whiteSpace: 'pre-wrap', wordBreak: 'break-word' } },
                      spark.starred ? h('span', { style: { color: '#d18b00', marginRight: 4 } }, '★ ') : null,
                      spark.text,
                    ),
                    h(
                      'div',
                      { style: { display: 'flex', alignItems: 'center', gap: 10, marginTop: 8, fontSize: 11, color: C.faint } },
                      h('span', null, formatTime(spark.createdAt)),
                      Array.isArray(spark.tags) && spark.tags.length
                        ? h('span', null, spark.tags.map((t) => '#' + t).join(' '))
                        : null,
                      spark.thoughtId ? h('span', { style: { color: C.accent } }, '已开过思路') : h('span', null, '还没研究过'),
                      h(
                        'button',
                        {
                          type: 'button',
                          title: '新开对话梳理这条随想',
                          onClick: () => {
                            openResearchSession(spark, suggestOpening(spark))
                              .then(() => loadSparks())
                              .catch(() => {})
                          },
                          style: {
                            padding: 0,
                            border: 'none',
                            background: 'transparent',
                            color: C.accent,
                            fontSize: 11,
                            cursor: 'pointer',
                            textDecoration: 'underline',
                            textDecorationStyle: 'dotted',
                          },
                        },
                        spark.thoughtId ? '再研究一次 →' : '去研究 →',
                      ),
                      h(
                        'button',
                        {
                          type: 'button',
                          title: spark.starred ? '取消星标' : '标星标',
                          onClick: () => {
                            apiPost('/spark/star', { id: spark.id })
                              .then(loadSparks)
                              .catch(() => {})
                          },
                          style: { padding: 0, border: 'none', background: 'transparent', color: spark.starred ? '#d18b00' : C.faint, fontSize: 13, cursor: 'pointer' },
                        },
                        spark.starred ? '★' : '☆',
                      ),
                      h(
                        'button',
                        {
                          type: 'button',
                          onClick: () => {
                            apiPost('/spark/delete', { id: spark.id })
                              .then(loadSparks)
                              .catch(() => {})
                          },
                          style: {
                            marginLeft: 'auto',
                            padding: 0,
                            border: 'none',
                            background: 'transparent',
                            color: C.faint,
                            fontSize: 11,
                            cursor: 'pointer',
                          },
                        },
                        '删掉',
                      ),
                    ),
                  ),
                ),
              ),
      )

      const headParts = [
        h('h2', { style: { fontSize: 15, fontWeight: 650, margin: '0 0 4px' } }, 'Thoughts Center'),
        h(
          'p',
          { style: { fontSize: 12, color: C.muted, margin: '0 0 12px', lineHeight: 1.65 } },
          '梳理过的想法都在这里，按体裁归档。每条都能看到它从一句模糊的话长到成稿的轨迹，也能接着往下追问。',
        ),
        h(
          'div',
          {
            style: {
              display: 'flex',
              alignItems: 'center',
              gap: 10,
              padding: '9px 12px',
              margin: '0 0 14px',
              borderRadius: 10,
              border: '1px solid ' + C.borderSoft,
              background: C.surface,
            },
          },
          h(
            'div',
            { style: { minWidth: 0, flex: '1 1 auto' } },
            h('div', { style: { fontSize: 12.5, fontWeight: 600 } }, '悬浮笔记本'),
            h(
              'div',
              { style: { fontSize: 11.5, color: C.faint, marginTop: 2, lineHeight: 1.6 } },
              prefs.dockHidden
                ? '已隐藏。右下角那颗球不在了，想记随想就在这儿点「显示」把它叫回来。'
                : '在右下角挂一颗球，点开就是随想记录本。不想看到它就点「隐藏」。',
            ),
          ),
          h(
            'div',
            { style: { display: 'flex', gap: 6, flexShrink: 0 } },
            h(Chip, {
              label: '显示',
              active: !prefs.dockHidden,
              onClick: () => updatePrefs({ dockHidden: false }),
            }),
            h(Chip, {
              label: '隐藏',
              active: prefs.dockHidden,
              onClick: () => updatePrefs({ dockHidden: true }),
            }),
          ),
        ),
        tabRow,
      ]

      const thoughtsBody = [
        h(
          'div',
          { style: { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', marginBottom: 12 } },
          h('input', {
            value: query,
            onChange: (event) => setQuery(event.target.value),
            placeholder: '搜标题或主旨…',
            style: {
              flex: '1 1 180px',
              minWidth: 140,
              height: 30,
              padding: '0 10px',
              borderRadius: 8,
              border: '1px solid ' + C.border,
              background: C.surface,
              color: C.text,
              fontSize: 12,
              outline: 'none',
            },
          }),
          h(Chip, { label: '全部', active: genre === '', onClick: () => setGenre('') }),
          GENRES.map((item) =>
            h(Chip, { key: item, label: item, active: genre === item, onClick: () => setGenre(item) }),
          ),
        ),

        error ? h('div', { style: { fontSize: 12, color: '#d9534f', marginBottom: 10 } }, error) : null,

        rows === null
          ? h('div', { style: { fontSize: 12, color: C.faint, padding: '18px 0' } }, '读取中…')
          : filtered.length === 0
            ? h(
                'div',
                {
                  style: {
                    padding: '26px 18px',
                    borderRadius: 12,
                    border: '1px dashed ' + C.border,
                    textAlign: 'center',
                    color: C.muted,
                    fontSize: 12.5,
                    lineHeight: 1.8,
                  },
                },
                rows.length === 0
                  ? '还没有存下来的想法。去对话框左边打开「梳理」开关，一边聊，它会把推进中的思路记下来。'
                  : '没有符合条件的想法，换个关键词或体裁试试。',
              )
            : grouped.map((group) =>
                h(
                  'div',
                  { key: group.genre, style: { marginBottom: 18 } },
                  h(
                    'div',
                    { style: { fontSize: 11, fontWeight: 600, color: C.faint, marginBottom: 8, letterSpacing: '0.04em' } },
                    `${group.genre} · ${group.items.length}`,
                  ),
                  h(
                    'div',
                    { style: { display: 'grid', gap: 8 } },
                    group.items.map((row) =>
                      h(ThoughtCard, { key: row.id, row, onOpen: setOpenId, onDeleted: load }),
                    ),
                  ),
                ),
              ),
      ]

      return h('div', { style: { color: C.text } }, ...headParts, tab === 'sparks' ? sparksBody : thoughtsBody)
    }

    // ============================================================
    // 挂载
    // ============================================================

    function apply(ctx) {
      runtimeCtx = ctx

      ctx.effect(
        () =>
          ctx.slots.inject('conversation.input.left', () =>
            ctx.slots.register(
              {
                name: 'conversation.input.left',
                id: 'sort-out-thoughts-toggle',
                order: 45,
                label: '梳理思路',
              },
              ThoughtsToggle,
            ),
          ),
        'sort-out-the-thoughts: 输入框梳理开关',
      )

      ctx.effect(
        () =>
          ctx.slots.inject('settings.section', () =>
            ctx.slots.register(
              {
                name: 'settings.section',
                id: 'sort-out-thoughts-center',
                order: 150,
                label: 'Thoughts Center',
              },
              ThoughtsCenter,
            ),
          ),
        'sort-out-the-thoughts: Thoughts Center 设置页',
      )

      // 悬浮挂件挂在整框浮层，高于所有栏目，不会被会话内容盖住。
      ctx.effect(
        () =>
          ctx.slots.inject('shell.overlay', () =>
            ctx.slots.register(
              {
                name: 'shell.overlay',
                id: 'sort-out-thoughts-dock',
                order: 70,
                label: '随想记录本',
                inject: () => ({ currentSession: ctx.uiSession.adapter.current }),
              },
              SparkDock,
            ),
          ),
        'sort-out-the-thoughts: 随想悬浮挂件',
      )

    }

    out.apply = apply
    out.inject = ['slots', 'uiSession', 'sessions']
    return out
  },
})
