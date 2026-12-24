// @ts-nocheck -- the browser bundle is plain JavaScript; only its pure helpers and service are exercised here.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

const T0 = 1_800_000_000_000
const SESSION = 'session-history'

let factory

beforeAll(async () => {
  globalThis.window = {
    __ModuleLoader__: {
      load(definition) { factory = definition.factory },
    },
  }
  await import('../client.js')
})

afterAll(() => {
  delete globalThis.window
})

function flush() {
  return new Promise(resolve => setTimeout(resolve, 0))
}

/** One appended user message event. */
function userEvent(seq, text, source = { kind: 'user' }) {
  return {
    type: 'user/message',
    seq,
    time: T0 + seq,
    surfaceOp: 'append',
    data: { id: `user-${seq}`, role: 'user', content: [{ type: 'text', text }], source },
  }
}

/** One appended assistant message event. */
function assistantEvent(seq, text, turn = 1, step = 1) {
  return {
    type: 'assistant/message',
    seq,
    time: T0 + seq,
    surfaceOp: 'append',
    data: {
      turn,
      step,
      message: {
        role: 'assistant',
        content: [{ type: 'text', text }],
        source: { provider: 'test-provider', model: 'test-model' },
      },
    },
  }
}

/** One appended tool result event. */
function toolResultEvent(seq, callId, turn = 1, step = 1) {
  return {
    type: 'tool/result',
    seq,
    time: T0 + seq,
    surfaceOp: 'append',
    data: {
      turn,
      step,
      message: { role: 'tool', source: { kind: 'tool', callId }, toolCallId: callId, content: [{ type: 'text', text: 'tool ok' }], isError: false },
    },
  }
}

/** One compaction checkpoint user message replacing an inclusive surface span. */
function checkpointEvent(seq, startSeq, endSeq, shadowed, compactionId = 'compaction-1', commandId) {
  return {
    type: 'user/message',
    seq,
    time: T0 + seq,
    surfaceOp: { op: 'replace', startSeq, endSeq },
    ...(shadowed === undefined ? {} : { sourceEventSeqs: shadowed }),
    data: {
      id: `checkpoint-${seq}`,
      role: 'user',
      content: [{ type: 'text', text: 'summary' }],
      source: {
        kind: 'compact-checkpoint',
        compactionId,
        ...(commandId === undefined ? {} : { sourceCommandId: commandId }),
      },
    },
  }
}

/** Event sequence with two compacted turns and one retained turn. */
function compactionLog() {
  return [
    { type: 'turn/start', seq: 0, time: T0, data: { turn: 1 } },
    userEvent(1, 'first prompt'),
    assistantEvent(2, 'first answer'),
    { type: 'turn/end', seq: 3, time: T0 + 3, data: { turn: 1 } },
    { type: 'turn/start', seq: 4, time: T0 + 4, data: { turn: 2 } },
    userEvent(5, 'second prompt'),
    assistantEvent(6, 'second answer'),
    { type: 'turn/end', seq: 7, time: T0 + 7, data: { turn: 2 } },
    checkpointEvent(8, 1, 6, [1, 2, 5, 6]),
    { type: 'turn/start', seq: 9, time: T0 + 9, data: { turn: 3 } },
    userEvent(10, 'third prompt'),
    assistantEvent(11, 'third answer'),
    { type: 'turn/end', seq: 12, time: T0 + 12, data: { turn: 3 } },
  ]
}

/** Fake Session event feed shared with the native window shape. */
function createSession(id, entries, outline = []) {
  let windowEntries = entries.map(event => ({ type: 'event', event }))
  let hasMore = false
  let revision = 0
  let change = { kind: 'replace', entries: windowEntries }
  const windowListeners = new Set()
  const eventSource = {
    getSnapshot: () => ({ revision, entries: windowEntries, hasMore, change }),
    subscribe(listener) {
      windowListeners.add(listener)
      return () => { windowListeners.delete(listener) }
    },
  }
  const rawOutline = {
    getSnapshot: () => outline,
    subscribe: () => () => {},
  }
  const binding = {
    sessionId: id,
    eventSource,
    session: { projections: { faceOf: key => key === 'turnOutline' ? rawOutline : { getSnapshot: () => undefined, subscribe: () => () => {} } } },
  }
  return {
    binding,
    rawOutline,
    setOutline(next) { outline = next },
    setHasMore(next) { hasMore = next },
    push(nextEntries, kind = 'replace') {
      windowEntries = nextEntries.map(event => ({ type: 'event', event }))
      revision += 1
      change = { kind, entries: windowEntries }
      for (const listener of [...windowListeners]) listener()
    },
  }
}

/** Fake conversation registry with foreign Definitions and the live route table. */
function createRegistry() {
  const definitions = new Map()
  return {
    definitions,
    entries: () => [...definitions.values()],
    forEvent: () => new Set([...definitions.values()].map(definition => ({ definition, match: definition.match }))),
    register(definition) {
      if (definitions.has(definition.kind)) throw new Error(`duplicate "${definition.kind}"`)
      definitions.set(definition.kind, definition)
      return () => { if (definitions.get(definition.kind) === definition) definitions.delete(definition.kind) }
    },
    add(definition) {
      definitions.set(definition.kind, definition)
      return () => { definitions.delete(definition.kind) }
    },
  }
}

function createHarness(log = compactionLog()) {
  const registry = createRegistry()
  const session = createSession(SESSION, log, [
    { turn: 1, seq: 0, prompt: 'first', response: 'r' },
    { turn: 3, seq: 9, prompt: 'third', response: 'r' },
  ])
  const bindings = new Map([[SESSION, session.binding]])
  const listListeners = new Set()
  const sessions = Object.create({ binding: id => bindings.get(id) })
  sessions.list = {
    getSnapshot: () => ({ byId: Object.fromEntries([...bindings.keys()].map(id => [id, { retainedBy: { test: 1 } }])) }),
    subscribe(listener) { listListeners.add(listener); return () => { listListeners.delete(listener) } },
  }
  const slots = []
  const ctx = {
    provide(name, value) { ctx[name] = value; return () => { delete ctx[name] } },
    effect(body) { const cleanup = body(); return () => { cleanup?.() } },
    sessions,
    uiConversation: { events: registry },
    slots: {
      inject(name, callback) { callback(); return () => {} },
      register(definition, component) { slots.push({ definition, component }); return () => {} },
    },
  }
  const mod = factory(() => reactStub)
  mod.apply(ctx)
  return { ctx, mod, slots, service: ctx.gooftokenUi, registry, session, sessions, bindings, setListed(ids) {
    for (const id of ids) if (!bindings.has(id)) throw new Error('missing binding')
    for (const listener of [...listListeners]) listener()
  } }
}

function matchOf(harness, seq, target = 'chat', events = undefined) {
  const definition = harness.registry.definitions.get(`gooftoken-ui-${target}`)
  if (definition === undefined) return null
  const event = (events ?? harness.session.binding.eventSource.getSnapshot().entries)
    .map(entry => entry.event).find(candidate => candidate.seq === seq)
  if (event === undefined) return undefined
  return definition.match(event)
}

function nodeOf(harness, seq, target = 'chat') {
  const definition = harness.registry.definitions.get(`gooftoken-ui-${target}`)
  const event = harness.session.binding.eventSource.getSnapshot().entries
    .map(entry => entry.event).find(candidate => candidate.seq === seq)
  const match = definition.match(event)
  if (match === null) return null
  const state = definition.start(undefined, { event, role: match.role, location: { kind: 'session' } })
  return definition.buildViewNode({ key: match.id, id: match.id, state })
}

describe('surface fold', () => {
  it('replaces an inclusive span in surface order', () => {
    const events = [userEvent(0, 'a'), userEvent(1, 'b'), assistantEvent(2, 'c'), checkpointEvent(3, 0, 1)]
    const fold = loadModule().__test.foldSurface(events)
    expect(fold.surface.map(node => node.seq)).toEqual([3, 2])
    expect(fold.shadowed.map(node => node.seq)).toEqual([0, 1])
  })

  it('claims a span cut by the loaded window head', () => {
    const fold = loadModule().__test.foldSurface([userEvent(10, 'a'), assistantEvent(11, 'b'), checkpointEvent(12, 9, 11)])
    expect(fold.surface.map(node => node.seq)).toEqual([12])
    expect(fold.shadowed.map(node => node.seq)).toEqual([10, 11])
    expect(fold.headCut).toBe(true)
  })

  it('resolves a replace chain whose first start is outside the loaded window', () => {
    const fold = loadModule().__test.foldSurface([
      userEvent(10, 'a'),
      assistantEvent(11, 'b'),
      checkpointEvent(12, 1, 11, [10, 11], 'c1'),
      assistantEvent(13, 'c'),
      checkpointEvent(15, 12, 13, [12, 13], 'c2'),
    ])
    expect(fold.surface.map(node => node.seq)).toEqual([15])
    expect(fold.shadowed.map(node => node.seq)).toEqual([10, 11, 12, 13])
  })
})

describe('claim computation', () => {
  it('claims shadowed rows, paired tool calls and emptied turn chrome', () => {
    const events = [
      { type: 'turn/start', seq: 0, time: T0, data: { turn: 1 } },
      userEvent(1, 'prompt'),
      assistantEvent(2, 'answer'),
      { type: 'step/start', seq: 3, time: T0 + 3, data: { turn: 1, step: 1 } },
      { type: 'tool/call', seq: 4, time: T0 + 4, data: { turn: 1, step: 1, callId: 'call-1', name: 'demo', arguments: '{}' } },
      toolResultEvent(5, 'call-1'),
      { type: 'turn/end', seq: 6, time: T0 + 6, data: { turn: 1 } },
      checkpointEvent(7, 1, 5),
    ]
    const fold = loadModule().__test.foldSurface(events)
    const turns = loadModule().__test.attributeTurns(events)
    const claims = loadModule().__test.computeClaims({ events, fold, turns, isForeign: () => false })
    expect([...claims].sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5, 6])
  })

  it('keeps a shadowed row another plugin claims', () => {
    const events = [userEvent(1, 'prompt'), assistantEvent(2, 'answer'), checkpointEvent(3, 1, 2)]
    const fold = loadModule().__test.foldSurface(events)
    const turns = loadModule().__test.attributeTurns(events)
    const claims = loadModule().__test.computeClaims({ events, fold, turns, isForeign: event => event.seq === 1 })
    expect([...claims]).toEqual([2])
  })

  it('claims a settled compaction and keeps its checkpoint card', () => {
    const events = [
      userEvent(1, 'prompt'),
      assistantEvent(2, 'answer'),
      { type: 'compaction/start', seq: 3, time: T0 + 3, data: { compactionId: 'c1' } },
      { type: 'compaction/summary', seq: 4, time: T0 + 4, data: { compactionId: 'c1', summary: [{ type: 'text', text: 'summary' }] } },
      checkpointEvent(5, 1, 2, [1, 2], 'c1'),
      { type: 'compaction/end', seq: 6, time: T0 + 6, data: { compactionId: 'c1' } },
    ]
    const fold = loadModule().__test.foldSurface(events)
    const turns = loadModule().__test.attributeTurns(events)
    const claims = loadModule().__test.computeClaims({ events, fold, turns, isForeign: () => false })
    expect([...claims].sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 6])
    expect(claims.has(5)).toBe(false)
  })

  it('leaves a running compaction visible', () => {
    const events = [
      userEvent(1, 'prompt'),
      { type: 'compaction/start', seq: 2, time: T0 + 2, data: { compactionId: 'c1' } },
      { type: 'compaction/summary', seq: 3, time: T0 + 3, data: { compactionId: 'c1', summary: [{ type: 'text', text: 'summary' }] } },
    ]
    const fold = loadModule().__test.foldSurface(events)
    const turns = loadModule().__test.attributeTurns(events)
    const claims = loadModule().__test.computeClaims({ events, fold, turns, isForeign: () => false })
    expect([...claims]).toEqual([])
  })

  it('claims a settled compaction whose checkpoint a newer one shadowed', () => {
    const events = [
      userEvent(1, 'prompt'),
      { type: 'compaction/start', seq: 2, time: T0 + 2, data: { compactionId: 'c1' } },
      { type: 'compaction/summary', seq: 3, time: T0 + 3, data: { compactionId: 'c1', summary: [{ type: 'text', text: 'summary' }] } },
      checkpointEvent(4, 1, 1, [1], 'c1'),
      { type: 'compaction/end', seq: 5, time: T0 + 5, data: { compactionId: 'c1' } },
      userEvent(6, 'after'),
      { type: 'compaction/start', seq: 7, time: T0 + 7, data: { compactionId: 'c2' } },
      { type: 'compaction/summary', seq: 8, time: T0 + 8, data: { compactionId: 'c2', summary: [{ type: 'text', text: 'summary' }] } },
      checkpointEvent(9, 4, 6, [4, 6], 'c2'),
      { type: 'compaction/end', seq: 10, time: T0 + 10, data: { compactionId: 'c2' } },
    ]
    const fold = loadModule().__test.foldSurface(events)
    const turns = loadModule().__test.attributeTurns(events)
    const claims = loadModule().__test.computeClaims({ events, fold, turns, isForeign: () => false })
    expect([...claims].sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 10])
  })
})

describe('compaction cards', () => {
  it('anchors the summary at the surface slot the model reads it from', () => {
    const events = [userEvent(1, 'prompt'), assistantEvent(2, 'answer'), checkpointEvent(3, 1, 2)]
    const fold = loadModule().__test.foldSurface(events)
    const cards = loadModule().__test.compactionCardsOf(events, fold)
    expect([...cards.checkpoints]).toEqual([3])
    expect(cards.cards.get(3)).toMatchObject({ checkpointSeq: 3, anchor: 3 })
  })
})

describe('history service', () => {
  it('declares actual history and claims only the shadowed rows', async () => {
    const h = createHarness()
    h.service.history.setActualHistory(SESSION, true)
    await flush()
    expect(matchOf(h, 1)).toMatchObject({ id: 'hidden:1', exclusive: true })
    expect(matchOf(h, 2)).toMatchObject({ id: 'hidden:2' })
    expect(matchOf(h, 5)).toMatchObject({ id: 'hidden:5' })
    expect(matchOf(h, 6)).toMatchObject({ id: 'hidden:6' })
    expect(matchOf(h, 10)).toBeNull()
    expect(h.service.history.hiddenCount(SESSION).getSnapshot()).toBe(4)
  })

  it('builds the native compaction card for the surface checkpoint', async () => {
    const h = createHarness()
    h.service.history.setActualHistory(SESSION, true)
    await flush()
    expect(matchOf(h, 8)).toMatchObject({ id: 'mark:compaction:8', exclusive: true })
    expect(nodeOf(h, 8)).toMatchObject({
      kind: 'compaction',
      id: 'mark:compaction:8',
      anchorSeq: 9.5,
      data: { kind: 'compaction', seq: 8, shadowedItemCount: null },
    })
  })

  it('resolves a compaction whose start is before the loaded tail', async () => {
    const h = createHarness([userEvent(10, 'a'), assistantEvent(11, 'b'), checkpointEvent(12, 9, 11)])
    h.service.history.setActualHistory(SESSION, true)
    await flush()
    expect(matchOf(h, 10)).toMatchObject({ id: 'hidden:10' })
    expect(matchOf(h, 11)).toMatchObject({ id: 'hidden:11' })
    expect(h.service.history.hiddenCount(SESSION).getSnapshot()).toBe(2)
  })

  it('updates claims when an earlier page is prepended', async () => {
    const h = createHarness([userEvent(10, 'a'), assistantEvent(11, 'b')])
    h.service.history.setActualHistory(SESSION, true)
    await flush()
    expect(h.service.history.hiddenCount(SESSION).getSnapshot()).toBe(0)
    const events = [userEvent(10, 'a'), assistantEvent(11, 'b'), checkpointEvent(12, 9, 11)]
    h.session.push(events, 'prepend')
    await flush()
    expect(matchOf(h, 10)).toMatchObject({ id: 'hidden:10' })
    expect(h.service.history.hiddenCount(SESSION).getSnapshot()).toBe(2)
  })

  it('loads the surface boundary when the toggle finds only the post-compaction tail', async () => {
    const tail = [userEvent(10, 'a'), assistantEvent(11, 'b')]
    const older = [userEvent(1, 'old'), assistantEvent(2, 'old answer'), checkpointEvent(3, 1, 2)]
    const h = createHarness(tail)
    h.session.setHasMore(true)
    let loads = 0
    h.session.binding.session.loadOlder = async () => {
      loads += 1
      h.session.push([...older, ...tail], 'prepend')
    }
    h.service.history.setActualHistory(SESSION, true, { reveal: true })
    await flush()
    await flush()
    expect(loads).toBe(1)
    expect(h.service.history.hiddenCount(SESSION).getSnapshot()).toBe(2)
    expect(matchOf(h, 1)).toMatchObject({ id: 'hidden:1' })
    expect(matchOf(h, 2)).toMatchObject({ id: 'hidden:2' })
  })

  it('keeps paging until a head-cut compaction span resolves', async () => {
    const tail = [userEvent(10, 'a'), assistantEvent(11, 'b'), checkpointEvent(12, 8, 11)]
    const h = createHarness(tail)
    h.session.setHasMore(true)
    let loads = 0
    h.session.binding.session.loadOlder = async () => {
      loads += 1
      if (loads === 1) h.session.push([userEvent(8, 'older'), ...tail], 'prepend')
    }
    h.service.history.setActualHistory(SESSION, true, { reveal: true })
    await flush()
    await flush()
    await flush()
    expect(loads).toBe(1)
    expect(h.service.history.hiddenCount(SESSION).getSnapshot()).toBe(3)
    expect(matchOf(h, 8)).toMatchObject({ id: 'hidden:8' })
  })

  it('does not load history when the mode is restored without a reveal request', async () => {
    const h = createHarness([userEvent(10, 'a'), assistantEvent(11, 'b')])
    let loads = 0
    h.session.binding.session.loadOlder = async () => { loads += 1 }
    h.service.history.setActualHistory(SESSION, true)
    await flush()
    expect(loads).toBe(0)
  })

  it('clears definitions and claims when actual history is switched off', async () => {
    const h = createHarness()
    h.service.history.setActualHistory(SESSION, true)
    await flush()
    expect(h.registry.definitions.size).toBe(2)
    h.service.history.setActualHistory(SESSION, false)
    await flush()
    expect(h.registry.definitions.size).toBe(0)
    expect(h.service.history.hiddenCount(SESSION).getSnapshot()).toBe(0)
  })

  it('hides rewind ranges and keeps compaction records native for plain spans', async () => {
    const events = [
      { type: 'user/message', seq: 1, time: T0 + 1, surfaceOp: 'append', data: { id: 'old', role: 'user', content: [{ type: 'text', text: 'old' }], source: { kind: 'user' } } },
      { type: 'compaction/start', seq: 2, time: T0 + 2, data: {} },
      { type: 'compaction/summary', seq: 3, time: T0 + 3, data: { compactionId: 'c1' } },
      userEvent(4, 'new'),
    ]
    const h = createHarness(events)
    h.service.history.setEffects('rewind', SESSION, { hideRanges: [{ start: 1, end: 3 }] })
    await flush()
    expect(matchOf(h, 1)).toMatchObject({ id: 'hidden:1' })
    expect(matchOf(h, 2)).toBeNull()
    expect(matchOf(h, 3)).toBeNull()
    expect(matchOf(h, 4)).toBeNull()
    h.service.history.setEffects('rewind', SESSION, { hideRanges: [{ start: 1, end: 3, surface: true }] })
    await flush()
    expect(matchOf(h, 2)).toMatchObject({ id: 'hidden:2' })
    expect(matchOf(h, 3)).toMatchObject({ id: 'hidden:3' })
  })

  it('never hides a host question reply', async () => {
    const events = [userEvent(1, 'answer', { kind: 'user-question-reply' }), userEvent(2, 'normal')]
    const h = createHarness(events)
    h.service.history.setEffects('rewind', SESSION, { hideRanges: [{ start: 1, end: 2, surface: true }] })
    await flush()
    expect(matchOf(h, 1)).toBeNull()
    expect(matchOf(h, 2)).toMatchObject({ id: 'hidden:2' })
  })

  it('shows an append copy and claims its shadowed original', async () => {
    const events = [userEvent(1, 'original'), checkpointEvent(2, 1, 1), userEvent(3, 'copy')]
    const h = createHarness(events)
    h.service.history.setActualHistory(SESSION, true)
    h.service.history.setEffects('rewind', SESSION, { mirrors: [{ copySeq: 3, originalSeq: 1 }] })
    await flush()
    expect(matchOf(h, 3)).toBeNull()
    expect(matchOf(h, 1)).toMatchObject({ id: 'hidden:1' })
  })

  it('keeps a replacement-origin user copy represented by its original', async () => {
    const events = [
      userEvent(1, 'original'),
      checkpointEvent(2, 1, 1),
      {
        type: 'user/message', seq: 3, time: T0 + 3,
        surfaceOp: { op: 'replace', startSeq: 2, endSeq: 2 },
        data: { id: 'rewind-replay-1-a', role: 'user', content: [{ type: 'text', text: 'original' }], source: { kind: 'rewind-replay', turn: 1, cut: 1 } },
      },
    ]
    const h = createHarness(events)
    h.service.history.setActualHistory(SESSION, true)
    h.service.history.setEffects('rewind', SESSION, { mirrors: [{ copySeq: 3, originalSeq: 1 }] })
    await flush()
    expect(matchOf(h, 3)).toMatchObject({ id: 'hidden:3' })
    expect(matchOf(h, 1)).toBeNull()
  })

  it('represents originals for a legacy single-step envelope', async () => {
    const events = [
      { type: 'turn/start', seq: 0, time: T0, data: { turn: 1 } },
      userEvent(1, 'prompt 1'),
      assistantEvent(2, 'answer 1', 1, 1),
      { type: 'turn/end', seq: 3, time: T0 + 3, data: { turn: 1 } },
      { type: 'turn/start', seq: 4, time: T0 + 4, data: { turn: 2 } },
      userEvent(5, 'prompt 2'),
      assistantEvent(6, 'answer 2', 2, 1),
      { type: 'turn/end', seq: 7, time: T0 + 7, data: { turn: 2 } },
      { type: 'turn/start', seq: 8, time: T0 + 8, data: { turn: 3 } },
      userEvent(9, 'prompt 3'),
      assistantEvent(10, 'answer 3', 3, 1),
      { type: 'turn/end', seq: 11, time: T0 + 11, data: { turn: 3 } },
      { type: 'turn/start', seq: 12, time: T0 + 12, data: { turn: 4 } },
      {
        type: 'developer/message', seq: 13, time: T0 + 13,
        surfaceOp: { op: 'replace', startSeq: 5, endSeq: 10 },
        data: { turn: 4, step: 1, message: { id: 'rewind-replay-cut-a', role: 'developer', content: [], source: { kind: 'rewind-cut', turn: 2, cut: 4 } } },
      },
      { type: 'turn/end', seq: 14, time: T0 + 14, data: { turn: 4 } },
      { type: 'turn/start', seq: 15, time: T0 + 15, data: { turn: 5 } },
      {
        type: 'developer/message', seq: 16, time: T0 + 16,
        surfaceOp: { op: 'replace', startSeq: 13, endSeq: 13 },
        data: { turn: 5, step: 1, message: { id: 'rewind-replay-cut-b', role: 'developer', content: [], source: { kind: 'rewind-undo', turn: 2, cut: 4 } } },
      },
      {
        type: 'user/message', seq: 17, time: T0 + 17, surfaceOp: 'append',
        data: { id: 'rewind-replay-5-a', role: 'user', content: [{ type: 'text', text: 'prompt 2' }], source: { kind: 'user' } },
      },
      {
        type: 'assistant/message', seq: 18, time: T0 + 18, surfaceOp: 'append',
        data: { turn: 5, step: 1, message: { id: 'rewind-replay-6-b', role: 'assistant', content: [{ type: 'text', text: 'answer 2' }] } },
      },
      {
        type: 'user/message', seq: 19, time: T0 + 19, surfaceOp: 'append',
        data: { id: 'rewind-replay-9-c', role: 'user', content: [{ type: 'text', text: 'prompt 3' }], source: { kind: 'user' } },
      },
      {
        type: 'assistant/message', seq: 20, time: T0 + 20, surfaceOp: 'append',
        data: { turn: 5, step: 1, message: { id: 'rewind-replay-10-d', role: 'assistant', content: [{ type: 'text', text: 'answer 3' }] } },
      },
      { type: 'turn/end', seq: 21, time: T0 + 21, data: { turn: 5 } },
    ]
    const h = createHarness(events)
    h.service.history.setActualHistory(SESSION, true)
    h.service.history.setEffects('rewind', SESSION, {
      hideRanges: [{ start: 15, end: 16, surface: true }],
      mirrors: [
        { copySeq: 17, originalSeq: 5 },
        { copySeq: 18, originalSeq: 6 },
        { copySeq: 19, originalSeq: 9 },
        { copySeq: 20, originalSeq: 10 },
      ],
    })
    await flush()
    for (const seq of [5, 6, 9, 10]) expect(matchOf(h, seq)).toBeNull()
    for (const seq of [17, 18, 19, 20]) expect(matchOf(h, seq)).toMatchObject({ id: `hidden:${seq}` })
  })

  it('keeps a legacy context original instead of its rewritten user copy', async () => {
    const events = [
      checkpointEvent(1, 0, 0, undefined, 'c1'),
      userEvent(2, 'injected context', { kind: 'agent-instructions' }),
      {
        type: 'developer/message', seq: 3, time: T0 + 3,
        surfaceOp: { op: 'replace', startSeq: 1, endSeq: 2 },
        data: { message: { id: 'rewind-replay-cut-a', role: 'developer', content: [], source: { kind: 'rewind-cut', turn: 2, cut: 1 } } },
      },
      {
        type: 'user/message', seq: 4, time: T0 + 4, surfaceOp: 'append',
        data: {
          id: 'rewind-replay-2-copy', role: 'user',
          content: [{ type: 'text', text: 'injected context' }],
          source: { kind: 'user' },
        },
      },
    ]
    const h = createHarness(events)
    h.service.history.setActualHistory(SESSION, true)
    h.service.history.setEffects('rewind', SESSION, {
      hideRanges: [{ start: 3, end: 3, surface: true }],
      mirrors: [{ copySeq: 4, originalSeq: 2 }],
    })
    await flush()
    expect(matchOf(h, 2)).toBeNull()
    expect(matchOf(h, 4)).toMatchObject({ id: 'hidden:4' })
  })

  it('resolves nested replay chains when a legacy envelope collapses replies', async () => {
    const copy = (seq, text, turn, step, id) => ({
      type: 'assistant/message', seq, time: T0 + seq, surfaceOp: 'append',
      data: {
        turn, step,
        message: { id, role: 'assistant', content: [{ type: 'text', text }], source: { provider: 'test-provider', model: 'test-model' } },
      },
    })
    const events = [
      { type: 'turn/start', seq: 0, time: T0, data: { turn: 1 } },
      userEvent(1, 'prompt a'),
      assistantEvent(2, 'answer a', 1, 1),
      { type: 'turn/end', seq: 3, time: T0 + 3, data: { turn: 1 } },
      { type: 'turn/start', seq: 4, time: T0 + 4, data: { turn: 2 } },
      userEvent(5, 'prompt b'),
      assistantEvent(6, 'answer b', 2, 1),
      { type: 'turn/end', seq: 7, time: T0 + 7, data: { turn: 2 } },
      checkpointEvent(8, 1, 6, [1, 2, 5, 6], 'c1'),
      { type: 'turn/start', seq: 9, time: T0 + 9, data: { turn: 3 } },
      { type: 'step/start', seq: 10, time: T0 + 10, data: { turn: 3, step: 1 } },
      { type: 'developer/message', seq: 11, time: T0 + 11,
        surfaceOp: { op: 'replace', startSeq: 8, endSeq: 8 },
        data: { turn: 3, step: 1, message: { id: 'rewind-replay-cut-a', role: 'developer', content: [], source: { kind: 'rewind-cut', turn: 2, cut: 1 } } } },
      { type: 'user/message', seq: 12, time: T0 + 12, surfaceOp: 'append',
        data: { id: 'rewind-replay-1-a', role: 'user', content: [{ type: 'text', text: 'prompt a' }], source: { kind: 'user' } } },
      copy(13, 'answer a', 3, 1, 'rewind-replay-2-b'),
      { type: 'user/message', seq: 14, time: T0 + 14, surfaceOp: 'append',
        data: { id: 'rewind-replay-5-c', role: 'user', content: [{ type: 'text', text: 'prompt b' }], source: { kind: 'user' } } },
      copy(15, 'answer b', 3, 1, 'rewind-replay-6-d'),
      { type: 'step/end', seq: 16, time: T0 + 16, data: { turn: 3, step: 1 } },
      { type: 'turn/end', seq: 17, time: T0 + 17, data: { turn: 3 } },
      { type: 'turn/start', seq: 18, time: T0 + 18, data: { turn: 4 } },
      { type: 'step/start', seq: 19, time: T0 + 19, data: { turn: 4, step: 1 } },
      { type: 'developer/message', seq: 20, time: T0 + 20,
        surfaceOp: { op: 'replace', startSeq: 11, endSeq: 15 },
        data: { turn: 4, step: 1, message: { id: 'rewind-replay-cut-b', role: 'developer', content: [], source: { kind: 'rewind-cut', turn: 2, cut: 1 } } } },
      { type: 'user/message', seq: 21, time: T0 + 21, surfaceOp: 'append',
        data: { id: 'rewind-replay-12-rewind-replay-1-a', role: 'user', content: [{ type: 'text', text: 'prompt a' }], source: { kind: 'user' } } },
      copy(22, 'answer a', 4, 1, 'rewind-replay-13-rewind-replay-2-b'),
      { type: 'user/message', seq: 23, time: T0 + 23, surfaceOp: 'append',
        data: { id: 'rewind-replay-14-rewind-replay-5-c', role: 'user', content: [{ type: 'text', text: 'prompt b' }], source: { kind: 'user' } } },
      copy(24, 'answer b', 4, 1, 'rewind-replay-15-rewind-replay-6-d'),
      { type: 'step/end', seq: 25, time: T0 + 25, data: { turn: 4, step: 1 } },
      { type: 'turn/end', seq: 26, time: T0 + 26, data: { turn: 4 } },
    ]
    const h = createHarness(events)
    h.service.history.setActualHistory(SESSION, true)
    h.service.history.setEffects('rewind', SESSION, {
      hideRanges: [{ start: 18, end: 20, surface: true }],
      mirrors: [
        { copySeq: 21, originalSeq: 12 },
        { copySeq: 22, originalSeq: 13 },
        { copySeq: 23, originalSeq: 14 },
        { copySeq: 24, originalSeq: 15 },
      ],
    })
    await flush()
    for (const seq of [1, 2, 5, 6]) expect(matchOf(h, seq)).toBeNull()
    for (const seq of [21, 22, 23, 24]) expect(matchOf(h, seq)).toMatchObject({ id: `hidden:${seq}` })
  })

  it('falls back to the deepest loaded copy when the originals are paged out', async () => {
    const assistantCopy = (seq, text, turn, step, id) => ({
      type: 'assistant/message', seq, time: T0 + seq, surfaceOp: 'append',
      data: { turn, step, message: { id, role: 'assistant', content: [{ type: 'text', text }] } },
    })
    const events = [
      { type: 'turn/start', seq: 9, time: T0 + 9, data: { turn: 3, rewindReplay: true } },
      { type: 'step/start', seq: 10, time: T0 + 10, data: { turn: 3, step: 1 } },
      { type: 'developer/message', seq: 11, time: T0 + 11,
        surfaceOp: { op: 'replace', startSeq: 8, endSeq: 8 },
        data: { turn: 3, step: 1, message: { id: 'rewind-replay-cut-a', role: 'developer', content: [], source: { kind: 'rewind-cut', turn: 2, cut: 1 } } } },
      { type: 'user/message', seq: 12, time: T0 + 12, surfaceOp: 'append',
        data: { id: 'rewind-replay-1-a', role: 'user', content: [{ type: 'text', text: 'prompt a' }], source: { kind: 'user' } } },
      assistantCopy(13, 'answer a', 3, 1, 'rewind-replay-2-b'),
      { type: 'step/end', seq: 14, time: T0 + 14, data: { turn: 3, step: 1 } },
      { type: 'step/start', seq: 15, time: T0 + 15, data: { turn: 3, step: 2 } },
      { type: 'user/message', seq: 16, time: T0 + 16, surfaceOp: 'append',
        data: { id: 'rewind-replay-5-c', role: 'user', content: [{ type: 'text', text: 'prompt b' }], source: { kind: 'user' } } },
      assistantCopy(17, 'answer b', 3, 2, 'rewind-replay-6-d'),
      { type: 'step/end', seq: 18, time: T0 + 18, data: { turn: 3, step: 2 } },
      { type: 'turn/end', seq: 19, time: T0 + 19, data: { turn: 3 } },
      { type: 'turn/start', seq: 20, time: T0 + 20, data: { turn: 4 } },
      { type: 'step/start', seq: 21, time: T0 + 21, data: { turn: 4, step: 1 } },
      { type: 'developer/message', seq: 22, time: T0 + 22,
        surfaceOp: { op: 'replace', startSeq: 11, endSeq: 17 },
        data: { turn: 4, step: 1, message: { id: 'rewind-replay-cut-b', role: 'developer', content: [], source: { kind: 'rewind-cut', turn: 2, cut: 1 } } } },
      { type: 'user/message', seq: 23, time: T0 + 23, surfaceOp: 'append',
        data: { id: 'rewind-replay-12-rewind-replay-1-a', role: 'user', content: [{ type: 'text', text: 'prompt a' }], source: { kind: 'user' } } },
      assistantCopy(24, 'answer a', 4, 1, 'rewind-replay-13-rewind-replay-2-b'),
      { type: 'user/message', seq: 25, time: T0 + 25, surfaceOp: 'append',
        data: { id: 'rewind-replay-16-rewind-replay-5-c', role: 'user', content: [{ type: 'text', text: 'prompt b' }], source: { kind: 'user' } } },
      assistantCopy(26, 'answer b', 4, 1, 'rewind-replay-17-rewind-replay-6-d'),
      { type: 'step/end', seq: 27, time: T0 + 27, data: { turn: 4, step: 1 } },
      { type: 'turn/end', seq: 28, time: T0 + 28, data: { turn: 4 } },
    ]
    const h = createHarness(events)
    h.service.history.setActualHistory(SESSION, true)
    h.service.history.setEffects('rewind', SESSION, {
      hideRanges: [{ start: 20, end: 22, surface: true }],
      mirrors: [
        { copySeq: 23, originalSeq: 12 },
        { copySeq: 24, originalSeq: 13 },
        { copySeq: 25, originalSeq: 16 },
        { copySeq: 26, originalSeq: 17 },
      ],
    })
    await flush()
    for (const seq of [12, 13, 16, 17]) expect(matchOf(h, seq)).toBeNull()
    for (const seq of [23, 24, 25, 26]) expect(matchOf(h, seq)).toMatchObject({ id: `hidden:${seq}` })
  })

  it('keeps the first restored exchange in a collapsed step that also holds a checkpoint', async () => {
    const copy = (seq, text, turn, step, id, role = 'assistant/message') => ({
      type: role, seq, time: T0 + seq, surfaceOp: 'append',
      data: role === 'user/message'
        ? { id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } }
        : {
            turn, step,
            message: { id, role: 'assistant', content: [{ type: 'text', text }], source: { provider: 'test-provider', model: 'test-model' } },
          },
    })
    const events = [
      { type: 'turn/start', seq: 0, time: T0, data: { turn: 1 } },
      userEvent(1, 'prompt a'),
      assistantEvent(2, 'answer a', 1, 1),
      { type: 'turn/end', seq: 3, time: T0 + 3, data: { turn: 1 } },
      { type: 'turn/start', seq: 4, time: T0 + 4, data: { turn: 2 } },
      userEvent(5, 'prompt b'),
      assistantEvent(6, 'answer b', 2, 1),
      { type: 'turn/end', seq: 7, time: T0 + 7, data: { turn: 2 } },
      checkpointEvent(8, 1, 6, [1, 2, 5, 6], 'c1'),
      { type: 'turn/start', seq: 9, time: T0 + 9, data: { turn: 3, rewindReplay: true } },
      { type: 'step/start', seq: 10, time: T0 + 10, data: { turn: 3, step: 1 } },
      {
        type: 'developer/message', seq: 11, time: T0 + 11,
        surfaceOp: { op: 'replace', startSeq: 8, endSeq: 8 },
        data: { turn: 3, step: 1, message: { id: 'rewind-replay-cut-a', role: 'developer', content: [], source: { kind: 'rewind-undo', turn: 2, cut: 1 } } },
      },
      {
        type: 'user/message', seq: 12, time: T0 + 12, surfaceOp: 'append',
        data: {
          id: 'rewind-replay-8-copy', role: 'user',
          content: [
            { type: 'text', text: 'This is an automatically generated checkpoint.\n\n<compacted-summary>' },
            { type: 'text', text: 'summary' },
            { type: 'text', text: '</compacted-summary>' },
          ],
          source: { kind: 'compact-checkpoint', compactionId: 'c1' },
        },
      },
      copy(13, 'answer b', 3, 1, 'rewind-replay-6-b'),
      { type: 'step/end', seq: 14, time: T0 + 14, data: { turn: 3, step: 1 } },
      { type: 'step/start', seq: 15, time: T0 + 15, data: { turn: 3, step: 2 } },
      copy(16, 'prompt a', 3, 2, 'rewind-replay-1-a', 'user/message'),
      copy(17, 'answer a', 3, 2, 'rewind-replay-2-b'),
      copy(18, 'prompt b', 3, 2, 'rewind-replay-5-c', 'user/message'),
      copy(19, 'answer b', 3, 2, 'rewind-replay-6-d'),
      { type: 'step/end', seq: 20, time: T0 + 20, data: { turn: 3, step: 2 } },
      { type: 'turn/end', seq: 21, time: T0 + 21, data: { turn: 3 } },
    ]
    const h = createHarness(events)
    h.service.history.setActualHistory(SESSION, true)
    h.service.history.setEffects('rewind', SESSION, {
      mirrors: [
        { copySeq: 12, originalSeq: 8 },
        { copySeq: 13, originalSeq: 6 },
        { copySeq: 16, originalSeq: 1 },
        { copySeq: 17, originalSeq: 2 },
        { copySeq: 18, originalSeq: 5 },
        { copySeq: 19, originalSeq: 6 },
      ],
    })
    await flush()
    expect(matchOf(h, 12)).toMatchObject({ id: 'mark:compaction:12', exclusive: true })
    expect(matchOf(h, 13)).toBeNull()
    // The first exchange stays in the synthetic step so the native Chat renders it.
    expect(matchOf(h, 16)).toBeNull()
    expect(matchOf(h, 17)).toBeNull()
    // The second exchange moves to its originals instead of staying collapsed.
    expect(matchOf(h, 18)).toMatchObject({ id: 'hidden:18' })
    expect(matchOf(h, 19)).toMatchObject({ id: 'hidden:19' })
    expect(matchOf(h, 5)).toBeNull()
    expect(matchOf(h, 6)).toBeNull()
    // The kept exchange's originals stay hidden so it renders once.
    expect(matchOf(h, 1)).toMatchObject({ id: 'hidden:1' })
    expect(matchOf(h, 2)).toMatchObject({ id: 'hidden:2' })
  })

  it('renders an appended checkpoint copy as a compaction card', async () => {
    const events = [
      userEvent(1, 'prompt'),
      assistantEvent(2, 'answer'),
      { type: 'compaction/summary', seq: 3, time: T0 + 3, data: { compactionId: 'c1', summary: [{ type: 'text', text: 'summary' }], shadowedSeqs: [1, 2], shadowedTokenCount: 5 } },
      checkpointEvent(4, 1, 2, [1, 2], 'c1'),
      {
        type: 'developer/message', seq: 5, time: T0 + 5,
        surfaceOp: { op: 'replace', startSeq: 4, endSeq: 4 },
        data: { message: { id: 'rewind-replay-cut-a', role: 'developer', content: [], source: { kind: 'rewind-cut', turn: 2, cut: 1 } } },
      },
      {
        type: 'user/message', seq: 6, time: T0 + 6, surfaceOp: 'append',
        data: {
          id: 'rewind-replay-4-copy', role: 'user',
          content: [
            { type: 'text', text: 'This is an automatically generated checkpoint.\n\n<compacted-summary>' },
            { type: 'text', text: 'restored summary' },
            { type: 'text', text: '</compacted-summary>' },
          ],
          source: { kind: 'compact-checkpoint', compactionId: 'c1' },
        },
      },
      assistantEvent(7, 'restored answer'),
    ]
    const h = createHarness(events)
    h.service.history.setActualHistory(SESSION, true)
    h.service.history.setEffects('rewind', SESSION, {
      hideRanges: [{ start: 5, end: 5, surface: true }],
      mirrors: [{ copySeq: 6, originalSeq: 4 }, { copySeq: 7, originalSeq: 2 }],
    })
    await flush()
    expect(matchOf(h, 6)).toMatchObject({ id: 'mark:compaction:6', exclusive: true })
    expect(matchOf(h, 6, 'trajectory')).toMatchObject({ id: 'hidden:6' })
    expect(matchOf(h, 7)).toBeNull()
    const node = nodeOf(h, 6)
    expect(node).toMatchObject({
      kind: 'compaction', id: 'mark:compaction:6', anchorSeq: 6,
      data: { kind: 'compaction', seq: 6, summary: 'summary', shadowedItemCount: 2 },
    })
  })

  it('reads a copied checkpoint summary from the copy when its summary event is gone', async () => {
    const events = [
      { type: 'compaction/summary', seq: 1, time: T0 + 1, data: { compactionId: 'c9' } },
      {
        type: 'user/message', seq: 2, time: T0 + 2,
        surfaceOp: { op: 'replace', startSeq: 1, endSeq: 1 },
        data: { id: 'checkpoint-2', role: 'user', content: [{ type: 'text', text: 'old' }], source: { kind: 'compact-checkpoint', compactionId: 'c9' } },
      },
      {
        type: 'developer/message', seq: 3, time: T0 + 3,
        surfaceOp: { op: 'replace', startSeq: 2, endSeq: 2 },
        data: { message: { id: 'rewind-replay-cut-b', role: 'developer', content: [], source: { kind: 'rewind-cut', turn: 2, cut: 1 } } },
      },
      {
        type: 'user/message', seq: 4, time: T0 + 4, surfaceOp: 'append',
        data: {
          id: 'rewind-replay-2-copy', role: 'user',
          content: [{ type: 'text', text: 'This is an automatically generated checkpoint.\n\n<compacted-summary>from copy</compacted-summary>' }],
          source: { kind: 'user' },
        },
      },
    ]
    const h = createHarness(events)
    h.service.history.setActualHistory(SESSION, true)
    h.service.history.setEffects('rewind', SESSION, {
      hideRanges: [{ start: 3, end: 3, surface: true }],
      mirrors: [{ copySeq: 4, originalSeq: 2 }],
    })
    await flush()
    expect(matchOf(h, 4)).toMatchObject({ id: 'mark:compaction:4' })
    expect(nodeOf(h, 4)).toMatchObject({ data: { summary: 'from copy', shadowedItemCount: null } })
  })

  it('renders a producer marker with card facts read from the log', async () => {
    const events = [
      userEvent(1, 'a'),
      {
        type: 'compaction/summary',
        seq: 4,
        time: T0 + 4,
        data: { compactionId: 'compaction-1', summary: [{ type: 'text', text: 'custom summary' }], shadowedSeqs: [1], shadowedTokenCount: 9 },
      },
      checkpointEvent(5, 1, 1),
    ]
    const h = createHarness(events)
    h.service.history.setEffects('rewind', SESSION, {
      markers: [{ id: 'custom', checkpointSeq: 5, anchorSeq: 2.5 }],
    })
    await flush()
    expect(nodeOf(h, 5)).toMatchObject({
      anchorSeq: 2.5,
      data: { summary: 'custom summary', shadowedItemCount: 1, shadowedTokenCount: 9 },
    })
    h.service.history.setEffects('rewind', SESSION, {
      hideRanges: [{ start: 1, end: 5, surface: true }],
      markers: [{ id: 'custom', checkpointSeq: 5, anchorSeq: 2.5 }],
    })
    await flush()
    expect(matchOf(h, 5)).toMatchObject({ id: 'hidden:5' })
    expect(nodeOf(h, 5)).toBeNull()
  })

  it('yields to a foreign exclusive claim', async () => {
    const h = createHarness()
    h.registry.add({
      kind: 'foreign',
      target: 'chat',
      match: event => event.seq === 1 ? { id: 'foreign', role: 'start', exclusive: true } : null,
    })
    h.service.history.setActualHistory(SESSION, true)
    await flush()
    expect(matchOf(h, 1)).toBeNull()
    expect(matchOf(h, 2)).toMatchObject({ id: 'hidden:2' })
    expect(h.service.history.hiddenCount(SESSION).getSnapshot()).toBe(3)
  })

  it('filters the native turn outline through the same state', async () => {
    const h = createHarness()
    const face = h.ctx.sessions.binding(SESSION).session.projections.faceOf('turnOutline')
    expect(face.getSnapshot().map(entry => entry.turn)).toEqual([1, 3])
    h.service.history.setActualHistory(SESSION, true)
    await flush()
    // Turn 1 is fully shadowed; turn 3 survives.
    expect(face.getSnapshot().map(entry => entry.turn)).toEqual([3])
    h.service.history.setActualHistory(SESSION, false)
    await flush()
    expect(face.getSnapshot().map(entry => entry.turn)).toEqual([1, 3])
  })

  it('filters a turn covered by a rewind surface span but not by a plain span', async () => {
    const h = createHarness()
    const face = h.ctx.sessions.binding(SESSION).session.projections.faceOf('turnOutline')
    h.service.history.setEffects('rewind', SESSION, { hideRanges: [{ start: 0, end: 8 }] })
    await flush()
    expect(face.getSnapshot().map(entry => entry.turn)).toEqual([1, 3])
    h.service.history.setEffects('rewind', SESSION, { hideRanges: [{ start: 0, end: 8, surface: true }] })
    await flush()
    expect(face.getSnapshot().map(entry => entry.turn)).toEqual([3])
  })

  it('validates producer arguments and normalizes bad effect entries', () => {
    const h = createHarness()
    expect(() => h.service.history.setActualHistory('', true)).toThrow(/session id/)
    expect(() => h.service.history.setActualHistory(SESSION, 'yes')).not.toThrow()
    expect(() => h.service.history.setEffects('', SESSION, {})).toThrow(/owner/)
    expect(() => h.service.history.setEffects('rewind', '', {})).toThrow(/session id/)
    expect(loadModule().__test.normalizeEffects({
      hideRanges: [{ start: 4, end: 2 }, { start: 'x', end: 3 }, { start: 1, end: 3, surface: true }],
      mirrors: [{ copySeq: -1 }, { copySeq: 2, originalSeq: 1 }],
      markers: [{ checkpointSeq: 5 }],
    })).toEqual({
      hideRanges: [{ start: 1, end: 3, surface: true }],
      mirrors: [{ copySeq: 2, originalSeq: 1 }],
      markers: [],
    })
  })

  it('restores the session seat and projection face on dispose', async () => {
    const h = createHarness()
    const originalBinding = Object.getPrototypeOf(h.sessions).binding
    const patched = h.sessions.binding
    h.service.history.setActualHistory(SESSION, true)
    await flush()
    h.service.dispose()
    expect(h.sessions.binding).toBe(originalBinding)
    expect(h.ctx.sessions.binding(SESSION).session.projections.faceOf('turnOutline')).toBe(h.session.rawOutline)
    expect(patched).not.toBe(h.sessions.binding)
  })
})

describe('toast service', () => {
  it('registers one bottom toast in the overlay layer', () => {
    const h = createHarness()
    expect(h.slots).toHaveLength(1)
    expect(h.slots[0].definition).toMatchObject({ name: 'shell.overlay', id: 'gooftoken-ui.toast' })
    expect(h.slots[0].definition.inject().toast.getSnapshot()).toBeNull()
  })

  it('keeps final text, applies tone defaults and replaces the previous toast', () => {
    const h = createHarness()
    h.service.toast.show({ title: '已回退到第 3 轮之前', body: '历史仍在日志中。' })
    const store = h.slots[0].definition.inject().toast
    expect(store.getSnapshot()).toMatchObject({
      tone: 'neutral', title: '已回退到第 3 轮之前', body: '历史仍在日志中。', holdMs: 4500,
    })
    const first = store.getSnapshot().id
    h.service.toast.show({ tone: 'error', title: '回退失败', body: 'boom' })
    expect(store.getSnapshot()).toMatchObject({ tone: 'error', holdMs: 7000 })
    expect(store.getSnapshot().id).toBeGreaterThan(first)
  })

  it('keeps a valid inline action and drops malformed ones', () => {
    const h = createHarness()
    const onClick = () => {}
    h.service.toast.show({
      title: 't',
      actions: [{ label: '撤销', onClick }, { label: '', onClick }, null, { label: '无回调' }],
    })
    expect(h.slots[0].definition.inject().toast.getSnapshot().actions).toEqual([{ label: '撤销', onClick }])
  })

  it('clears the toast after the hold plus the fade window', () => {
    vi.useFakeTimers()
    try {
      const h = createHarness()
      const store = h.slots[0].definition.inject().toast
      h.service.toast.show({ title: 't', holdMs: 1000 })
      expect(store.getSnapshot()).not.toBeNull()
      vi.advanceTimersByTime(1999)
      expect(store.getSnapshot()).not.toBeNull()
      vi.advanceTimersByTime(1)
      expect(store.getSnapshot()).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('renders the title, body and action, and an alert role for errors', () => {
    const h = createHarness()
    const onClick = vi.fn()
    h.service.toast.show({ tone: 'error', title: '回退失败', body: '未知错误', actions: [{ label: '重试', onClick }] })
    const injected = h.slots[0].definition.inject()
    const tree = h.slots[0].component(injected)
    const card = tree.children.find(child => child?.props?.role !== undefined)
    expect(card.props.role).toBe('alert')
    const text = JSON.stringify(tree)
    expect(text).toContain('回退失败')
    expect(text).toContain('未知错误')
    expect(text).toContain('重试')
  })

  it('freezes the countdown while hovered and resumes the remaining time', () => {
    vi.useFakeTimers()
    try {
      const h = createHarness()
      const store = h.slots[0].definition.inject().toast
      h.service.toast.show({ title: 't', holdMs: 1000 })
      vi.advanceTimersByTime(500)
      store.pause()
      vi.advanceTimersByTime(10000)
      expect(store.getSnapshot()).not.toBeNull()
      store.resume()
      vi.advanceTimersByTime(1499)
      expect(store.getSnapshot()).not.toBeNull()
      vi.advanceTimersByTime(1)
      expect(store.getSnapshot()).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps a replacement toast paused while the pointer stays on the card', () => {
    vi.useFakeTimers()
    try {
      const h = createHarness()
      const store = h.slots[0].definition.inject().toast
      h.service.toast.show({ title: 'first', holdMs: 1000 })
      store.pause()
      h.service.toast.show({ title: 'second', holdMs: 1000 })
      vi.advanceTimersByTime(10000)
      expect(store.getSnapshot()).not.toBeNull()
      expect(store.getSnapshot().title).toBe('second')
      store.resume()
      vi.advanceTimersByTime(1999)
      expect(store.getSnapshot()).not.toBeNull()
      vi.advanceTimersByTime(1)
      expect(store.getSnapshot()).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('holds the toast while the pointer is on the card and dismisses after an action', () => {
    vi.useFakeTimers()
    try {
      const h = createHarness()
      const store = h.slots[0].definition.inject().toast
      const onClick = vi.fn()
      h.service.toast.show({ title: 't', holdMs: 1000, actions: [{ label: '撤销', onClick }] })
      const tree = h.slots[0].component(h.slots[0].definition.inject())
      const card = tree.children[1]
      const style = {}
      expect(card.props.style.pointerEvents).toBe('auto')
      card.props.onPointerEnter({ currentTarget: { style } })
      expect(style.animationPlayState).toBe('paused')
      vi.advanceTimersByTime(10000)
      expect(store.getSnapshot()).not.toBeNull()
      card.props.onPointerLeave({ currentTarget: { style } })
      expect(style.animationPlayState).toBe('')

      const findNode = (node, predicate) => {
        if (node === null || typeof node !== 'object') return undefined
        if (Array.isArray(node)) {
          for (const child of node) {
            const hit = findNode(child, predicate)
            if (hit !== undefined) return hit
          }
          return undefined
        }
        if (predicate(node)) return node
        return findNode(node.children, predicate)
      }
      const button = findNode(tree, node => node.type === 'button')
      expect(button.props.style.border).toContain('--dsw-alias-toast-action')
      button.props.onClick()
      expect(onClick).toHaveBeenCalledTimes(1)
      expect(store.getSnapshot()).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('dismisses through the service and survives disposal', () => {
    const h = createHarness()
    const store = h.slots[0].definition.inject().toast
    h.service.toast.show({ title: 't' })
    h.service.toast.dismiss()
    expect(store.getSnapshot()).toBeNull()
    h.service.toast.show({ title: 't' })
    h.service.dispose()
    expect(store.getSnapshot()).toBeNull()
  })
})

/** Minimal React surface; only the toast component reads it at render time. */
const reactStub = {
  createElement: (type, props, ...children) => ({ type, props, children }),
  useSyncExternalStore: (subscribe, getSnapshot) => getSnapshot(),
}

/** Load the module definition with the fake React runtime. */
function loadModule() {
  return factory(() => reactStub)
}
