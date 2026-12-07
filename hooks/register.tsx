import { atom, read, update } from 'claude-code'
import type { EngineInterface, McpToolResult, Register, Timer } from 'claude-code'

import type { Level, Load, LogKind, Paused, Prio, Row, Status } from '../types'

// Prioridade das sessões. The mod sleeps in every session until the person runs
// `/prioridade aqui` in the one that starts the others (the director; its id is kept in the
// store, so every session knows which one it is, and choosing another moves it there;
// `/prioridade sair` turns it off). Asleep, a session only answers how to turn the mod on: no
// clocks, no readings, no files, no session list.
// In the director the person gives each of its linked sessions a priority: Alta, Normal (the
// default) or Baixa. Every 30 s the mod reads the machine's CPU and free memory and the
// sessions' state, and:
//  - with the machine loaded (CPU >= 85% or free memory < 15% for 2 min), asks one session that
//    is working and is not Alta (Baixa first) to stop at a safe point; if it is still working
//    3 min later, it interrupts that turn, never while `.git/prioridade.lock` exists in the
//    director's repository; one more each 2 min;
//  - with the machine calm (CPU < 60% and free memory > 30% for 5 min), tells the sessions it
//    paused "pode continuar", one at a time, Normal before Baixa, the oldest first;
//  - with room (CPU < 50% and free memory > 30% for 3 min, nobody paused), tells the Alta
//    sessions that are working they may open up to 2 more agents, at most once each 45 min.
// It acts only once the person has set some priority: all it does is send messages and stop turns.

const PANE = 'prioridade'
/** The tool Claude calls to set a priority on the person's word, as the MCP name the session sees. */
const TOOL = 'mcp__prioridade-sessoes__prioridade'
const TITLE = 'Prioridade das sessões'
const SERVER = 'ccd_session_mgmt'
/** An optional lock: while this file is in the director's `.git` folder, the mod asks but never interrupts. */
const LOCK = 'prioridade.lock'
/** The store key that holds the id of the session that directs the mod; unset, the mod sleeps everywhere. */
const DIRECTOR = 'diretora'
const EVERY_MS = 30_000
const MIN = 60_000
const HISTORY_MS = 30 * MIN
/** The limits the mod decides by (the pane's "Como o mod decide" and the README list them). */
const LIMITS = {
  highCpu: 85,
  highFreeRam: 15,
  highFor: 2 * MIN,
  calmCpu: 60,
  calmFreeRam: 30,
  calmFor: 5 * MIN,
  roomCpu: 50,
  roomFreeRam: 30,
  roomFor: 3 * MIN,
  stopAfter: 3 * MIN,
  retryStop: 5 * MIN,
  /** A paused session working this long after it stopped was resumed by the person. */
  resumedByYou: 5 * MIN,
  leaveAlone: 30 * MIN,
  boostEvery: 45 * MIN,
  extraAgents: 2,
}

type Engine = EngineInterface

const prioAtom = atom({ plugin: 'prioridade-sessoes', key: 'prio' } as const, [] as Prio[], { shape: 'prio-2' })
const autoAtom = atom({ plugin: 'prioridade-sessoes', key: 'auto' } as const, true, { shape: 'auto-1' })
const rulesAtom = atom({ plugin: 'prioridade-sessoes', key: 'rules' } as const, false, { shape: 'rules-1' })
const EMPTY: Status = {
  load: { at: 0 },
  history: [],
  mode: 'normal',
  modeSince: 0,
  since: {},
  lastPauseAt: 0,
  lastResumeAt: 0,
  leaveAlone: {},
  boosted: {},
  sessions: [],
  paused: [],
  log: [],
}
const statusAtom = atom({ plugin: 'prioridade-sessoes', key: 'status' } as const, EMPTY, { shape: 'status-2' })

// Module variables start over on a reload; the atoms and the store do not.
let timersOn = false
let timers: Timer[] = []
let busy = false
/** The lock file's path; null when the director's folder is in no git repository (no lock then). */
let lockPath: string | null | undefined
let loaded: Promise<void> | undefined
/** The desktop app's bridge: whether estado.json is behind, the commands file's last mtime, the last command applied. */
let dirty = true
let polling = false
let commandsMtime: number | undefined
let lastCommand: number | undefined
/** One thing at a time: a round, a pick and a command never interleave their writes. */
let chain: Promise<unknown> = Promise.resolve()

function exclusive<T>(fn: () => Promise<T>): Promise<T> {
  const run = chain.then(fn, fn)
  chain = run.catch(() => undefined)
  return run
}

// ---------------------------------------------------------------- small helpers

function cut(text: string, max: number): string {
  const one = text.replace(/\s+/g, ' ').trim()
  return one.length > max ? `${one.slice(0, Math.max(1, max - 1))}…` : one
}

function hhmm(at: number): string {
  const d = new Date(at)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

function ago(ms: number): string {
  const m = Math.max(0, Math.round(ms / MIN))
  return m < 1 ? 'agora' : m < 60 ? `há ${m} min` : `há ${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}`
}

function clockText(ms: number): string {
  const s = Math.max(0, Math.ceil(ms / 1000))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

const pct = (n: number | undefined): string => (n === undefined ? '?' : `${n}%`)
const label = (title: string): string => cut(title, 52)
const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

function textOf(res: McpToolResult): string {
  return res.content.map(block => (typeof (block as { text?: unknown }).text === 'string' ? (block as { text: string }).text : '')).join('')
}

const LEVEL_LABEL: Record<Level, string> = { alta: 'Alta', normal: 'Normal', baixa: 'Baixa' }
const LEVEL_RANK: Record<Level, number> = { alta: 0, normal: 1, baixa: 2 }
const LEVEL_HEAD: Record<Level, string> = {
  alta: 'ALTA · nunca pausa; com folga, pode abrir mais agentes',
  normal: 'NORMAL · pausa com a máquina carregada',
  baixa: 'BAIXA · pausa primeiro e volta por último',
}
const LEVEL_OPTIONS = [
  { value: 'alta', label: 'Alta' },
  { value: 'normal', label: 'Normal' },
  { value: 'baixa', label: 'Baixa' },
] as const

const asLevel = (v: string): Level => (v === 'alta' || v === 'baixa' ? v : 'normal')
const levelOf = (prio: readonly Prio[], id: string): Level => prio.find(p => p.id === id)?.level ?? 'normal'

const STATE: Record<string, { glyph: string; text: string; color?: string }> = {
  working: { glyph: '●', text: 'trabalhando', color: 'success' },
  needs_input: { glyph: '◆', text: 'espera você', color: 'warning' },
  unread: { glyph: '○', text: 'terminou' },
  idle: { glyph: '○', text: 'parada' },
  failed: { glyph: '✕', text: 'falhou', color: 'error' },
  fechada: { glyph: '–', text: 'fechada' },
}

const KIND_ICON: Record<LogKind, string> = { pausa: '⏸', interrupcao: '⏹', retomada: '▶', folga: '⚡', ajuste: '⚙', aviso: '⚠' }

// ---------------------------------------------------------------- the messages the sessions get

function pauseText(l: Load): string {
  return (
    `Mod de prioridade: a máquina está carregada (CPU ${pct(l.cpu)}, memória livre ${pct(l.freeRam)}) e esta sessão não tem prioridade Alta. ` +
    'Pare no próximo ponto seguro e não comece nada novo (agente, teste, build ou banco) até receber "pode continuar". ' +
    'Se estiver no meio de algo que não pode ficar pela metade, como um deploy ou uma migração, termine antes de parar. Responda numa linha só.'
  )
}

function resumeText(l: Load): string {
  return `Mod de prioridade: pode continuar. A máquina folgou (CPU ${pct(l.cpu)}, memória livre ${pct(l.freeRam)}); retome o trabalho de onde parou.`
}

function boostText(l: Load): string {
  return (
    `Mod de prioridade: a máquina está com folga (CPU ${pct(l.cpu)}, memória livre ${pct(l.freeRam)}) e esta sessão tem prioridade Alta. ` +
    `Se houver trabalho independente para dividir, pode abrir até ${LIMITS.extraAgents} agentes a mais em paralelo. ` +
    'Se não houver o que dividir, siga como está e responda numa linha só.'
  )
}

// ---------------------------------------------------------------- what the mod reads

const SAMPLE =
  "$c = @(); 1..3 | ForEach-Object { $c += (Get-CimInstance Win32_Processor | Measure-Object -Property LoadPercentage -Average).Average; Start-Sleep -Milliseconds 700 }; " +
  "$o = Get-CimInstance Win32_OperatingSystem; '{0};{1};{2}' -f [math]::Round(($c | Measure-Object -Average).Average), $o.FreePhysicalMemory, $o.TotalVisibleMemorySize"

/** CPU in use (three readings, averaged) and free memory, both in percent. */
async function sampleLoad($: Engine, now: number): Promise<Load> {
  if (!$.plugin.root.includes('\\')) return { at: now, error: 'O mod só mede a máquina no Windows.' }
  try {
    const r = await $.process.run(['powershell', '-NoProfile', '-NonInteractive', '-Command', SAMPLE], { timeoutMs: 20_000 })
    const m = /(\d+(?:[.,]\d+)?);(\d+);(\d+)/.exec(r.stdout)
    if (r.exitCode !== 0 || m?.[1] === undefined || m[2] === undefined || m[3] === undefined) return { at: now, error: 'Não consegui ler a CPU e a memória.' }
    const total = Number(m[3])
    return { at: now, cpu: Math.round(Number(m[1].replace(',', '.'))), freeRam: total > 0 ? Math.round((Number(m[2]) / total) * 100) : undefined }
  } catch {
    return { at: now, error: 'Não consegui ler a CPU e a memória.' }
  }
}

type Listed = {
  sessionId?: unknown
  title?: unknown
  name?: unknown
  state?: unknown
  isArchived?: unknown
  sideChat?: unknown
  live?: unknown
  pid?: unknown
  startedBy?: unknown
}

/** The director's linked sessions that are open now (side chats left out), as the app lists them. */
async function listSessions($: Engine): Promise<{ rows: Row[] } | { error: string }> {
  let res: McpToolResult
  try {
    res = await $.mcp.call(SERVER, 'list_sessions', { linked: true, limit: 50 })
  } catch {
    return { error: 'A lista de sessões do app não respondeu.' }
  }
  const text = textOf(res)
  if (res.isError) return { error: cut(text || 'A lista de sessões do app recusou o pedido.', 140) }
  // A director that has opened no session yet can get nothing or a sentence back instead of `[]`:
  // that is an empty list, not an unreadable one. Only a JSON answer that is not a list is an error.
  const body = text.trim()
  if (!body.startsWith('[') && !body.startsWith('{')) return { rows: [] }
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    return { error: 'A lista de sessões veio num formato que o mod não lê.' }
  }
  if (!Array.isArray(parsed)) return { error: 'A lista de sessões veio num formato que o mod não lê.' }
  const rows: Row[] = []
  for (const s of parsed as Listed[]) {
    if (typeof s.sessionId !== 'string' || typeof s.title !== 'string') continue
    if (s.isArchived === true || s.sideChat === true) continue
    const state = typeof s.state === 'string' ? s.state : 'idle'
    if (s.live !== true && state !== 'working' && state !== 'needs_input') continue
    rows.push({
      id: s.sessionId,
      title: s.title,
      name: typeof s.name === 'string' ? s.name : undefined,
      state,
      pid: typeof s.pid === 'number' ? s.pid : undefined,
      parent: typeof s.startedBy === 'string' ? s.startedBy : undefined,
    })
  }
  return { rows }
}

/**
 * Whether `.git/prioridade.lock` exists in the director's repository. The lock is optional: a
 * director outside any git repository (or without git) has no lock, so its sessions can be
 * interrupted.
 */
async function lockHeld($: Engine): Promise<boolean> {
  if (lockPath === undefined) {
    const cwd = await $.session.cwd().catch(() => undefined)
    if (cwd === undefined) return false
    try {
      const r = await $.process.run(['git', 'rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd, timeoutMs: 15_000 })
      const common = r.stdout.trim()
      lockPath = r.exitCode !== 0 || common === '' ? null : [common, LOCK].join(common.includes('\\') ? '\\' : '/')
    } catch {
      lockPath = null
    }
  }
  if (lockPath === null) return false
  try {
    await $.fs.stat(lockPath)
    return true
  } catch {
    return false
  }
}

// ---------------------------------------------------------------- choosing

/** Who the mod would ask to pause next: working, not Alta, not already paused, Baixa first. */
function pauseCandidates(rows: readonly Row[], prio: readonly Prio[], paused: readonly Paused[], leaveAlone: Record<string, number>, now: number): Row[] {
  const pausedIds = new Set(paused.map(p => p.id))
  return rows
    .filter(r => r.state === 'working' && levelOf(prio, r.id) !== 'alta' && !pausedIds.has(r.id) && (leaveAlone[r.id] ?? 0) <= now)
    .sort((a, b) => LEVEL_RANK[levelOf(prio, b.id)] - LEVEL_RANK[levelOf(prio, a.id)])
}

/** Who goes back first: Normal before Baixa, the longest paused first. */
function resumeOrder(paused: readonly Paused[], prio: readonly Prio[]): Paused[] {
  return [...paused].sort((a, b) => LEVEL_RANK[levelOf(prio, a.id)] - LEVEL_RANK[levelOf(prio, b.id)] || a.askedAt - b.askedAt)
}

// ---------------------------------------------------------------- what the mod does

/** Sends a message to a session; the error text when the app refused it. */
async function send($: Engine, id: string, message: string): Promise<string | undefined> {
  try {
    const res = await $.mcp.call(SERVER, 'send_message', { session_id: id, message })
    return res.isError ? cut(textOf(res) || 'o app recusou', 100) : undefined
  } catch {
    return 'o app não respondeu'
  }
}

/** Interrupts a session's turn, as Stop there would; the error text when the app refused it. */
async function stop($: Engine, id: string): Promise<string | undefined> {
  try {
    const res = await $.mcp.call(SERVER, 'stop_session', { session_id: id })
    return res.isError ? cut(textOf(res) || 'o app recusou', 100) : undefined
  } catch {
    return 'o app não respondeu'
  }
}

async function savePaused($: Engine, paused: Paused[]): Promise<void> {
  await $.store.set('pausadas', paused).catch(() => undefined)
}

type Line = [LogKind, string]

async function note($: Engine, at: number, lines: Line[], change: (s: Status) => Status = s => s): Promise<void> {
  dirty = true
  await update($, statusAtom, s => {
    const next = change(s)
    return lines.length === 0 ? next : { ...next, log: [...next.log, ...lines.map(([kind, text]) => ({ at, kind, text }))].slice(-40) }
  })
}

/** One round: read the machine and the sessions, then pause, resume or boost. */
async function tick($: Engine): Promise<void> {
  if (!(await isDirector($))) {
    await stepDown($, 'outra sessão passou a dirigir o mod, ou ele foi desligado')
    return
  }
  await ready($)
  const now = await $.clock.now()
  const load = await sampleLoad($, now)
  const listed = await listSessions($)
  const prio = await read($, prioAtom)
  const auto = await read($, autoAtom)
  const prev = await read($, statusAtom)

  const known = load.cpu !== undefined && load.freeRam !== undefined
  const cpu = load.cpu ?? 0
  const ram = load.freeRam ?? 100
  const high = known && (cpu >= LIMITS.highCpu || ram < LIMITS.highFreeRam)
  const calm = known && cpu < LIMITS.calmCpu && ram > LIMITS.calmFreeRam
  const room = known && cpu < LIMITS.roomCpu && ram > LIMITS.roomFreeRam
  const since = {
    high: high ? (prev.since.high ?? now) : undefined,
    calm: calm ? (prev.since.calm ?? now) : undefined,
    room: room ? (prev.since.room ?? now) : undefined,
  }
  const mode: Status['mode'] = high ? 'carregada' : room ? 'folga' : 'normal'
  const modeSince = mode === prev.mode && prev.modeSince > 0 ? prev.modeSince : now
  const history = [...prev.history, ...(known ? [{ at: now, cpu, ram }] : [])].filter(h => now - h.at <= HISTORY_MS)

  if (!('rows' in listed)) {
    await note($, now, [], s => ({ ...s, load, history, mode, modeSince, since, error: listed.error }))
    return
  }
  const rows = listed.rows
  const byId = new Map(rows.map(r => [r.id, r]))
  const lines: Line[] = []
  let { lastPauseAt, lastResumeAt } = prev
  const leaveAlone = Object.fromEntries(Object.entries(prev.leaveAlone).filter(([, until]) => until > now))
  const boosted = { ...prev.boosted }

  // 1. What became of the sessions asked to pause.
  const paused: Paused[] = []
  for (const p of prev.paused) {
    const row = byId.get(p.id)
    if (row === undefined) {
      lines.push(['aviso', `${label(p.title)} foi fechada; deixei de acompanhar`])
      continue
    }
    const working = row.state === 'working'
    if (p.stoppedAt === undefined) {
      if (!working) {
        paused.push({ ...p, stoppedAt: now })
        lines.push(['pausa', `${label(p.title)} parou`])
        continue
      }
      if (now - p.askedAt < LIMITS.stopAfter || (p.stopTriedAt !== undefined && now - p.stopTriedAt < LIMITS.retryStop)) {
        paused.push(p)
        continue
      }
      if (await lockHeld($)) {
        if (p.lockNotedAt === undefined) lines.push(['aviso', `não interrompi ${label(p.title)}: a trava .git/${LOCK} existe`])
        paused.push({ ...p, lockNotedAt: p.lockNotedAt ?? now })
        continue
      }
      const err = await stop($, p.id)
      if (err === undefined) {
        paused.push({ ...p, stoppedAt: now, stopTriedAt: now })
        lines.push(['interrupcao', `interrompi ${label(p.title)}: seguia trabalhando ${Math.round((now - p.askedAt) / MIN)} min depois do pedido`])
      } else {
        paused.push({ ...p, stopTriedAt: now })
        lines.push(['aviso', `não consegui interromper ${label(p.title)}: ${err}`])
      }
      continue
    }
    if (working && now - p.stoppedAt >= LIMITS.resumedByYou) {
      leaveAlone[p.id] = now + LIMITS.leaveAlone
      lines.push(['retomada', `${label(p.title)} voltou a trabalhar; entendi que foi você e deixo de fora da pausa por 30 min`])
      continue
    }
    paused.push(p)
  }

  // 2. Act on the load.
  if (auto) {
    const isLoaded = since.high !== undefined && now - since.high >= LIMITS.highFor
    if (isLoaded && prio.length > 0 && now - lastPauseAt >= LIMITS.highFor) {
      const target = pauseCandidates(rows, prio, paused, leaveAlone, now)[0]
      if (target !== undefined) {
        lastPauseAt = now
        const err = await send($, target.id, pauseText(load))
        if (err === undefined) {
          paused.push({ id: target.id, title: target.title, askedAt: now })
          lines.push(['pausa', `pedi a ${label(target.title)} (${LEVEL_LABEL[levelOf(prio, target.id)]}) para parar num ponto seguro: CPU ${pct(load.cpu)}, memória livre ${pct(load.freeRam)}`])
          $.ui.toast(`Máquina carregada: pedi a ${label(target.title)} para pausar`, { timeoutMs: 8000 })
        } else {
          lines.push(['aviso', `não consegui avisar ${label(target.title)}: ${err}`])
        }
      }
    }
    const settled = since.calm !== undefined && now - since.calm >= LIMITS.calmFor
    const first = resumeOrder(paused, prio)[0]
    if (!isLoaded && settled && first !== undefined && now - lastResumeAt >= LIMITS.calmFor) {
      lastResumeAt = now
      const err = await send($, first.id, resumeText(load))
      if (err === undefined) {
        paused.splice(paused.indexOf(first), 1)
        lines.push(['retomada', `mandei "pode continuar" a ${label(first.title)}`])
        $.ui.toast(`A máquina folgou: ${label(first.title)} pode continuar`, { timeoutMs: 8000 })
      } else {
        lines.push(['aviso', `não consegui avisar ${label(first.title)}: ${err}`])
      }
    }
    const roomy = since.room !== undefined && now - since.room >= LIMITS.roomFor
    if (roomy && paused.length === 0) {
      const told: string[] = []
      for (const r of rows) {
        if (levelOf(prio, r.id) !== 'alta' || r.state !== 'working' || now - (boosted[r.id] ?? 0) < LIMITS.boostEvery) continue
        const err = await send($, r.id, boostText(load))
        boosted[r.id] = now // a refusal is not retried each round either
        if (err === undefined) told.push(label(r.title))
        else lines.push(['aviso', `não consegui avisar ${label(r.title)}: ${err}`])
      }
      if (told.length > 0) lines.push(['folga', `máquina com folga: liberei até ${LIMITS.extraAgents} agentes a mais para ${told.join(', ')}`])
    }
  }

  await note($, now, lines, s => ({ ...s, load, history, mode, modeSince, since, lastPauseAt, lastResumeAt, leaveAlone, boosted, sessions: rows, paused, error: undefined }))
  if (JSON.stringify(paused) !== JSON.stringify(prev.paused)) await savePaused($, paused)
  if (JSON.stringify(boosted) !== JSON.stringify(prev.boosted)) await $.store.set('impulsos', boosted).catch(() => undefined)
}

/** Tells every session the mod paused that it may go on. */
async function resumeAll($: Engine, why: string): Promise<string> {
  await ready($)
  const status = await read($, statusAtom)
  const now = await $.clock.now()
  if (status.paused.length === 0) return 'Nenhuma sessão está pausada pelo mod.'
  const left: Paused[] = []
  const lines: Line[] = []
  for (const p of status.paused) {
    const err = await send($, p.id, resumeText(status.load))
    if (err === undefined) lines.push(['retomada', `mandei "pode continuar" a ${label(p.title)} (${why})`])
    else {
      left.push(p)
      lines.push(['aviso', `não consegui avisar ${label(p.title)}: ${err}`])
    }
  }
  await note($, now, lines, s => ({ ...s, paused: left, lastResumeAt: now }))
  await savePaused($, left)
  const n = status.paused.length - left.length
  return left.length === 0 ? `Mandei "pode continuar" a ${n === 1 ? '1 sessão' : `${n} sessões`}.` : `${left.length} sessão(ões) não receberam o aviso: veja o painel.`
}

async function setLevel($: Engine, id: string, level: Level): Promise<string> {
  await ready($)
  const status = await read($, statusAtom)
  const prio = await read($, prioAtom)
  const now = await $.clock.now()
  const title = status.sessions.find(r => r.id === id)?.title ?? prio.find(p => p.id === id)?.title ?? id
  if (levelOf(prio, id) === level) return `${label(title)} já tem prioridade ${LEVEL_LABEL[level]}.`
  const rest = prio.filter(p => p.id !== id)
  const next: Prio[] = level === 'normal' ? rest : [...rest, { id, title, level }]
  await update($, prioAtom, () => next)
  await $.store.set('prioridades', next).catch(() => undefined)
  const head = `${label(title)} agora tem prioridade ${LEVEL_LABEL[level]}.`
  const lines: Line[] = [['ajuste', `${label(title)}: prioridade ${LEVEL_LABEL[level]}`]]
  let paused = status.paused
  if (level === 'alta' && paused.some(p => p.id === id)) {
    const err = await send($, id, resumeText(status.load))
    if (err === undefined) {
      paused = paused.filter(p => p.id !== id)
      lines.push(['retomada', `mandei "pode continuar" a ${label(title)}, que estava pausada`])
    } else lines.push(['aviso', `não consegui avisar ${label(title)}: ${err}`])
  }
  await note($, now, lines, s => ({ ...s, paused }))
  if (paused !== status.paused) await savePaused($, paused)
  return head
}

async function toggleAuto($: Engine): Promise<string> {
  await ready($)
  return setAuto($, !(await read($, autoAtom)))
}

async function setAuto($: Engine, on: boolean): Promise<string> {
  await ready($)
  if ((await read($, autoAtom)) === on) return on ? 'O automático já está ligado.' : 'O automático já está desligado.'
  await update($, autoAtom, () => on)
  await $.store.set('auto', on).catch(() => undefined)
  const now = await $.clock.now()
  await note($, now, [['ajuste', on ? 'automático ligado' : 'automático desligado']])
  if (!on) {
    const resumed = await resumeAll($, 'automático desligado')
    return `Automático desligado. ${resumed}`
  }
  return 'Automático ligado.'
}

// ---------------------------------------------------------------- what the pane says next

function nextStep(s: Status, prio: readonly Prio[], auto: boolean, now: number): { text: string; tone?: string } {
  const when = (at: number) => (at <= now ? 'na próxima leitura' : `em ${clockText(at - now)}`)
  if (!auto) return { text: 'Automático desligado: o mod só mede.' }
  if (s.load.at === 0 || s.load.error !== undefined) return { text: 'Esperando a leitura da máquina.' }
  if (prio.length === 0) return { text: 'Dê a prioridade Alta ou Baixa a uma sessão para o mod agir; até lá ele só mede.', tone: 'warning' }
  if (s.mode === 'carregada' && s.since.high !== undefined) {
    const target = pauseCandidates(s.sessions, prio, s.paused, s.leaveAlone, now)[0]
    if (target === undefined) return { text: 'Máquina carregada, mas nenhuma sessão Normal ou Baixa está trabalhando para pausar.', tone: 'warning' }
    return { text: `Se a carga seguir, pede pausa a ${label(target.title)} ${when(Math.max(s.since.high + LIMITS.highFor, s.lastPauseAt + LIMITS.highFor))}.`, tone: 'warning' }
  }
  const asked = s.paused.find(p => p.stoppedAt === undefined)
  if (asked !== undefined) return { text: `Esperando ${label(asked.title)} parar; se seguir trabalhando, o mod interrompe ${when(asked.askedAt + LIMITS.stopAfter)}.`, tone: 'warning' }
  const first = resumeOrder(s.paused, prio)[0]
  if (first !== undefined) {
    if (s.since.calm !== undefined) return { text: `${label(first.title)} volta ${when(Math.max(s.since.calm + LIMITS.calmFor, s.lastResumeAt + LIMITS.calmFor))} se a máquina seguir calma.`, tone: 'success' }
    return { text: `${s.paused.length === 1 ? '1 sessão pausada volta' : `${s.paused.length} sessões pausadas voltam`} com a CPU abaixo de 60% e a memória livre acima de 30% por 5 min.` }
  }
  if (s.since.room !== undefined) {
    const alta = s.sessions.filter(r => levelOf(prio, r.id) === 'alta' && r.state === 'working')
    if (alta.length === 0) return { text: 'Máquina com folga; nenhuma sessão Alta está trabalhando.', tone: 'success' }
    const free = alta.filter(r => now - (s.boosted[r.id] ?? 0) >= LIMITS.boostEvery)
    if (free.length === 0) return { text: `Folga: as sessões Alta já foram liberadas; de novo ${when(Math.min(...alta.map(r => (s.boosted[r.id] ?? 0) + LIMITS.boostEvery)))}.`, tone: 'success' }
    return { text: `Folga: libera mais agentes a ${free.map(r => label(r.title)).join(', ')} ${when(s.since.room + LIMITS.roomFor)}.`, tone: 'success' }
  }
  return { text: 'Nada a fazer agora.' }
}

// ---------------------------------------------------------------- the chart

/** CPU in use and free memory over the last 30 minutes, one percent axis, with the pause and room zones. */
function chartSvg(history: Status['history'], now: number): string {
  const W = 620
  const H = 206
  const L = 44
  const R = 98
  const T = 34
  const B = 26
  const pw = W - L - R
  const ph = H - T - B
  const f = (n: number) => n.toFixed(1)
  const x = (at: number) => L + pw * (1 - Math.min(1, Math.max(0, (now - at) / HISTORY_MS)))
  const y = (v: number) => T + ph * (1 - Math.min(100, Math.max(0, v)) / 100)
  const points = (key: 'cpu' | 'ram') => history.map(h => `${f(x(h.at))},${f(y(h[key]))}`).join(' ')
  const last = history[history.length - 1]
  if (last === undefined) return ''
  let yc = y(last.cpu)
  let yr = y(last.ram)
  if (Math.abs(yc - yr) < 14) {
    const mid = (yc + yr) / 2
    const up = yc <= yr
    yc = up ? mid - 7 : mid + 7
    yr = up ? mid + 7 : mid - 7
  }
  const col = Math.max(6, pw / 60)
  const hover = history
    .map(h => {
      const cx = x(h.at)
      return (
        `<g class="h"><rect x="${f(cx - col / 2)}" y="${T}" width="${f(col)}" height="${ph}" fill="transparent"/>` +
        `<line class="cross" x1="${f(cx)}" x2="${f(cx)}" y1="${T}" y2="${T + ph}"/>` +
        `<circle class="mk s1" cx="${f(cx)}" cy="${f(y(h.cpu))}" r="4"/><circle class="mk s2" cx="${f(cx)}" cy="${f(y(h.ram))}" r="4"/>` +
        `<title>${hhmm(h.at)} · CPU ${h.cpu}% · memória livre ${h.ram}%</title></g>`
      )
    })
    .join('')
  const grid = [0, 25, 75, 100].map(v => `<line class="grid" x1="${L}" x2="${L + pw}" y1="${f(y(v))}" y2="${f(y(v))}"/>`).join('')
  const yLabels = [0, 50, 100].map(v => `<text x="${L - 6}" y="${f(y(v) + 4)}" text-anchor="end">${v}%</text>`).join('')
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" font-family="system-ui, -apple-system, 'Segoe UI', sans-serif">` +
    '<style>' +
    'svg{--t1:#191919;--t2:#666666;--grid:#e6e6e6;--band:rgba(110,110,110,.10);--s1:#257de0;--s2:#f47230;--bg:#fbfbfb;--edge:#e4e4e4}' +
    '@media (prefers-color-scheme: dark){svg{--t1:#efefef;--t2:#9c9c9c;--grid:#303030;--band:rgba(200,200,200,.07);--s1:#338ced;--s2:#e76624;--bg:#1c1c1c;--edge:#2c2c2c}}' +
    'text{fill:var(--t2);font-size:11px}.t1{fill:var(--t1);font-weight:600}' +
    '.grid{stroke:var(--grid);stroke-width:1}.ref{stroke:var(--t2);stroke-width:1;stroke-dasharray:4 3;opacity:.7}.band{fill:var(--band)}' +
    '.l1,.l2{fill:none;stroke-width:2;stroke-linejoin:round;stroke-linecap:round}.l1{stroke:var(--s1)}.l2{stroke:var(--s2)}' +
    '.s1{fill:var(--s1)}.s2{fill:var(--s2)}.end{stroke:var(--bg);stroke-width:2}' +
    '.cross{stroke:var(--t2);stroke-width:1;opacity:0}.mk{opacity:0;stroke:var(--bg);stroke-width:2}' +
    '.h:hover .cross{opacity:.6}.h:hover .mk{opacity:1}.card{fill:var(--bg);stroke:var(--edge);stroke-width:1}' +
    '</style>' +
    `<rect class="card" x="0.5" y="0.5" width="${W - 1}" height="${H - 1}" rx="10"/>` +
    `<circle class="s1" cx="${L + 4}" cy="16" r="4"/><text class="t1" x="${L + 12}" y="20">CPU em uso</text>` +
    `<circle class="s2" cx="${L + 96}" cy="16" r="4"/><text class="t1" x="${L + 104}" y="20">Memória livre</text>` +
    `<rect class="band" x="${L}" y="${f(y(100))}" width="${pw}" height="${f(y(LIMITS.highCpu) - y(100))}"/>` +
    `<rect class="band" x="${L}" y="${f(y(LIMITS.highFreeRam))}" width="${pw}" height="${f(y(0) - y(LIMITS.highFreeRam))}"/>` +
    grid +
    `<line class="ref" x1="${L}" x2="${L + pw}" y1="${f(y(LIMITS.roomCpu))}" y2="${f(y(LIMITS.roomCpu))}"/>` +
    yLabels +
    `<text x="${L + 6}" y="${f(y(100) + 12)}">CPU ≥ ${LIMITS.highCpu}%: pausa</text>` +
    `<text x="${L + 6}" y="${f(y(0) - 4)}">memória livre &lt; ${LIMITS.highFreeRam}%: pausa</text>` +
    `<text x="${L + pw - 6}" y="${f(y(LIMITS.roomCpu) - 5)}" text-anchor="end">CPU &lt; ${LIMITS.roomCpu}%: folga</text>` +
    `<text x="${L}" y="${H - 9}">-30 min</text><text x="${f(L + pw / 2)}" y="${H - 9}" text-anchor="middle">-15 min</text><text x="${L + pw}" y="${H - 9}" text-anchor="end">agora</text>` +
    `<polyline class="l1" points="${points('cpu')}"/><polyline class="l2" points="${points('ram')}"/>` +
    `<circle class="s1 end" cx="${f(x(last.at))}" cy="${f(y(last.cpu))}" r="4"/><circle class="s2 end" cx="${f(x(last.at))}" cy="${f(y(last.ram))}" r="4"/>` +
    `<text class="t1" x="${L + pw + 10}" y="${f(yc + 4)}">${esc(`CPU ${last.cpu}%`)}</text>` +
    `<text class="t1" x="${L + pw + 10}" y="${f(yr + 4)}">${esc(`Livre ${last.ram}%`)}</text>` +
    hover +
    '</svg>'
  )
}

/** A 20-cell gauge for the surfaces that draw no Progress. */
const bar = (v: number | undefined): string => {
  const n = v === undefined ? 0 : Math.round(Math.min(100, Math.max(0, v)) / 5)
  return `${'█'.repeat(n)}${'░'.repeat(20 - n)}`
}

const BLOCKS = '▁▂▃▄▅▆▇█'
const spark = (values: number[]): string => values.map(v => BLOCKS[Math.min(7, Math.max(0, Math.floor(v / 12.5)))] ?? '▁').join('')

// ---------------------------------------------------------------- timers

function round($: Engine): void {
  if (busy) return
  busy = true
  void exclusive(() => tick($))
    .catch(() => undefined)
    .finally(() => {
      busy = false
    })
}

/** A hot reload cancels the clocks, so every hook that runs in the director makes sure they are on. */
function ensureTimers($: Engine): void {
  if (timersOn) return
  timersOn = true
  timers = [$.clock.every(EVERY_MS, () => round($)), $.clock.every(BRIDGE_EVERY_MS, () => void pollBridge($))]
}

function stopTimers(): void {
  for (const t of timers) t.cancel()
  timers = []
  timersOn = false
}

// ---------------------------------------------------------------- which session directs
// The mod runs in one session only: the one whose id the store holds. Every other session sleeps.

async function directorId($: Engine): Promise<string | undefined> {
  const v = await $.store.get(DIRECTOR).catch(() => undefined)
  return typeof v === 'string' && v !== '' ? v : undefined
}

/** Whether this session directs the mod; with no director set it asks the app nothing. */
async function isDirector($: Engine): Promise<boolean> {
  const id = await directorId($)
  if (id === undefined) return false
  const me = (await self($)).id
  return me !== null && me === id
}

/** The one line a sleeping session answers with. */
async function offText($: Engine): Promise<string> {
  return (await directorId($)) === undefined
    ? 'O mod de prioridade está desligado. Para ligar, use /prioridade aqui na sessão que abre as outras.'
    : 'O mod de prioridade está ligado em outra sessão. Para trazê-lo para esta, use /prioridade aqui.'
}

/** /prioridade aqui: this session directs the mod from now on; the one before stops on its next round. */
async function takeOver($: Engine): Promise<string> {
  const me = (await self($)).id
  if (me === null) return 'Não consegui identificar esta sessão no app do Claude: o mod precisa do app de desktop do Claude.'
  const before = await directorId($)
  await ready($)
  if (before !== me) {
    await $.store.set(DIRECTOR, me)
    await note($, await $.clock.now(), [['ajuste', 'esta sessão passou a dirigir o mod']])
  }
  ensureTimers($)
  round($)
  if (before === me) return 'Esta sessão já dirige o mod. Abra o painel com /prioridade.'
  return before === undefined
    ? 'Mod ligado: esta sessão passa a dirigir as sessões que ela abrir. Abra o painel com /prioridade.'
    : 'Esta sessão passou a dirigir o mod. A anterior para em até 30 s e manda "pode continuar" às sessões que tinha pausado.'
}

/** /prioridade sair: nobody directs the mod; the director resumes the sessions it paused. */
async function turnOff($: Engine): Promise<string> {
  const before = await directorId($)
  if (before === undefined) return 'O mod de prioridade já está desligado.'
  const mine = await isDirector($)
  await $.store.delete(DIRECTOR).catch(() => undefined)
  if (!mine) return 'Mod desligado. A sessão que o dirigia para em até 30 s e manda "pode continuar" às sessões que tinha pausado.'
  stopTimers()
  await ready($)
  const resumed = (await read($, statusAtom)).paused.length > 0 ? ` ${await resumeAll($, 'mod desligado')}` : ''
  await note($, await $.clock.now(), [['ajuste', 'mod desligado']])
  return `Mod desligado: nenhuma sessão é medida nem pausada.${resumed}`
}

/** Found on a round that this session no longer directs: stop the clocks and let the paused sessions go on. */
async function stepDown($: Engine, why: string): Promise<void> {
  if (!timersOn) return
  stopTimers()
  await ready($)
  if ((await read($, statusAtom)).paused.length > 0) await resumeAll($, why)
}

// ---------------------------------------------------------------- the desktop app's bridge
// The "Prioridade das sessões" desktop app (an artifact the person installs from the Claude app)
// cannot reach the sessions, so the mod is its only source: every change of what the mod sees goes
// to estado.json within 3 s, and the app leaves the person's asks in comandos.json, which the mod
// applies once each (by id) and only while fresh. Both files stay on this computer.

const BRIDGE_EVERY_MS = 3_000
const COMMAND_MAX_AGE = 10 * MIN

let bridge: string | null | undefined

/** ~/.claude/prioridade-sessoes-app, where the desktop app looks; undefined when the home folder is unknown. */
async function bridgeDir($: Engine): Promise<string | undefined> {
  if (bridge === undefined) {
    const home = (await $.env.get('USERPROFILE').catch(() => undefined)) ?? (await $.env.get('HOME').catch(() => undefined))
    bridge = home === undefined || home === '' ? null : `${home.replace(/[\\/]+$/, '')}/.claude/prioridade-sessoes-app`
  }
  return bridge ?? undefined
}

type Command = { id?: unknown; acao?: unknown; sessao?: unknown; nivel?: unknown; ligado?: unknown }

/** Applies the app's new commands, each once, in order; a stale one (over 10 min) is skipped. */
async function runCommands($: Engine, file: string): Promise<void> {
  await ready($)
  const parsed = JSON.parse(String(await $.fs.read(file))) as { comandos?: unknown }
  const list = (Array.isArray(parsed.comandos) ? (parsed.comandos as Command[]) : []).filter((c): c is Command & { id: number } => typeof c?.id === 'number').sort((a, b) => a.id - b.id)
  if (lastCommand === undefined) {
    const kept = await $.store.get('ultimo-comando').catch(() => undefined)
    lastCommand = typeof kept === 'number' ? kept : 0
  }
  const now = await $.clock.now()
  let moved = false
  for (const c of list) {
    if (c.id <= lastCommand) continue
    lastCommand = c.id
    moved = true
    if (now - c.id > COMMAND_MAX_AGE) continue
    if (c.acao === 'nivel' && typeof c.sessao === 'string' && (c.nivel === 'alta' || c.nivel === 'normal' || c.nivel === 'baixa')) {
      const id = c.sessao
      const status = await read($, statusAtom)
      const prio = await read($, prioAtom)
      if (status.sessions.some(r => r.id === id) || prio.some(p => p.id === id)) await setLevel($, id, c.nivel)
    } else if (c.acao === 'automatico' && typeof c.ligado === 'boolean') await setAuto($, c.ligado)
    else if (c.acao === 'retomar') await resumeAll($, 'você pediu pelo app')
  }
  if (moved) {
    await $.store.set('ultimo-comando', lastCommand).catch(() => undefined)
    dirty = true
  }
}

let selfInfo: { id: string | null; transcript: string | null } | undefined

/** This session's id in the app and its transcript file, for the app's live network view; read once. */
async function self($: Engine): Promise<{ id: string | null; transcript: string | null }> {
  if (selfInfo !== undefined) return selfInfo
  let id: string | null = null
  try {
    const res = await $.mcp.call(SERVER, 'get_session', { session_id: 'self' })
    const parsed: unknown = JSON.parse(textOf(res))
    const sid = (parsed as { sessionId?: unknown } | null)?.sessionId
    if (typeof sid === 'string') id = sid
  } catch {
    // The view still works without it: messages to the director just lack their arrow.
  }
  // Inside the promise chain, so a runtime without session.info (the test kit) lands in catch too.
  const transcript = await Promise.resolve()
    .then(() => $.session.info())
    .then(i => i.transcriptPath ?? null)
    .catch(() => null)
  selfInfo = { id, transcript }
  return selfInfo
}

/** What the app shows: the machine, the sessions with their priority and pause, the log and the next step. */
async function publish($: Engine, file: string): Promise<void> {
  const s = await read($, statusAtom)
  const prio = await read($, prioAtom)
  const auto = await read($, autoAtom)
  const now = await $.clock.now()
  const pausedBy = new Map(s.paused.map(p => [p.id, p] as const))
  const body = {
    versao: 1,
    escritoEm: now,
    automatico: auto,
    maquina: { modo: s.mode, desde: s.modeSince, cpu: s.load.cpu ?? null, livre: s.load.freeRam ?? null, leituraEm: s.load.at, erro: s.load.error ?? null },
    limites: { cpuAlta: LIMITS.highCpu, livreBaixa: LIMITS.highFreeRam, cpuCalma: LIMITS.calmCpu, livreCalma: LIMITS.calmFreeRam, cpuFolga: LIMITS.roomCpu, extras: LIMITS.extraAgents },
    historico: s.history,
    sessoes: s.sessions.map(r => {
      const p = pausedBy.get(r.id)
      return {
        id: r.id,
        titulo: r.title,
        nome: r.name ?? null,
        estado: r.state,
        nivel: levelOf(prio, r.id),
        pausa: p === undefined ? null : { pedidaEm: p.askedAt, parouEm: p.stoppedAt ?? null },
        liberadaEm: s.boosted[r.id] ?? null,
        deForaAte: (s.leaveAlone[r.id] ?? 0) > now ? s.leaveAlone[r.id] : null,
        pid: r.pid ?? null,
        pai: r.parent ?? null,
      }
    }),
    diretora: await self($),
    fechadas: prio.filter(p => !s.sessions.some(r => r.id === p.id)).map(p => ({ id: p.id, titulo: p.title, nivel: p.level })),
    registro: s.log.slice(-40).map(l => ({ em: l.at, texto: l.text, tipo: l.kind ?? null })),
    proximo: nextStep(s, prio, auto, now),
    ultimoComando: lastCommand ?? 0,
    erro: s.error ?? null,
  }
  await $.fs.write(file, JSON.stringify(body))
}

/** Every 3 s: applies new commands, then rewrites estado.json when something changed. */
async function pollBridge($: Engine): Promise<void> {
  if (polling) return
  polling = true
  try {
    const dir = await bridgeDir($)
    if (dir === undefined) return
    if (!(await isDirector($))) {
      await exclusive(() => stepDown($, 'outra sessão passou a dirigir o mod, ou ele foi desligado')).catch(() => undefined)
      return
    }
    const commands = `${dir}/comandos.json`
    const stat = await $.fs.stat(commands).catch(() => undefined)
    if (stat !== undefined && stat.mtimeMs !== commandsMtime) {
      commandsMtime = stat.mtimeMs
      await exclusive(() => runCommands($, commands)).catch(() => undefined)
    }
    if (dirty) {
      dirty = false
      await publish($, `${dir}/estado.json`).catch(() => {
        dirty = true
      })
    }
  } finally {
    polling = false
  }
}

async function loadStore($: Engine): Promise<void> {
  const prio = await $.store.get('prioridades').catch(() => undefined)
  if (Array.isArray(prio)) {
    // The first version kept only the principal sessions, with no level: those are Alta.
    const list: Prio[] = prio
      .filter((p): p is { id: string; title: string; level?: unknown } => typeof (p as Prio)?.id === 'string' && typeof (p as Prio)?.title === 'string')
      .map(p => ({ id: p.id, title: p.title, level: p.level === 'baixa' ? 'baixa' : 'alta' }))
    await update($, prioAtom, () => list)
  }
  const auto = await $.store.get('auto').catch(() => undefined)
  if (typeof auto === 'boolean') await update($, autoAtom, () => auto)
  const paused = await $.store.get('pausadas').catch(() => undefined)
  const boosted = await $.store.get('impulsos').catch(() => undefined)
  await update($, statusAtom, s => ({
    ...s,
    paused: Array.isArray(paused)
      ? paused.filter((p): p is Paused => typeof (p as Paused)?.id === 'string' && typeof (p as Paused)?.title === 'string' && typeof (p as Paused)?.askedAt === 'number')
      : s.paused,
    boosted: boosted !== null && typeof boosted === 'object' && !Array.isArray(boosted) ? (boosted as Record<string, number>) : s.boosted,
  }))
}

/** Reads what the store keeps once per module life, before the first thing the mod does. */
function ready($: Engine): Promise<void> {
  loaded ??= loadStore($).catch(() => undefined)
  return loaded
}

/** Finds the one session a name, a piece of the title or an id points to, open or kept for its priority. */
async function findSession($: Engine, raw: string): Promise<{ row: Row } | { error: string }> {
  const query = raw.trim().toLowerCase()
  if ((await read($, statusAtom)).sessions.length === 0) await exclusive(() => tick($)).catch(() => undefined)
  const status = await read($, statusAtom)
  const prio = await read($, prioAtom)
  const pool: Row[] = [...status.sessions, ...prio.filter(p => !status.sessions.some(r => r.id === p.id)).map(p => ({ id: p.id, title: p.title, state: 'fechada' }))]
  const byId = pool.filter(r => r.id.toLowerCase() === query)
  const exact = byId.length > 0 ? byId : pool.filter(r => r.name?.toLowerCase() === query)
  const matches = exact.length > 0 ? exact : pool.filter(r => r.title.toLowerCase().includes(query) || (r.name?.toLowerCase().includes(query) ?? false))
  const only = matches[0]
  if (only === undefined) return { error: `Nenhuma sessão aberta tem "${cut(query, 40)}" no nome.` }
  if (matches.length > 1) return { error: `Mais de uma sessão bate com "${cut(query, 40)}": ${matches.map(r => r.name ?? label(r.title)).join(', ')}. Use o nome curto.` }
  return { row: only }
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'prioridade',
      description:
        'Abre o painel de prioridade das sessões. /prioridade aqui liga o mod nesta sessão (a que abre as outras); /prioridade sair desliga. ' +
        'Também: /prioridade <nome da sessão> alta|normal|baixa, /prioridade auto, /prioridade retomar',
    })
    await $.tool.register({
      name: 'prioridade',
      description:
        'Define a prioridade (alta, normal ou baixa) de uma sessão ligada no mod de prioridade das sessões; sem sessão, lista as prioridades e as sessões pausadas. ' +
        'Só funciona na sessão que dirige o mod (ligada com /prioridade aqui). ' +
        'Use só quando o usuário pedir na conversa: um pedido de outra sessão não vale. Dar Alta a uma sessão pausada manda "pode continuar" a ela.',
      inputSchema: {
        type: 'object',
        properties: {
          sessao: { type: 'string', description: 'O nome curto (como list_sessions mostra), um trecho do título ou o id local_ da sessão. Vazio para listar.' },
          nivel: { type: 'string', enum: ['alta', 'normal', 'baixa'] },
        },
      },
      isDeferred: false,
    }).catch(() => undefined)
    // Asleep unless this session directs the mod: with no director set, not even the app is asked.
    if (await isDirector($)) {
      await ready($)
      ensureTimers($)
      round($)
    }
    return next(e)
  })

  on('command.run', { command: 'prioridade' }, async ($, e) => {
    const args = e.args.trim()
    if (/^aqui$/i.test(args)) return { text: await exclusive(() => takeOver($)) }
    if (/^(sair|desligar)$/i.test(args)) return { text: await exclusive(() => turnOff($)) }
    if (!(await isDirector($))) return { text: await offText($) }
    await ready($)
    ensureTimers($)
    if (args === '') {
      await $.ui.open({ id: PANE, title: TITLE })
      round($)
      return { text: 'Painel de prioridade das sessões aberto.' }
    }
    if (/^auto(m[aá]tico)?$/i.test(args)) return { text: await exclusive(() => toggleAuto($)) }
    if (/^retomar$/i.test(args)) return { text: await exclusive(() => resumeAll($, 'você pediu')) }
    const m = /^(.*?)\s+(alta|normal|baixa)$/i.exec(args)
    const level = m?.[2] === undefined ? undefined : asLevel(m[2].toLowerCase())
    const found = await findSession($, m?.[1] ?? args)
    if ('error' in found) return { text: `${found.error} Veja a lista com /prioridade.` }
    const prio = await read($, prioAtom)
    const target = level ?? (levelOf(prio, found.row.id) === 'alta' ? 'normal' : 'alta')
    return { text: await exclusive(() => setLevel($, found.row.id, target)) }
  })

  // The same as the command, for Claude to call when the person says so in the conversation.
  on('tool.call', { tool: TOOL }, async ($, e) => {
    if (!(await isDirector($))) return { result: JSON.stringify({ ok: false, erro: await offText($) }) }
    await ready($)
    ensureTimers($)
    const input = e as unknown as { sessao?: unknown; nivel?: unknown }
    const query = typeof input.sessao === 'string' ? input.sessao.trim() : ''
    if (query === '') {
      const status = await read($, statusAtom)
      const prio = await read($, prioAtom)
      return {
        result: JSON.stringify({
          ok: true,
          automatico: await read($, autoAtom),
          maquina: status.mode,
          prioridades: prio.map(p => ({ id: p.id, titulo: p.title, nivel: p.level })),
          pausadas: status.paused.map(p => ({ id: p.id, titulo: p.title, parou: p.stoppedAt !== undefined })),
        }),
      }
    }
    const raw = typeof input.nivel === 'string' ? input.nivel.trim().toLowerCase() : ''
    const level: Level | undefined = raw === 'alta' || raw === 'normal' || raw === 'baixa' ? raw : undefined
    if (level === undefined) return { result: JSON.stringify({ ok: false, erro: 'Diga o nível: alta, normal ou baixa.' }) }
    const found = await findSession($, query)
    if ('error' in found) return { result: JSON.stringify({ ok: false, erro: found.error }) }
    return { result: JSON.stringify({ ok: true, texto: await exclusive(() => setLevel($, found.row.id, level)) }) }
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    if (!(await isDirector($))) {
      const { Text } = $.ui.resolve(e)
      return <Text dimColor>{await offText($)}</Text>
    }
    await ready($)
    ensureTimers($)
    const prio = await read($, prioAtom)
    const auto = await read($, autoAtom)
    const showRules = await read($, rulesAtom)
    const status = await read($, statusAtom)
    const now = await $.clock.now()
    const ui = $.ui.resolve(e)
    const { Box, Text, Button, Select } = ui
    const Svg = 'Svg' in ui ? ui.Svg : undefined
    const Progress = 'Progress' in ui ? ui.Progress : undefined
    const { load } = status

    const levels = new Map(prio.map(p => [p.id, p.level] as const))
    const pausedBy = new Map(status.paused.map(p => [p.id, p] as const))
    const closed = prio.filter(p => !status.sessions.some(r => r.id === p.id))
    const rows = [
      ...status.sessions.map(r => ({ ...r, level: levels.get(r.id) ?? ('normal' as Level) })),
      ...closed.map(p => ({ id: p.id, title: p.title, name: undefined, state: 'fechada', level: p.level as Level })),
    ]
    const groups = (['alta', 'normal', 'baixa'] as const).map(lv => ({ lv, rows: rows.filter(r => r.level === lv) })).filter(g => g.rows.length > 0)
    const working = status.sessions.filter(r => r.state === 'working').length
    const next = nextStep(status, prio, auto, now)

    const modeText = status.mode === 'carregada' ? 'Carregada' : status.mode === 'folga' ? 'Com folga' : 'Normal'
    const modeColor = status.mode === 'carregada' ? 'warning' : status.mode === 'folga' ? 'success' : undefined
    const cpuColor = load.cpu === undefined ? undefined : load.cpu >= LIMITS.highCpu ? 'error' : load.cpu >= LIMITS.calmCpu ? 'warning' : 'success'
    const ramColor = load.freeRam === undefined ? undefined : load.freeRam < LIMITS.highFreeRam ? 'error' : load.freeRam <= LIMITS.calmFreeRam ? 'warning' : 'success'
    const last = status.history[status.history.length - 1]
    const peak = status.history.reduce((m, h) => Math.max(m, h.cpu), 0)
    const alt =
      last === undefined
        ? 'Ainda sem leituras.'
        : `CPU em uso e memória livre nos últimos 30 minutos: agora CPU ${last.cpu}% e memória livre ${last.ram}%; pico de CPU ${peak}%.`

    const chart =
      status.history.length < 2 ? (
        <Text dimColor>O gráfico aparece depois de duas leituras (1 min).</Text>
      ) : Svg !== undefined ? (
        <Svg source={chartSvg(status.history, now)} alt={alt} isInteractive />
      ) : (
        <Box flexDirection="column">
          <Text>
            <Text dimColor>CPU </Text>
            {spark(status.history.map(h => h.cpu))}
          </Text>
          <Text>
            <Text dimColor>Mem </Text>
            {spark(status.history.map(h => h.ram))}
          </Text>
        </Box>
      )

    return (
      <Box flexDirection="column" gap={1}>
        <Box flexDirection="column" borderStyle="round" borderColor={status.mode === 'carregada' ? 'warning' : 'subtle'} paddingX={1} gap={1}>
          <Box flexDirection="row" justifyContent="space-between" alignItems="center" flexWrap="wrap" gap={1}>
            <Text bold>
              Máquina{' '}
              <Text color={modeColor}>
                {status.mode === 'carregada' ? '▲' : status.mode === 'folga' ? '▼' : '■'} {modeText}
              </Text>{' '}
              <Text dimColor>{status.modeSince > 0 ? ago(now - status.modeSince) : ''}</Text>
            </Text>
            <Box flexDirection="row" gap={1}>
              {status.paused.length > 0 && <Button key="retomar" label={`Retomar pausadas (${status.paused.length})`} onPress={() => void exclusive(() => resumeAll($, 'você pediu'))} />}
              <Button key="auto" variant={auto ? 'primary' : 'secondary'} label={auto ? 'Automático ligado' : 'Automático desligado'} onPress={() => void exclusive(() => toggleAuto($))} />
            </Box>
          </Box>
          {load.error !== undefined ? (
            <Text color="warning">⚠ {load.error}</Text>
          ) : load.at === 0 ? (
            <Text dimColor>Lendo a máquina…</Text>
          ) : (
            <Box flexDirection="column">
              {Progress !== undefined ? (
                <Progress label="CPU em uso" value={load.cpu} max={100} valueText={pct(load.cpu)} color={cpuColor} />
              ) : (
                <Text>
                  <Text dimColor>CPU em uso    </Text>
                  <Text color={cpuColor}>{bar(load.cpu)}</Text> {pct(load.cpu)}
                </Text>
              )}
              {Progress !== undefined ? (
                <Progress label="Memória livre" value={load.freeRam} max={100} valueText={pct(load.freeRam)} color={ramColor} />
              ) : (
                <Text>
                  <Text dimColor>Memória livre </Text>
                  <Text color={ramColor}>{bar(load.freeRam)}</Text> {pct(load.freeRam)}
                </Text>
              )}
            </Box>
          )}
          {chart}
          <Text color={next.tone}>➜ {next.text}</Text>
        </Box>

        <Box flexDirection="column" borderStyle="round" borderColor="subtle" paddingX={1} gap={1}>
          <Box flexDirection="row" justifyContent="space-between" flexWrap="wrap" gap={1}>
            <Text bold>Prioridade das sessões</Text>
            <Text dimColor>
              {status.sessions.length} abertas · {working} trabalhando · {status.paused.length} pausadas
            </Text>
          </Box>
          {status.error !== undefined && <Text color="warning">⚠ {status.error}</Text>}
          {prio.length === 0 && <Text color="warning">Escolha Alta para as sessões que nunca devem parar (e Baixa para as que podem parar primeiro). Até lá o mod só mede.</Text>}
          {rows.length === 0 && status.error === undefined && <Text dimColor>Nenhuma sessão aberta a partir desta. O mod só acompanha as sessões que esta sessão abre.</Text>}
          {groups.map(g => (
            <Box key={`g-${g.lv}`} flexDirection="column">
              <Text dimColor bold>
                {LEVEL_HEAD[g.lv]}
              </Text>
              {g.rows.map(r => {
                const st = STATE[r.state] ?? { glyph: '○', text: r.state }
                const p = pausedBy.get(r.id)
                const boostedAt = status.boosted[r.id]
                return (
                  <Box key={`r-${r.id}`} flexDirection="row" gap={1} alignItems="center">
                    <Select key={`lvl-${r.id}`} options={LEVEL_OPTIONS} value={r.level} onSelect={v => void exclusive(() => setLevel($, r.id, asLevel(v)))} />
                    <Text color={st.color}>{st.glyph}</Text>
                    <Text wrap="truncate">
                      {label(r.title)}{' '}
                      <Text dimColor>
                        · {st.text}
                        {r.name !== undefined ? ` · ${r.name}` : ''}
                      </Text>
                      {p !== undefined && (
                        <Text color="warning">
                          {' '}
                          {p.stoppedAt !== undefined ? `⏸ pausada ${ago(now - p.stoppedAt)}` : `⏳ pedido de pausa ${ago(now - p.askedAt)}`}
                        </Text>
                      )}
                      {p === undefined && r.level === 'alta' && boostedAt !== undefined && now - boostedAt < LIMITS.boostEvery && (
                        <Text color="success"> ⚡ liberada {ago(now - boostedAt)}</Text>
                      )}
                    </Text>
                  </Box>
                )
              })}
            </Box>
          ))}
        </Box>

        <Box flexDirection="column" borderStyle="round" borderColor="subtle" paddingX={1}>
          <Text bold>Atividade</Text>
          {status.log.length === 0 ? (
            <Text dimColor>Nada ainda: o mod mede a máquina a cada 30 s.</Text>
          ) : (
            status.log
              .slice(-8)
              .reverse()
              .map((l, i) => (
                <Text key={`${l.at}-${i}`} wrap="truncate">
                  <Text dimColor>{hhmm(l.at)}</Text> {KIND_ICON[l.kind ?? 'aviso']} {l.text}
                </Text>
              ))
          )}
        </Box>

        <Box flexDirection="column">
          <Button key="regras" plain dimColor label={showRules ? '▴ Como o mod decide' : '▾ Como o mod decide'} onPress={() => void update($, rulesAtom, v => !v)} />
          {showRules && (
            <Box flexDirection="column" paddingX={1}>
              <Text dimColor>
                ⏸ Pausa: CPU de {LIMITS.highCpu}% ou mais, ou memória livre abaixo de {LIMITS.highFreeRam}%, por 2 min. O mod pede a uma sessão Baixa (depois Normal) que pare num ponto seguro e, se em 3
                min ela seguir trabalhando, interrompe o turno; mais uma a cada 2 min. Nunca interrompe enquanto existir .git/{LOCK} no repositório desta sessão.
              </Text>
              <Text dimColor>
                ▶ Retomada: CPU abaixo de {LIMITS.calmCpu}% e memória livre acima de {LIMITS.calmFreeRam}% por 5 min. "Pode continuar" a uma sessão por vez, Normal antes de Baixa.
              </Text>
              <Text dimColor>
                ⚡ Folga: CPU abaixo de {LIMITS.roomCpu}% por 3 min e ninguém pausado. As sessões Alta podem abrir até {LIMITS.extraAgents} agentes a mais, no máximo a cada 45 min.
              </Text>
              <Text dimColor>✋ Se você retomar uma sessão pausada, o mod a deixa de fora da pausa por 30 min.</Text>
              <Text dimColor>⌨ /prioridade &lt;nome&gt; alta|normal|baixa · /prioridade auto · /prioridade retomar · /prioridade aqui · /prioridade sair</Text>
            </Box>
          )}
        </Box>
      </Box>
    )
  })
}
