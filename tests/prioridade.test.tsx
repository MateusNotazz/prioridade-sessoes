import type { CommandRunInput, On } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'
import type { Engine, MockClock } from 'claude-code/testing'

const PANE = {
  plugin: 'prioridade-sessoes',
  component: 'Pane',
  requestId: 'prioridade',
  surface: 'desktop',
  props: { title: 'Prioridade das sessões', isFocused: false, bodyColumns: 100, placement: 'dock', scroll: { offset: 0, bodyRows: 60 }, view: {} },
} as const

const MIN = 60_000
const run = ($: Engine, args = '') => $.command.run({ command: 'prioridade', args } as CommandRunInput)
/** Every test of the working mod starts by making this session the one that directs it. */
const aqui = ($: Engine) => run($, 'aqui')

type Call = { tool: string; args: Record<string, unknown> }
type World = {
  calls: Call[]
  load: { cpu: number; free: number }
  states: Record<string, string>
  lock: boolean
  git: boolean
  samples: number
  clock: MockClock
  kept: Map<string, unknown>
  files: Map<string, { text: string; mtimeMs: number }>
  /** When set, list_sessions answers with this text instead of the four sessions. */
  listText?: string
}

const SESSIONS = [
  { id: 'local_site', title: 'Site: nova página inicial', name: 'site-home' },
  { id: 'local_api', title: 'Site: API de busca', name: 'site-api' },
  { id: 'local_docs', title: 'Docs: guia de instalação', name: 'docs-guia' },
  { id: 'local_testes', title: 'Testes de ponta a ponta', name: 'testes-e2e' },
]

/** The computer and the app beneath the mod: this session (local_dir), four linked sessions, a CPU the test sets. */
function world(on: On, entries: Record<string, unknown> = {}): World {
  const clock = mock.clock(on, { now: Date.UTC(2026, 11, 7, 13, 0) })
  mock.env(on, { USERPROFILE: 'C:\\Users\\teste' })
  const kept = new Map<string, unknown>(Object.entries(entries))
  on('store.get', ($, e) => ({ value: kept.get(e.key) }))
  on('store.set', ($, e) => {
    kept.set(e.key, e.value)
    return { value: undefined }
  })
  on('store.delete', ($, e) => {
    kept.delete(e.key)
    return { value: undefined }
  })
  const w: World = {
    calls: [],
    load: { cpu: 30, free: 50 },
    states: { local_site: 'working', local_api: 'working', local_docs: 'needs_input', local_testes: 'idle' },
    lock: false,
    git: true,
    samples: 0,
    clock,
    kept,
    files: new Map(),
  }
  const file = (path: string) => [...w.files.keys()].find(k => path.replace(/\\/g, '/').endsWith(k))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.toast', () => ({ value: undefined }))
  on('session.cwd', () => ({ value: 'C:\\repo' }))
  on('process.run', ($, e) => {
    const ok = (stdout: string) => ({ value: { exitCode: 0, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } })
    const fail = { value: { exitCode: 128, stdout: '', stderr: 'not a git repository', isStdoutTruncated: false, isStderrTruncated: false } }
    if (e.argv[0] === 'powershell') {
      w.samples += 1
      return ok(`${w.load.cpu};${w.load.free * 1000};100000\r\n`)
    }
    if (e.argv.includes('--git-common-dir')) return w.git ? ok('C:/repo/.git\n') : fail
    return { value: { exitCode: 1, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('fs.stat', ($, e) => {
    const f = file(e.path)
    if (f !== undefined) return { value: { kind: 'file' as const, size: 1, mtimeMs: w.files.get(f)?.mtimeMs ?? 0, isLink: false } }
    if (e.path.includes('prioridade-sessoes-app')) throw new Error('missing')
    if (w.lock && e.path.replace(/\\/g, '/').endsWith('.git/prioridade.lock')) return { value: { kind: 'file' as const, size: 40, mtimeMs: 1, isLink: false } }
    throw new Error('missing')
  })
  on('fs.read', ($, e) => {
    const f = file(e.path)
    if (f === undefined) throw new Error('missing')
    return { value: w.files.get(f)?.text ?? '' }
  })
  on('fs.write', ($, e) => {
    const name = e.path.replace(/\\/g, '/').split('/').slice(-2).join('/')
    w.files.set(name, { text: e.text, mtimeMs: (w.files.get(name)?.mtimeMs ?? 0) + 1 })
    return { value: undefined }
  })
  on('mcp.call', ($, e) => {
    w.calls.push({ tool: e.tool, args: e.args })
    if (e.tool === 'get_session') return { value: { isError: false, content: [{ type: 'text' as const, text: JSON.stringify({ sessionId: 'local_dir' }) }] } }
    if (e.tool === 'list_sessions') {
      if (w.listText !== undefined) return { value: { isError: false, content: [{ type: 'text' as const, text: w.listText }] } }
      const rows: Record<string, unknown>[] = SESSIONS.map((s, i) => ({ sessionId: s.id, title: s.title, name: s.name, state: w.states[s.id], live: true, isArchived: false, pid: 100 + i }))
      rows.push({ sessionId: 'local_btw', title: 'btw: conversa paralela', name: 'btw', state: 'working', live: true, isArchived: false, sideChat: true })
      return { value: { isError: false, content: [{ type: 'text' as const, text: JSON.stringify(rows) }] } }
    }
    return { value: { isError: false, content: [{ type: 'text' as const, text: 'delivered (delivery: delivered; message_id: m1)' }] } }
  })
  return w
}

const sent = (w: World, tool: string) => w.calls.filter(c => c.tool === tool)
const to = (w: World, tool: string, id: string) => sent(w, tool).filter(c => c.args.session_id === id)
const resumes = (w: World, id: string) => to(w, 'send_message', id).filter(c => String(c.args.message).startsWith('Mod de prioridade: pode continuar'))
const levelsIn = (w: World) => (w.kept.get('prioridades') as { id: string; level: string }[]).map(p => `${p.id}=${p.level}`)

const TOOL = 'mcp__prioridade-sessoes__prioridade'
const answer = (r: { result?: unknown }) => JSON.parse(String(r.result)) as { ok: boolean; texto?: string; erro?: string; prioridades?: { id: string; nivel: string }[] }

test('dormente por padrão: sem /prioridade aqui, o mod não mede, não lista, não pergunta ao app e não grava nada', async ($, on) => {
  const w = world(on)
  expect((await run($)).text).toContain('/prioridade aqui')
  expect((await run($, 'site-api baixa')).text).toContain('/prioridade aqui')
  await w.clock.advance(5 * MIN)
  expect(w.samples).toBe(0)
  expect(w.calls).toHaveLength(0)
  expect(w.files.size).toBe(0)
  const tool = answer(await $.tool.call({ tool: TOOL, sessao: 'local_api', nivel: 'alta' }))
  expect(tool.ok).toBe(false)
  expect(tool.erro).toContain('/prioridade aqui')
  expect(w.kept.has('prioridades')).toBe(false)
  const ui = await $.ui.mount(PANE)
  expect(await ui.find({ type: 'Text', text: /\/prioridade aqui/ })).toBeDefined()
  expect(await ui.find({ type: 'Select' })).toBeUndefined()
  await ui.unmount()
})

test('aqui liga; outra sessão que assume faz esta parar e retomar as pausadas; sair desliga', async ($, on) => {
  const w = world(on, { pausadas: [{ id: 'local_testes', title: 'Testes de ponta a ponta', askedAt: 1, stoppedAt: 2 }] })
  expect((await aqui($)).text).toContain('Mod ligado')
  expect(w.kept.get('diretora')).toBe('local_dir')
  await w.clock.advance(1 * MIN)
  expect(w.samples).toBeGreaterThan(0)
  expect(sent(w, 'list_sessions').length).toBeGreaterThan(0)
  expect(w.files.has('prioridade-sessoes-app/estado.json')).toBe(true)
  expect(resumes(w, 'local_testes')).toHaveLength(0)

  // Another session takes over: this one notices on its next poll, lets the paused one go on and stops.
  w.kept.set('diretora', 'local_outra')
  await w.clock.advance(4_000)
  expect(resumes(w, 'local_testes')).toHaveLength(1)
  const samples = w.samples
  const lists = sent(w, 'list_sessions').length
  await w.clock.advance(5 * MIN)
  expect(w.samples).toBe(samples)
  expect(sent(w, 'list_sessions')).toHaveLength(lists)
  expect((await run($)).text).toContain('ligado em outra sessão')

  // Taken back, then turned off.
  expect((await aqui($)).text).toContain('passou a dirigir')
  expect(w.kept.get('diretora')).toBe('local_dir')
  await w.clock.advance(1 * MIN)
  expect(w.samples).toBeGreaterThan(samples)
  expect((await run($, 'sair')).text).toContain('Mod desligado')
  expect(w.kept.has('diretora')).toBe(false)
  const after = w.samples
  await w.clock.advance(5 * MIN)
  expect(w.samples).toBe(after)
  expect((await run($, 'sair')).text).toContain('já está desligado')
})

test('o painel mostra a máquina, o gráfico e um seletor de prioridade por sessão', async ($, on) => {
  const w = world(on)
  await aqui($)
  await run($)
  await w.clock.advance(1 * MIN)

  const ui = await $.ui.mount(PANE)
  expect((await ui.find({ type: 'Text', text: /^CPU em uso/ }))?.text).toContain('30%')
  expect((await ui.find({ type: 'Svg' }))?.props.alt).toContain('agora CPU 30% e memória livre 50%')
  expect(String((await ui.find({ type: 'Svg' }))?.props.source)).toContain('CPU ≥ 85%: pausa')
  expect(await ui.findAll({ type: 'Select' })).toHaveLength(4)
  expect(await ui.find({ type: 'Text', text: /btw/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /Até lá o mod só mede/ })).toBeDefined()

  await ui.select({ key: 'lvl-local_site', value: 'alta' })
  await ui.select({ key: 'lvl-local_testes', value: 'baixa' })
  await w.clock.settle()
  expect(levelsIn(w)).toEqual(['local_site=alta', 'local_testes=baixa'])
  expect((await ui.find({ type: 'Select', key: 'lvl-local_site' }))?.props.value).toBe('alta')
  expect(await ui.find({ type: 'Text', text: /^ALTA/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^BAIXA/ })).toBeDefined()
  await ui.unmount()
})

test('o comando define a prioridade pelo nome curto, e sem nível alterna entre Alta e Normal', async ($, on) => {
  const w = world(on)
  await aqui($)
  expect((await run($, 'site-api baixa')).text).toBe('Site: API de busca agora tem prioridade Baixa.')
  expect((await run($, 'home')).text).toBe('Site: nova página inicial agora tem prioridade Alta.')
  expect(levelsIn(w)).toEqual(['local_api=baixa', 'local_site=alta'])
  expect((await run($, 'site-home')).text).toBe('Site: nova página inicial agora tem prioridade Normal.')
  expect(levelsIn(w)).toEqual(['local_api=baixa'])
  expect((await run($, 'site')).text).toContain('Mais de uma sessão')
})

test('a ferramenta define a prioridade pelo id ou pelo nome curto, recusa nível inválido e lista sem sessão', async ($, on) => {
  const w = world(on)
  await aqui($)
  expect(answer(await $.tool.call({ tool: TOOL, sessao: 'local_docs', nivel: 'alta' })).texto).toBe('Docs: guia de instalação agora tem prioridade Alta.')
  expect(answer(await $.tool.call({ tool: TOOL, sessao: 'site-api', nivel: 'baixa' })).texto).toBe('Site: API de busca agora tem prioridade Baixa.')
  expect(levelsIn(w)).toEqual(['local_docs=alta', 'local_api=baixa'])
  const bad = answer(await $.tool.call({ tool: TOOL, sessao: 'local_docs', nivel: 'urgente' }))
  expect(bad.ok).toBe(false)
  expect(levelsIn(w)).toEqual(['local_docs=alta', 'local_api=baixa'])
  expect(answer(await $.tool.call({ tool: TOOL, sessao: 'site', nivel: 'alta' })).erro).toContain('Mais de uma sessão')
  expect(answer(await $.tool.call({ tool: TOOL })).prioridades?.map(p => `${p.id}=${p.nivel}`)).toEqual(['local_docs=alta', 'local_api=baixa'])
})

test('a ponte do app: o mod grava o estado e aplica cada comando uma vez, e só os recentes', async ($, on) => {
  const w = world(on)
  await aqui($)
  await run($, 'site-api alta')
  await w.clock.advance(1 * MIN)
  const estado = () => JSON.parse(w.files.get('prioridade-sessoes-app/estado.json')?.text ?? '{}') as { automatico: boolean; maquina: { cpu: number }; sessoes: { id: string; nivel: string }[]; ultimoComando: number }
  expect(estado().maquina.cpu).toBe(30)
  expect(estado().sessoes.find(r => r.id === 'local_api')?.nivel).toBe('alta')

  const now = Date.UTC(2026, 11, 7, 13, 1)
  const leave = (comandos: unknown[], mtimeMs: number) => w.files.set('prioridade-sessoes-app/comandos.json', { text: JSON.stringify({ comandos }), mtimeMs })
  leave([
    { id: now - 20 * MIN, acao: 'nivel', sessao: 'local_testes', nivel: 'baixa' },
    { id: now + 1, acao: 'nivel', sessao: 'local_docs', nivel: 'alta' },
    { id: now + 2, acao: 'nivel', sessao: 'local_desconhecida', nivel: 'alta' },
    { id: now + 3, acao: 'automatico', ligado: false },
  ], 10)
  await w.clock.advance(4_000)
  expect(levelsIn(w)).toEqual(['local_api=alta', 'local_docs=alta'])
  expect(estado().automatico).toBe(false)
  expect(estado().ultimoComando).toBe(now + 3)

  // The same file again, touched: nothing is applied twice.
  await run($, 'docs-guia normal')
  leave([{ id: now + 1, acao: 'nivel', sessao: 'local_docs', nivel: 'alta' }], 11)
  await w.clock.advance(4_000)
  expect(levelsIn(w)).toEqual(['local_api=alta'])
})

test('a lista da primeira versão (só as principais, sem nível) vira prioridade Alta', async ($, on) => {
  const w = world(on, { prioridades: [{ id: 'local_site', title: 'Site: nova página inicial' }] })
  await aqui($)
  await run($)
  await w.clock.settle()
  const ui = await $.ui.mount(PANE)
  expect((await ui.find({ type: 'Select', key: 'lvl-local_site' }))?.props.value).toBe('alta')
  await ui.unmount()
})

test('sem nenhuma prioridade definida, a máquina carregada não pausa ninguém', async ($, on) => {
  const w = world(on)
  w.load = { cpu: 97, free: 40 }
  await aqui($)
  await w.clock.advance(6 * MIN)
  expect(sent(w, 'send_message')).toHaveLength(0)
  expect(sent(w, 'stop_session')).toHaveLength(0)
})

test('carregada: pausa a Baixa antes da Normal, interrompe 3 min depois, e na folga a Normal volta primeiro', async ($, on) => {
  const w = world(on, {
    prioridades: [
      { id: 'local_site', title: 'Site: nova página inicial', level: 'alta' },
      { id: 'local_testes', title: 'Testes de ponta a ponta', level: 'baixa' },
    ],
  })
  w.states.local_testes = 'working'
  w.load = { cpu: 92, free: 40 }
  await aqui($)
  await w.clock.advance(1 * MIN)
  expect(sent(w, 'send_message')).toHaveLength(0)

  await w.clock.advance(1.5 * MIN)
  expect(sent(w, 'send_message').map(c => c.args.session_id)).toEqual(['local_testes']) // Baixa first; never Alta, never the one waiting on you

  await w.clock.advance(2 * MIN)
  expect(sent(w, 'send_message').map(c => c.args.session_id)).toEqual(['local_testes', 'local_api'])
  expect(String(sent(w, 'send_message')[1]?.args.message)).toContain('Pare no próximo ponto seguro')

  // Both still working 3 min after their ask: the mod stops their turns (no lock).
  w.load = { cpu: 70, free: 40 }
  await w.clock.advance(2 * MIN)
  expect(to(w, 'stop_session', 'local_testes')).toHaveLength(1)
  expect(to(w, 'stop_session', 'local_site')).toHaveLength(0)
  w.states.local_testes = 'idle'
  await w.clock.advance(2 * MIN)
  expect(to(w, 'stop_session', 'local_api')).toHaveLength(1)
  w.states.local_api = 'idle'

  // Calm for 5 min: the Normal one comes back first, the Baixa one 5 min later.
  w.load = { cpu: 20, free: 45 }
  await w.clock.advance(5.5 * MIN)
  expect(resumes(w, 'local_api')).toHaveLength(1)
  expect(resumes(w, 'local_testes')).toHaveLength(0)
  await w.clock.advance(5 * MIN)
  expect(resumes(w, 'local_testes')).toHaveLength(1)
  expect(w.kept.get('pausadas')).toEqual([])

  const ui = await $.ui.mount(PANE)
  expect(await ui.find({ type: 'Text', text: /mandei "pode continuar" a Testes/ })).toBeDefined()
  await ui.unmount()
})

test('com a trava .git/prioridade.lock, o mod só pede: não interrompe', async ($, on) => {
  const w = world(on, { prioridades: [{ id: 'local_site', title: 'Site: nova página inicial', level: 'alta' }] })
  w.load = { cpu: 95, free: 40 }
  w.lock = true
  await aqui($)
  await w.clock.advance(2.5 * MIN)
  expect(to(w, 'send_message', 'local_api')).toHaveLength(1)
  w.load = { cpu: 70, free: 40 }
  await w.clock.advance(6 * MIN)
  expect(sent(w, 'stop_session')).toHaveLength(0)
  const ui = await $.ui.mount(PANE)
  expect(await ui.find({ type: 'Text', text: /a trava \.git\/prioridade\.lock existe/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /pedido de pausa/ })).toBeDefined()
  await ui.unmount()
})

test('fora de um repositório git não há trava: a sessão que não para é interrompida', async ($, on) => {
  const w = world(on, { prioridades: [{ id: 'local_site', title: 'Site: nova página inicial', level: 'alta' }] })
  w.load = { cpu: 95, free: 40 }
  w.git = false
  await aqui($)
  await w.clock.advance(2.5 * MIN)
  expect(to(w, 'send_message', 'local_api')).toHaveLength(1)
  w.load = { cpu: 70, free: 40 }
  await w.clock.advance(4 * MIN)
  expect(to(w, 'stop_session', 'local_api')).toHaveLength(1)
})

// 53 simulated minutes, a round each 30 s: with the computer busy it passes the default 5 s.
test('com folga, libera mais agentes às sessões Alta que trabalham, uma vez a cada 45 min', { timeoutMs: 15_000 }, async ($, on) => {
  const w = world(on, { prioridades: [{ id: 'local_site', title: 'Site: nova página inicial', level: 'alta' }] })
  w.load = { cpu: 20, free: 60 }
  await aqui($)
  await w.clock.advance(3.5 * MIN)
  const boost = to(w, 'send_message', 'local_site')
  expect(boost).toHaveLength(1)
  expect(String(boost[0]?.args.message)).toContain('até 2 agentes a mais')
  expect(to(w, 'send_message', 'local_api')).toHaveLength(0)
  await w.clock.advance(20 * MIN)
  expect(to(w, 'send_message', 'local_site')).toHaveLength(1)
  const ui = await $.ui.mount(PANE)
  expect(await ui.find({ type: 'Text', text: /liberada há/ })).toBeDefined()
  await ui.unmount()
  await w.clock.advance(30 * MIN)
  expect(to(w, 'send_message', 'local_site')).toHaveLength(2)
})

test('dar Alta a uma sessão pausada a retoma, e desligar o automático retoma as outras', async ($, on) => {
  const w = world(on, {
    prioridades: [{ id: 'local_site', title: 'Site: nova página inicial', level: 'alta' }],
    pausadas: [
      { id: 'local_api', title: 'Site: API de busca', askedAt: 1, stoppedAt: 2 },
      { id: 'local_testes', title: 'Testes de ponta a ponta', askedAt: 1, stoppedAt: 2 },
    ],
  })
  w.states.local_api = 'idle'
  await aqui($)
  await w.clock.settle()
  expect((await run($, 'site-api alta')).text).toContain('prioridade Alta')
  expect(resumes(w, 'local_api')).toHaveLength(1)
  const text = await run($, 'auto')
  expect(text.text).toContain('Automático desligado')
  expect(resumes(w, 'local_testes')).toHaveLength(1)
  expect(w.kept.get('pausadas')).toEqual([])
  expect(w.kept.get('auto')).toBe(false)
})

test('sem nenhuma sessão aberta por esta, a lista vazia não vira erro; uma resposta JSON estranha continua sendo erro', async ($, on) => {
  const w = world(on)
  const estado = () => JSON.parse(w.files.get('prioridade-sessoes-app/estado.json')?.text ?? '{}') as { erro?: string | null; sessoes?: unknown[] }
  for (const empty of ['', 'No linked sessions.']) {
    w.listText = empty
    await aqui($)
    await w.clock.advance(1 * MIN)
    expect(estado().erro).toBeNull()
    expect(estado().sessoes).toEqual([])
    const ui = await $.ui.mount(PANE)
    expect(await ui.find({ type: 'Text', text: /só acompanha as sessões que esta sessão abre/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /formato que o mod não lê/ })).toBeUndefined()
    await ui.unmount()
  }
  w.listText = '{"sessions":[]}'
  await w.clock.advance(1 * MIN)
  expect(estado().erro).toContain('formato que o mod não lê')
})
