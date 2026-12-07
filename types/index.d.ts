/** One reading of the machine: CPU in use and memory free, in percent. */
export type Load = { cpu?: number; freeRam?: number; at: number; error?: string }

/** A linked session as the app lists it, reduced to what the pane shows. */
export type Row = {
  id: string
  title: string
  name?: string
  state: string
  /** The session's Claude Code process, so the app can find its transcript for the live network view. */
  pid?: number
  /** The session that started it. */
  parent?: string
}

/** The priority the person gives a session; a session with none is `normal`. */
export type Level = 'alta' | 'normal' | 'baixa'

/** A session the person gave a priority other than normal; the title is kept to show it while it is closed. */
export type Prio = { id: string; title: string; level: 'alta' | 'baixa' }

/** A session the mod asked to pause: when it asked, and when the session stopped (by itself or by the mod). */
export type Paused = {
  id: string
  title: string
  askedAt: number
  stoppedAt?: number
  /** When the mod last tried to interrupt it, so a refusal is not retried every round. */
  stopTriedAt?: number
  /** When the mod noted it would not interrupt while `.git/prioridade.lock` exists, so the note is written once. */
  lockNotedAt?: number
}

/** What a line of the activity log is about, for its icon. */
export type LogKind = 'pausa' | 'interrupcao' | 'retomada' | 'folga' | 'ajuste' | 'aviso'

/** What the mod sees and did, for the pane. */
export type Status = {
  load: Load
  /** The last 30 minutes of readings, oldest first, for the chart. */
  history: { at: number; cpu: number; ram: number }[]
  mode: 'normal' | 'carregada' | 'folga'
  /** Since when the current mode holds, for the "há N min" in the pane. */
  modeSince: number
  /** Since when the machine is loaded, calm (resume) or roomy (boost), each absent while it is not. */
  since: { high?: number; calm?: number; room?: number }
  lastPauseAt: number
  lastResumeAt: number
  /** Sessions the person resumed by hand, left out of the pause until then. */
  leaveAlone: Record<string, number>
  /** When each principal session was last told it may open more agents. */
  boosted: Record<string, number>
  sessions: Row[]
  paused: Paused[]
  log: { at: number; text: string; kind?: LogKind }[]
  /** Why the session list could not be read, when it could not. */
  error?: string
}

declare module 'claude-code' {
  interface PluginState {
    'prioridade-sessoes': {
      prio: Shaped<Prio[]>
      auto: Shaped<boolean>
      status: Shaped<Status>
      /** Whether the pane shows how the mod decides. */
      rules: Shaped<boolean>
    }
  }
}
