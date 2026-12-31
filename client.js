/**
 * Browser half of @gooftoken/dsh-gooftoken-ui: the shared Web UI library.
 *
 * It owns two surfaces:
 *
 * 1. `history` — the single owner of exclusive Conversation claims that hide,
 *    reveal or re-anchor Session history, including the Chat turn rail.
 *    Companion plugins only declare what history means for a Session:
 *    actual-history mode, spans a rewind hid, replay copies, and plugin-owned
 *    compaction markers. The service adapts that intent to the native surface:
 *    it folds `surfaceOp`, attributes turns, chooses the events the native
 *    Definitions must not render, builds the native compaction card, and
 *    filters the `turnOutline` projection. Nothing is rendered for history:
 *    marker nodes use the native `compaction` renderer.
 *
 * 2. `toast` — the shared bottom popup message above the composer. Producers
 *    post final localized text (and optional inline actions); the library owns
 *    markup, timing, tone and dismissal and renders into `shell.overlay`.
 *
 * See the package README for an overview of both surfaces.
 */
window.__ModuleLoader__.load({
  id: '@gooftoken/dsh-gooftoken-ui',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const KIND_PREFIX = 'gooftoken-ui-'
    const TARGETS = ['chat', 'trajectory']
    const RETRY_DELAY_MS = 300
    const MAX_RETRIES = 20

    /** Message source of a user/developer surface event. */
    function messageSource(event) {
      const data = event && event.data
      if (data === undefined || data === null) return undefined
      if (event.type === 'developer/message') return data.message && data.message.source
      return data.source
    }

    /** Seqs encoded in a replay copy's id chain, immediate original first. */
    function replayChainSeqs(event) {
      if (event === undefined || event === null || !event.data) return []
      const id = event.type === 'user/message'
        ? event.data.id
        : event.data.message && event.data.message.id
      if (typeof id !== 'string') return []
      const seqs = []
      let current = id
      while (true) {
        const matched = /^rewind-replay-(\d+)-(.*)$/.exec(current)
        if (matched === null) break
        const seq = Number(matched[1])
        if (!Number.isSafeInteger(seq) || seq < 0 || seqs.includes(seq)) break
        seqs.push(seq)
        current = matched[2]
      }
      return seqs
    }

    /**
     * Deepest loaded event a replay copy's id chain restores. Nested replays
     * copy earlier copies, and a paged window may not hold the ultimate
     * original; the deepest loaded event still renders the same content.
     */
    function replayLoadedSource(event, bySeq) {
      let source
      for (const seq of replayChainSeqs(event)) {
        const candidate = bySeq.get(seq)
        if (candidate !== undefined) source = candidate
      }
      return source
    }

    /** Native turn:step key of the event a copy's chain restores. */
    function replayLogicalKey(event, bySeq, positions, turnOf) {
      const source = replayLoadedSource(event, bySeq)
      if (source === undefined) return undefined
      const position = positions.get(source.seq)
      if (position !== undefined) return position
      // Older logs may not write step events; the enclosing turn still groups
      // a restored prompt with its reply.
      const turn = turnOf === undefined ? undefined : turnOf.get(source.seq)
      if (turn !== undefined) return `${turn}:0`
      if (source.type === 'assistant/message' && source.data !== null && typeof source.data === 'object'
        && typeof source.data.turn === 'number' && typeof source.data.step === 'number') {
        return `${source.data.turn}:${source.data.step}`
      }
      return undefined
    }

    /**
     * Whether another owner has a better claim on this event: the host questions
     * UI owns question replies, and the live registry is asked for every other
     * exclusive claim. This service's own Definition is skipped through its kind
     * prefix, so the probe never re-enters itself.
     */
    function isForeignEvent(event, target, probe) {
      const source = messageSource(event)
      if (source !== undefined && source !== null && source.kind === 'user-question-reply') return true
      return probe.check(event, target)
    }

    /** Surface rows actual history must keep visible when a mirror copy is hidden. */
    function isShowableSurface(event) {
      if (event === undefined || event === null || typeof event !== 'object') return false
      if (event.type === 'user/message' || event.type === 'assistant/message' || event.type === 'tool/result') return true
      if (event.type !== 'developer/message') return false
      const message = event.data && event.data.message
      return Boolean(message && Array.isArray(message.content) && message.content.length > 0)
    }

    /**
     * Fold the surface operations of one loaded window.
     * A replacement is applied by its seq range: when the window head cuts the
     * replaced span, every loaded surface node inside that span is still
     * shadowed and the replacement node is inserted at the window head, so a
     * paged transcript resolves the same spans as a fully loaded one.
     * @param events - durable Session events in ascending seq order.
     */
    function foldSurface(events) {
      const surface = []
      const shadowed = []
      const unresolved = []
      let headCut = false
      for (const event of events) {
        const op = event.surfaceOp
        if (op === undefined) continue
        const node = { seq: event.seq, type: event.type }
        if (op === 'append') {
          surface.push(node)
          continue
        }
        if (typeof op !== 'object' || op === null || op.op !== 'replace') continue
        const startSeq = op.startSeq
        const endSeq = op.endSeq
        if (typeof startSeq !== 'number' || typeof endSeq !== 'number') {
          unresolved.push(event.seq)
          continue
        }
        // A start node cut by the window head places the replacement first.
        const start = surface.findIndex(candidate => candidate.seq === startSeq)
        const from = start < 0 ? 0 : start
        // The end node is loaded whenever the checkpoint is: its seq always
        // precedes the checkpoint's own seq. A missing end means the span is
        // entirely before the loaded window, so only the head position applies.
        let to = from
        for (let index = from; index < surface.length; index += 1) {
          if (surface[index].seq !== endSeq) continue
          to = index + 1
          break
        }
        if (start < 0 && to > from) headCut = true
        for (let index = from; index < to; index += 1) {
          shadowed.push({ seq: surface[index].seq, type: surface[index].type, replacementSeq: event.seq })
        }
        surface.splice(from, to - from, node)
      }
      return { surface, shadowed, unresolved, headCut }
    }

    /** Group durable events by their enclosing turn; an open tail stays unclosed. */
    function attributeTurns(events) {
      const turns = []
      let current = null
      for (const event of events) {
        if (event.type === 'turn/start' && event.data !== null && typeof event.data === 'object'
          && typeof event.data.turn === 'number') {
          current = { turn: event.data.turn, startSeq: event.seq, endSeq: null, events: [event] }
          turns.push(current)
          continue
        }
        if (current !== null) current.events.push(event)
        if (event.type === 'turn/end' && current !== null
          && event.data !== null && typeof event.data === 'object' && current.turn === event.data.turn) {
          current.endSeq = event.seq
          current = null
        }
      }
      return turns
    }

    /** Append-origin non-prompt messages are the transcript rows actual history hides. */
    function isClaimableSurface(event) {
      return event.surfaceOp === 'append' && event.type !== 'system/message'
    }

    /** Surface rows that render transcript content. */
    const CONTENT_SURFACE_TYPES = new Set([
      'user/message', 'developer/message', 'assistant/message', 'tool/result',
    ])

    /** Turn-scoped events whose only readers are per-turn renderers. */
    const TURN_CLAIM_TYPES = new Set([
      'turn/start', 'turn/end', 'step/start', 'step/end', 'llm/retry', 'llm/retry-started', 'tool/call',
    ])

    /** Slash commands whose receipts are transcript chrome rather than context. */
    const RETAINED_COMMANDS = new Set(['compact'])

    /** Whether one event is a compaction lifecycle record or its checkpoint. */
    function isCompactionRecord(event) {
      if (!event) return false
      if (typeof event.type === 'string' && event.type.indexOf('compaction/') === 0) return true
      return event.type === 'user/message' && Boolean(event.data) && Boolean(event.data.source)
        && event.data.source.kind === 'compact-checkpoint'
    }

    /** Preamble the host writes on the replay copy of a compaction checkpoint. */
    const CHECKPOINT_PREAMBLE = 'This is an automatically generated checkpoint'
    const SUMMARY_OPEN = '<compacted-summary>'
    const SUMMARY_CLOSE = '</compacted-summary>'

    /** Whether one appended replay copy restores a compaction checkpoint. */
    function isCheckpointCopy(event) {
      if (!event || event.type !== 'user/message' || !event.data) return false
      if (event.surfaceOp !== 'append') return false
      const source = event.data.source
      if (source !== undefined && source !== null && source.kind === 'compact-checkpoint') return true
      const content = Array.isArray(event.data.content) ? event.data.content : []
      const first = content[0]
      return Boolean(first && first.type === 'text' && typeof first.text === 'string'
        && first.text.startsWith(CHECKPOINT_PREAMBLE))
    }

    /** The checkpoint summary embedded in one copied checkpoint message. */
    function checkpointCopySummary(event) {
      const content = event.data !== null && typeof event.data === 'object' && Array.isArray(event.data.content)
        ? event.data.content : []
      const text = content.map(block => block !== null && typeof block === 'object'
        && block.type === 'text' && typeof block.text === 'string' ? block.text : '').join('')
      const from = text.indexOf(SUMMARY_OPEN)
      if (from < 0) return null
      const start = from + SUMMARY_OPEN.length
      const end = text.indexOf(SUMMARY_CLOSE, start)
      const body = text.slice(start, end < 0 ? undefined : end).trim()
      return body === '' ? null : body
    }

    /** Card facts for one copied checkpoint: prefer the original summary event. */
    function checkpointCopyFacts(event, original, summaries) {
      const source = original === undefined || original.data === null || typeof original.data !== 'object'
        ? undefined : original.data.source
      const compactionId = source !== undefined && source !== null
        && source.kind === 'compact-checkpoint' && typeof source.compactionId === 'string'
        ? source.compactionId : undefined
      const summary = compactionId === undefined ? undefined : summaries.get(compactionId)
      const facts = summary === undefined ? undefined : compactionSummaryOf(summary)
      return {
        summary: facts === undefined || facts.summary === null
          ? checkpointCopySummary(event) : facts.summary,
        summaryEventSeq: facts === undefined ? null : facts.summaryEventSeq,
        itemCount: facts === undefined ? null : facts.shadowedItemCount,
        tokenCount: facts === undefined ? null : facts.shadowedTokenCount,
      }
    }

    /** Question replies are exclusively claimed by the host's questions UI. */
    function isQuestionReply(event) {
      const source = messageSource(event)
      return source !== undefined && source !== null && source.kind === 'user-question-reply'
    }

    /** Whether one seq falls inside a set of normalized spans. */
    function insideRanges(ranges, seq, surfaceOnly = false) {
      for (const range of ranges || []) {
        if (surfaceOnly && range.surface !== true) continue
        if (seq >= range.start && seq <= range.end) return true
      }
      return false
    }

    /** Claim the receipts of every slash command that is not context. */
    function claimCommandRecords(events, add, compactionCommands) {
      const names = new Map()
      for (const event of events) {
        if (event.type !== 'command/run') continue
        const data = event.data
        if (data === null || typeof data !== 'object' || typeof data.commandId !== 'string') continue
        names.set(data.commandId, data.name)
      }
      for (const event of events) {
        if (event.type !== 'command/run' && event.type !== 'command/done') continue
        const data = event.data
        if (data === null || typeof data !== 'object' || typeof data.commandId !== 'string') continue
        const name = names.get(data.commandId)
        if (typeof name !== 'string') continue
        if (name === 'compact') {
          // A compaction keeps its receipt only while it has no loaded checkpoint to show.
          if (compactionCommands.has(data.commandId)) add(event)
          continue
        }
        if (RETAINED_COMMANDS.has(name)) continue
        add(event)
      }
    }

    /** Compaction transaction one lifecycle record belongs to. */
    function compactionRecordId(event) {
      if (typeof event.type !== 'string' || event.type.indexOf('compaction/') !== 0) return undefined
      const data = event.data
      return data !== null && typeof data === 'object' && typeof data.compactionId === 'string'
        ? data.compactionId : undefined
    }

    /** Compaction transactions that reached their end record. */
    function settledCompactions(events) {
      const settled = new Set()
      for (const event of events) {
        if (event.type !== 'compaction/end') continue
        const compactionId = compactionRecordId(event)
        if (compactionId !== undefined) settled.add(compactionId)
      }
      return settled
    }

    /** Replacement checkpoint of one compaction: the surface slot the model's summary occupies. */
    function compactionCheckpoint(event) {
      if (event.type !== 'user/message') return undefined
      const op = event.surfaceOp
      if (op === undefined || op === 'append' || typeof op !== 'object' || op === null || op.op !== 'replace') return undefined
      const data = event.data
      const source = data === null || typeof data !== 'object' ? undefined : data.source
      if (source === undefined || source === null || source.kind !== 'compact-checkpoint') return undefined
      return {
        compactionId: typeof source.compactionId === 'string' ? source.compactionId : undefined,
        commandId: typeof source.sourceCommandId === 'string' ? source.sourceCommandId : undefined,
      }
    }

    /** Summary facts the native card displays, read from the compaction transaction. */
    function compactionSummaryOf(summary) {
      const data = summary === undefined || summary.data === null || typeof summary.data !== 'object'
        ? {} : summary.data
      const blocks = Array.isArray(data.summary) ? data.summary : []
      const text = blocks.map(block => block !== null && typeof block === 'object'
        && block.type === 'text' && typeof block.text === 'string' ? block.text : '').join('')
      return {
        summary: text.trim() === '' ? null : text,
        summaryEventSeq: summary === undefined ? null : summary.seq,
        shadowedItemCount: Array.isArray(data.shadowedSeqs)
          && data.shadowedSeqs.every(seq => Number.isSafeInteger(seq) && seq >= 0)
          ? data.shadowedSeqs.length : null,
        shadowedTokenCount: Number.isSafeInteger(data.shadowedTokenCount) && data.shadowedTokenCount >= 0
          ? data.shadowedTokenCount : null,
      }
    }

    /**
     * Cards for the compaction checkpoints of one loaded window, positioned at
     * the surface slot the summary occupies. The native card anchors at the
     * checkpoint's log seq, which is the end of the log when the compaction
     * ran; in actual history that would place the summary after the messages
     * the model sees after it.
     */
    function compactionCardsOf(events, fold) {
      const summaries = new Map()
      const records = new Map()
      for (const event of events) {
        if (event.type === 'compaction/summary' && event.data !== null && typeof event.data === 'object'
          && typeof event.data.compactionId === 'string') {
          summaries.set(event.data.compactionId, event)
        }
        const checkpoint = compactionCheckpoint(event)
        if (checkpoint === undefined) continue
        records.set(event.seq, { event, checkpoint })
      }
      const checkpoints = new Set(records.keys())
      const cards = new Map()
      // Cards sit where the model reads the summary: right after the previous
      // surface node, never at the checkpoint's own (later) log position.
      let previousCardAnchor
      for (let index = 0; index < fold.surface.length; index += 1) {
        const node = fold.surface[index]
        const record = records.get(node.seq)
        if (record === undefined) {
          previousCardAnchor = undefined
          continue
        }
        const previous = fold.surface[index - 1]
        const next = fold.surface[index + 1]
        const anchor = previousCardAnchor !== undefined ? previousCardAnchor + 0.5
          : previous !== undefined ? previous.seq + 0.5
            : next !== undefined ? next.seq - 0.5 : node.seq
        previousCardAnchor = anchor
        const summary = record.checkpoint.compactionId === undefined
          ? undefined : summaries.get(record.checkpoint.compactionId)
        cards.set(node.seq, {
          checkpointSeq: node.seq,
          anchor,
          data: { kind: 'compaction', seq: node.seq, time: record.event.time, ...compactionSummaryOf(summary) },
        })
      }
      return { checkpoints, cards }
    }

    /**
     * Claim every event actual history must not render.
     * @param input - durable events, the surface fold, turns, the foreign-claim predicate,
     * and the compaction commands whose checkpoint owns the re-anchored card.
     * @returns claimed event seqs.
     */
    function computeClaims({
      events, fold, turns, isForeign, represented = new Set(), compactionCommands = new Set(),
    }) {
      const surfaceSeq = new Set(fold.surface.map(node => node.seq))
      const shadowed = new Map()
      for (const item of fold.shadowed) shadowed.set(item.seq, item)
      const claims = new Set()
      const add = (event) => {
        if (claims.has(event.seq)) return
        if (represented.has(event.seq)) return
        if (isForeign(event)) return
        claims.add(event.seq)
      }

      const shadowedCallIds = new Set()
      const shadowedSteps = new Set()
      for (const event of events) {
        if (!shadowed.has(event.seq) || event.type !== 'assistant/message') continue
        const data = event.data
        if (data === null || typeof data !== 'object') continue
        if (typeof data.turn === 'number' && typeof data.step === 'number') {
          shadowedSteps.add(`${data.turn}:${data.step}`)
        }
        const content = data.message && Array.isArray(data.message.content) ? data.message.content : []
        for (const block of content) {
          if (block !== null && typeof block === 'object' && block.type === 'tool-call'
            && typeof block.id === 'string') shadowedCallIds.add(block.id)
        }
      }

      for (const event of events) {
        if (shadowed.has(event.seq)) {
          // A shadowed compaction checkpoint no longer sits on the surface; its
          // native/manual card would otherwise stay at its old log position.
          if (isClaimableSurface(event) || compactionCheckpoint(event) !== undefined) add(event)
          continue
        }
        if (event.type !== 'tool/call') continue
        const data = event.data
        if (data === null || typeof data !== 'object') continue
        const callId = typeof data.callId === 'string' ? data.callId : ''
        const stepKey = typeof data.turn === 'number' && typeof data.step === 'number'
          ? `${data.turn}:${data.step}` : ''
        if ((callId !== '' && shadowedCallIds.has(callId)) || (stepKey !== '' && shadowedSteps.has(stepKey))) {
          add(event)
        }
      }

      claimCommandRecords(events, add, compactionCommands)

      // A settled compaction keeps only its checkpoint card; a running one keeps its progress row.
      const settled = settledCompactions(events)
      for (const event of events) {
        if (settled.has(compactionRecordId(event))) add(event)
      }

      // A Turn keeps its chrome while a content row survives; a Turn left with
      // only prompt or replacement records would render as an empty shell.
      for (const turn of turns) {
        if (turn.endSeq === null) continue
        let visible = 0
        let shadowedCount = 0
        for (const event of turn.events) {
          if (event.surfaceOp === undefined || !CONTENT_SURFACE_TYPES.has(event.type)) continue
          if (surfaceSeq.has(event.seq)) {
            visible += 1
            continue
          }
          if (!shadowed.has(event.seq)) continue
          if (represented.has(event.seq)) visible += 1
          else if (isForeign(event)) visible += 1
          else shadowedCount += 1
        }
        if (visible > 0 || shadowedCount === 0) continue
        for (const event of turn.events) {
          if (TURN_CLAIM_TYPES.has(event.type)) add(event)
        }
      }
      return claims
    }

    /** Stable signature of one Session's computed claim state; empty when nothing is claimed. */
    function signatureOf(record) {
      const empty = TARGETS.every(target => record.claims.get(target).size === 0)
        && record.mirrors.size === 0 && record.show.size === 0
        && record.railHidden.size === 0 && record.markers.size === 0
      if (empty) return ''
      const parts = []
      for (const target of TARGETS) {
        const claimed = record.claims.get(target)
        parts.push(target + '=' + (claimed === undefined ? '' : [...claimed].sort((a, b) => a - b).join(',')))
      }
      parts.push('mirrors=' + [...record.mirrors.keys()].sort((a, b) => a - b).join(','))
      parts.push('show=' + [...record.show].sort((a, b) => a - b).join(','))
      parts.push('rail=' + [...record.railHidden].sort((a, b) => a - b).join(','))
      parts.push('markers=' + [...record.markers.keys()].sort((a, b) => a - b).map((seq) => {
        const marker = record.markers.get(seq)
        return [
          seq, marker.anchorSeq, marker.id,
          marker.summary === null || marker.summary === undefined ? '' : marker.summary,
          marker.itemCount, marker.tokenCount,
        ].join('@')
      }).join(','))
      return parts.join('#')
    }

    /** No-claim state, so an inactive record keeps stable empty maps. */
    function emptyClaims() {
      const claims = new Map()
      for (const target of TARGETS) claims.set(target, new Set())
      return claims
    }

    function emptyComputed() {
      return {
        claims: emptyClaims(),
        mirrors: new Map(),
        show: new Set(),
        markers: new Map(),
        railHidden: new Set(),
        hidden: 0,
        headCut: false,
        sourceCut: false,
        signature: '',
      }
    }

    /** Normalize one producer's semantic effects; invalid entries are ignored. */
    function normalizeEffects(effects) {
      const normalized = { hideRanges: [], mirrors: [], markers: [] }
      if (effects === undefined || effects === null) return normalized
      if (typeof effects !== 'object') throw new TypeError('gooftokenUi.history.setEffects expects an object or undefined')
      if (Array.isArray(effects.hideRanges)) {
        for (const range of effects.hideRanges) {
          if (range === null || typeof range !== 'object') continue
          if (!Number.isSafeInteger(range.start) || !Number.isSafeInteger(range.end)) continue
          if (range.start < 0 || range.end < range.start) continue
          normalized.hideRanges.push({ start: range.start, end: range.end, surface: range.surface === true })
        }
      }
      if (Array.isArray(effects.mirrors)) {
        for (const mirror of effects.mirrors) {
          if (mirror === null || typeof mirror !== 'object') continue
          if (!Number.isSafeInteger(mirror.copySeq) || mirror.copySeq < 0) continue
          const originalSeq = Number.isSafeInteger(mirror.originalSeq) && mirror.originalSeq >= 0
            ? mirror.originalSeq : undefined
          normalized.mirrors.push({ copySeq: mirror.copySeq, originalSeq })
        }
      }
      if (Array.isArray(effects.markers)) {
        for (const marker of effects.markers) {
          if (marker === null || typeof marker !== 'object') continue
          if (!Number.isSafeInteger(marker.checkpointSeq) || marker.checkpointSeq < 0) continue
          if (typeof marker.anchorSeq !== 'number' || !Number.isFinite(marker.anchorSeq) || marker.anchorSeq < 0) continue
          normalized.markers.push({
            id: typeof marker.id === 'string' && marker.id !== '' ? marker.id : `compaction:${marker.checkpointSeq}`,
            checkpointSeq: marker.checkpointSeq,
            anchorSeq: marker.anchorSeq,
          })
        }
      }
      return normalized
    }

    /** Build the native compaction node one marker describes. */
    function buildCompactionNode(marker, context) {
      return {
        key: context.key,
        kind: 'compaction',
        id: context.id,
        target: 'chat',
        anchorSeq: marker.anchorSeq,
        location: { kind: 'session' },
        visibility: 'visible',
        data: {
          kind: 'compaction',
          seq: marker.checkpointSeq,
          time: marker.time,
          summary: marker.summary ?? null,
          summaryEventSeq: marker.summaryEventSeq ?? null,
          shadowedItemCount: marker.itemCount ?? null,
          shadowedTokenCount: marker.tokenCount ?? null,
        },
      }
    }

    /**
     * Ask the live Definition registry whether another plugin exclusively
     * claims one event on the same target, so two claims never collide.
     */
    function createForeignProbe(ctx) {
      const conversation = ctx.uiConversation
      const registry = conversation && conversation.events
      const forEvent = registry !== undefined && registry !== null && typeof registry.forEvent === 'function'
        ? eventType => registry.forEvent(eventType)
        : null
      let checking = false
      return {
        available: forEvent !== null,
        check(event, target) {
          if (forEvent === null || checking) return false
          checking = true
          try {
            let routes
            try {
              routes = forEvent(event.type)
            } catch {
              return true
            }
            if (routes === undefined || routes === null) return false
            for (const route of routes) {
              const definition = route && route.definition
              if (definition === undefined || definition === null || typeof definition.kind !== 'string') continue
              if (definition.kind.startsWith(KIND_PREFIX)) continue
              if (definition.target !== undefined && definition.target !== target) continue
              let match
              try {
                match = route.match(event)
              } catch {
                return true
              }
              if (match !== null && typeof match === 'object' && match.exclusive === true) return true
            }
            return false
          } finally {
            checking = false
          }
        },
      }
    }

    /**
     * Build the shared history service over the live Session and Conversation
     * registries. Producers only call `setActualHistory` / `setEffects`.
     * @param ctx - browser root context.
     * @returns the `gooftokenUi` service.
     */
    function createService(ctx) {
      const probe = createForeignProbe(ctx)
      const state = {
        sessions: new Map(),
        eventSessions: new WeakMap(),
        disposed: false,
      }
      /** @type {WeakMap<object, {getSnapshot: Function, subscribe: Function}>} */
      const railFaces = new WeakMap()
      /** @type {WeakMap<object, {getSnapshot: Function, subscribe: Function}>} */
      const statsFaces = new WeakMap()
      const decoratedStores = new WeakSet()
      /** @type {Array<() => void>} */
      const restorers = []
      let railListeners = new Set()
      let railVersion = 0
      let railQueued = false
      /** @type {Array<() => void>} */
      let disposers = []
      let installedSignature = ''
      let queued = false
      let listDispose = undefined
      let retryTimer = undefined
      let retries = 0

      /** The record's merged semantic effects, owner order preserving the latest write. */
      const mergedEffects = (record) => {
        const ranges = []
        const mirrors = new Map()
        const markers = new Map()
        for (const effects of record.effects.values()) {
          for (const range of effects.hideRanges) ranges.push(range)
          for (const mirror of effects.mirrors) mirrors.set(mirror.copySeq, mirror.originalSeq)
          for (const marker of effects.markers) markers.set(marker.checkpointSeq, marker)
        }
        return { ranges, mirrors, markers }
      }

      /** Turn-start seqs actual history claimed, plus rewind surface spans. */
      const railHidesOf = (record, ahClaims, ranges) => {
        const hidden = new Set()
        const turnStarts = new Set()
        if (record.binding !== undefined) {
          for (const entry of record.binding.eventSource.getSnapshot().entries) {
            if (entry.type !== 'event' || entry.event.type !== 'turn/start') continue
            turnStarts.add(entry.event.seq)
          }
        }
        for (const seq of turnStarts) {
          if (ahClaims !== undefined && ahClaims.has(seq)) hidden.add(seq)
          else if (insideRanges(ranges, seq, true)) hidden.add(seq)
        }
        return hidden
      }

      /** Recompute one Session's native claim state from its window and producer effects. */
      const recompute = (record) => {
        const empty = emptyComputed()
        if (record.binding === undefined) {
          Object.assign(record, empty)
          record.hiddenStore.set(0)
          return
        }
        const window = record.binding.eventSource.getSnapshot()
        const events = []
        for (const entry of window.entries) {
          if (entry.type === 'event') events.push(entry.event)
        }
        for (const event of events) state.eventSessions.set(event, record.sessionId)
        if (events.length === 0) {
          Object.assign(record, empty)
          record.hiddenStore.set(0)
          return
        }
        const merged = mergedEffects(record)
        const claims = emptyClaims()
        const mirrors = new Map(merged.mirrors)
        const show = new Set()
        const markers = new Map()
        const bySeq = new Map()
        for (const event of events) bySeq.set(event.seq, event)
        let hidden = 0
        let headCut = false
        let sourceCut = false
        let ahClaims

        // Rewind's canonical spans: hide every loaded event inside them. A plain
        // span keeps compaction lifecycle records native; only a surface span
        // hides them too.
        for (const range of merged.ranges) {
          for (const event of events) {
            if (event.seq < range.start || event.seq > range.end) continue
            if (isQuestionReply(event)) continue
            if (isCompactionRecord(event) && range.surface !== true) continue
            claims.get('chat').add(event.seq)
            claims.get('trajectory').add(event.seq)
          }
        }

        if (record.actualHistory) {
          const fold = foldSurface(events)
          headCut = fold.headCut
          const turns = attributeTurns(events)
          const compaction = compactionCardsOf(events, fold)
          const compactionCommands = new Set()
          for (const event of events) {
            if (!compaction.checkpoints.has(event.seq)) continue
            if (probe.check(event, 'chat')) {
              compaction.checkpoints.delete(event.seq)
              compaction.cards.delete(event.seq)
              continue
            }
            const checkpoint = compactionCheckpoint(event)
            if (checkpoint !== undefined && checkpoint.commandId !== undefined) {
              compactionCommands.add(checkpoint.commandId)
            }
          }

          const surfaceSeqs = new Set(fold.surface.map(node => node.seq))
          const surface = new Set()
          const represented = new Set()
          for (const node of fold.surface) {
            const event = bySeq.get(node.seq)
            if (!isShowableSurface(event)) continue
            surface.add(node.seq)
            const original = mirrors.get(node.seq)
            if (original === undefined || !bySeq.has(original)) continue
            // The native Chat renders an append-origin row for the original, so a
            // user copy keeps its original as the visible row. Any other copy
            // renders itself; its original is claimed instead.
            const copy = bySeq.get(node.seq)
            // A replacement-origin user copy has no row the native Chat can
            // render, so its original stays visible (legacy replay logs).
            if (copy.surfaceOp !== 'append' && copy.type === 'user/message'
              && !surfaceSeqs.has(original)) represented.add(original)
            // Legacy append copies rewrote every user source to `user`, which
            // would render injected context as empty user bubbles; keep the
            // original row, whose source still names the context producer.
            if (copy.surfaceOp === 'append' && copy.type === 'user/message'
              && !isCheckpointCopy(copy)) {
              const originalEvent = bySeq.get(original)
              const originalSource = originalEvent === undefined || originalEvent.data === null
                || typeof originalEvent.data !== 'object' ? undefined : originalEvent.data.source
              const copySource = copy.data === null || typeof copy.data !== 'object' ? undefined : copy.data.source
              if (originalSource !== undefined && originalSource !== null && copySource !== undefined
                && copySource !== null && originalSource.kind !== copySource.kind) represented.add(original)
            }
          }
          const copies = new Set()
          for (const copySeq of mirrors.keys()) {
            if (surface.has(copySeq)) copies.add(copySeq)
          }
          // A copy whose original is represented stays hidden; every other copy
          // renders in place of the replaced original so the model order holds.
          for (const copySeq of copies) {
            if (represented.has(mirrors.get(copySeq))) surface.delete(copySeq)
          }

          // Legacy replay envelopes put every copy in one synthetic step.
          // The native Chat keys one Assistant node per turn:step, so copies
          // that ultimately restore different turns collapse into the last
          // one. Show the represented originals for such envelopes instead;
          // new envelopes use one step per restored turn and never enter here.
          const positions = new Map()
          const turnOf = new Map()
          let openTurn
          let openStep
          for (const event of events) {
            if (event.type === 'turn/start' && event.data !== null && typeof event.data === 'object'
              && typeof event.data.turn === 'number') {
              openTurn = event.data.turn
              openStep = undefined
            }
            if (event.type === 'step/start' && event.data !== null && typeof event.data === 'object'
              && typeof event.data.step === 'number') openStep = event.data.step
            if (openTurn !== undefined) {
              turnOf.set(event.seq, openTurn)
              if (openStep !== undefined) positions.set(event.seq, `${openTurn}:${openStep}`)
            }
            if (event.type === 'step/end') openStep = undefined
            if (event.type === 'turn/end' && event.data !== null && typeof event.data === 'object'
              && event.data.turn === openTurn) {
              openTurn = undefined
              openStep = undefined
            }
          }
          const stepOrigins = new Map()
          for (const seq of surface) {
            const copy = bySeq.get(seq)
            if (copy === undefined || copy.type !== 'assistant/message' || !mirrors.has(seq)) continue
            const synthetic = `${copy.data.turn}:${copy.data.step}`
            const origin = replayLogicalKey(copy, bySeq, positions, turnOf)
            if (origin === undefined) continue
            let origins = stepOrigins.get(synthetic)
            if (origins === undefined) {
              origins = new Set()
              stepOrigins.set(synthetic, origins)
            }
            origins.add(origin)
          }
          const collapsedSteps = new Set()
          const collapsedTurns = new Set()
          for (const [key, origins] of stepOrigins) {
            if (origins.size < 2) continue
            collapsedSteps.add(key)
            collapsedTurns.add(Number(key.split(':')[0]))
          }
          if (collapsedSteps.size > 0) {
            // A checkpoint copy takes its own model position as the native
            // compaction card. Its turn still needs the collapse fix, so keep
            // the first restored exchange in place and move every later one
            // back to its original rows.
            const checkpointTurns = new Set()
            for (const seq of surface) {
              if (!isCheckpointCopy(bySeq.get(seq))) continue
              const turn = turnOf.get(seq)
              if (turn !== undefined) checkpointTurns.add(turn)
            }
            for (const seq of [...surface]) {
              const copy = bySeq.get(seq)
              if (copy === undefined || !mirrors.has(seq) || isCheckpointCopy(copy)) continue
              const turn = turnOf.get(seq)
              if (turn === undefined || !collapsedTurns.has(turn) || checkpointTurns.has(turn)) continue
              const source = replayLoadedSource(copy, bySeq)
              if (source === undefined || source === copy) continue
              represented.add(source.seq)
              // A deepest loaded source can itself be a replay copy; surface
              // membership keeps the mirror rule from hiding it below.
              surface.add(source.seq)
              surface.delete(seq)
            }
            // Mixed turns: the native Chat renders only the last Assistant of
            // one turn:step. Keep the first restored exchange visible there and
            // show the later exchanges at their original rows instead.
            for (const stepKey of collapsedSteps) {
              const turn = Number(stepKey.split(':')[0])
              if (!checkpointTurns.has(turn)) continue
              const groups = new Map()
              for (const seq of surface) {
                const copy = bySeq.get(seq)
                if (copy === undefined || !mirrors.has(seq) || isCheckpointCopy(copy)) continue
                if (positions.get(seq) !== stepKey) continue
                const origin = replayLogicalKey(copy, bySeq, positions, turnOf)
                const group = origin === undefined ? `seq:${seq}` : origin
                let members = groups.get(group)
                if (members === undefined) {
                  members = { copies: [], replies: 0 }
                  groups.set(group, members)
                }
                members.copies.push(seq)
                if (copy.type === 'assistant/message') members.replies += 1
              }
              const ordered = [...groups.values()]
              let keep = ordered.findIndex(members => members.replies > 0)
              if (keep < 0) keep = 0
              for (const [index, members] of ordered.entries()) {
                if (index === keep) continue
                for (const seq of members.copies) {
                  const copy = bySeq.get(seq)
                  const source = copy === undefined ? undefined : replayLoadedSource(copy, bySeq)
                  if (source === undefined || source === copy) {
                    // A paged window may start after the rows this copy
                    // restores; leave it for the source page to resolve.
                    if (copy !== undefined) sourceCut = true
                    continue
                  }
                  represented.add(source.seq)
                  surface.add(source.seq)
                  surface.delete(seq)
                }
              }
            }
          }

          // A collapsed legacy envelope can only be represented from events
          // that are still loaded; a paged window may start after the copies'
          // sources. Flag a source cut so the session pages older history in.
          const assistantSteps = new Map()
          for (const seq of surface) {
            const event = bySeq.get(seq)
            if (event === undefined || event.type !== 'assistant/message' || !mirrors.has(seq)) continue
            const key = `${event.data.turn}:${event.data.step}`
            assistantSteps.set(key, (assistantSteps.get(key) ?? 0) + 1)
          }
          for (const seq of surface) {
            const event = bySeq.get(seq)
            if (event === undefined || event.type !== 'assistant/message' || !mirrors.has(seq)) continue
            const key = `${event.data.turn}:${event.data.step}`
            if ((assistantSteps.get(key) ?? 0) < 2) continue
            for (const origin of replayChainSeqs(event)) {
              if (bySeq.has(origin)) continue
              sourceCut = true
              break
            }
            if (sourceCut) break
          }

          // A restored compaction checkpoint is a surface message the model
          // reads; render it as the native card instead of a raw user bubble.
          const summaries = new Map()
          for (const event of events) {
            if (event.type !== 'compaction/summary') continue
            const compactionId = event.data === null || typeof event.data !== 'object'
              ? undefined : event.data.compactionId
            if (typeof compactionId === 'string') summaries.set(compactionId, event)
          }
          for (const copySeq of surface) {
            const copy = bySeq.get(copySeq)
            if (!isCheckpointCopy(copy)) continue
            const original = mirrors.get(copySeq)
            const facts = checkpointCopyFacts(copy, original === undefined ? undefined : bySeq.get(original), summaries)
            markers.set(copySeq, {
              id: `compaction:${copySeq}`,
              checkpointSeq: copySeq,
              anchorSeq: copySeq,
              time: copy.time,
              summary: facts.summary,
              summaryEventSeq: facts.summaryEventSeq,
              itemCount: facts.itemCount,
              tokenCount: facts.tokenCount,
              // Chat renders the card; the Trajectory view has request-based
              // compaction sections, so it hides the copied checkpoint text.
              copy: true,
            })
          }

          const ahChat = new Set()
          for (const target of TARGETS) {
            const isForeign = (event) => isForeignEvent(event, target, probe)
            const targetClaims = computeClaims({
              events, fold, turns, isForeign, represented, compactionCommands,
            })
            for (const seq of targetClaims) claims.get(target).add(seq)
            if (target === 'chat') for (const seq of targetClaims) ahChat.add(seq)
          }
          ahClaims = ahChat
          for (const item of fold.shadowed) {
            if (ahClaims.has(item.seq)) hidden += 1
          }
          for (const seq of surface) show.add(seq)

          // A producer's explicit marker for the same checkpoint replaces
          // the surface-slot card below.
          for (const [seq, card] of compaction.cards) {
            markers.set(seq, {
              id: `compaction:${seq}`,
              checkpointSeq: seq,
              anchorSeq: card.anchor,
              time: card.data.time,
              summary: card.data.summary,
              summaryEventSeq: card.data.summaryEventSeq,
              itemCount: card.data.shadowedItemCount,
              tokenCount: card.data.shadowedTokenCount,
            })
          }
        }

        // Producer-owned markers: explicit compaction cards keep their own
        // semantic anchor and outrank the computed surface-slot card. The card
        // facts stay native data this adapter reads from the log.
        if (merged.markers.size > 0) {
          const summaries = new Map()
          for (const event of events) {
            if (event.type !== 'compaction/summary') continue
            const compactionId = event.data === null || typeof event.data !== 'object' ? undefined : event.data.compactionId
            if (typeof compactionId === 'string') summaries.set(compactionId, event)
          }
          for (const [seq, marker] of merged.markers) {
            if (claims.get('chat').has(seq)) continue
            const event = bySeq.get(seq)
            if (event === undefined) continue
            const checkpoint = compactionCheckpoint(event)
            if (checkpoint === undefined) continue
            const summary = checkpoint.compactionId === undefined ? undefined : summaries.get(checkpoint.compactionId)
            const facts = compactionSummaryOf(summary)
            markers.set(seq, {
              ...marker,
              time: event.time,
              summary: facts.summary,
              summaryEventSeq: facts.summaryEventSeq,
              itemCount: facts.shadowedItemCount,
              tokenCount: facts.shadowedTokenCount,
            })
          }
        }
        // A checkpoint a hide already removed must not render a card either.
        for (const seq of [...markers.keys()]) {
          if (claims.get('chat').has(seq)) markers.delete(seq)
        }

        const railHidden = railHidesOf(record, ahClaims, merged.ranges)
        Object.assign(record, {
          claims,
          mirrors,
          show,
          markers,
          railHidden,
          hidden,
          headCut,
          sourceCut,
        })
        record.hiddenStore.set(hidden)
        record.signature = signatureOf(record)
      }

      /** Page older history until every collapsed copy's source is loaded. */
      function maybeRevealSources(record) {
        if (state.disposed || !record.actualHistory || !record.sourceCut || record.sourceBusy) return
        if (record.historyRevealBusy) return
        const binding = record.binding
        const session = binding === undefined ? undefined : binding.session
        if (binding === undefined || session === undefined || typeof session.loadOlder !== 'function') return
        if (binding.eventSource.getSnapshot().hasMore !== true) return
        record.sourceBusy = true
        void (async () => {
          try {
            for (let page = 0; page < 24; page += 1) {
              if (state.disposed || !record.sourceCut) break
              if (binding.eventSource.getSnapshot().hasMore !== true) break
              const before = binding.eventSource.getSnapshot()
              await session.loadOlder()
              const after = binding.eventSource.getSnapshot()
              if (after.entries.length === before.entries.length && after.hasMore === before.hasMore) break
            }
          } catch {
            // A refused page leaves the current window; the next change retries.
          } finally {
            record.sourceBusy = false
          }
        })()
      }

      /** Coalesce rail consumers into one notification. */
      const bumpRail = () => {
        railVersion += 1
        if (railQueued) return
        railQueued = true
        queueMicrotask(() => {
          railQueued = false
          for (const listener of [...railListeners]) {
            try {
              listener()
            } catch (error) {
              console.error('[gooftoken-ui] rail listener failed', error)
            }
          }
        })
      }

      /**
       * Filter one Session's whole-log outline; keep the input array when nothing hides.
       * @param sessionId - Session owning the outline.
       * @param entries - raw projection value.
       * @returns visible entries.
       */
      function filterTurnOutline(sessionId, entries) {
        if (!Array.isArray(entries)) return entries
        const record = state.sessions.get(sessionId)
        if (record === undefined || record.railHidden.size === 0) return entries
        let kept
        for (let index = 0; index < entries.length; index += 1) {
          const entry = entries[index]
          if (entry === null || typeof entry !== 'object' || !record.railHidden.has(entry.seq)) {
            if (kept !== undefined) kept.push(entry)
            continue
          }
          if (kept === undefined) kept = entries.slice(0, index)
        }
        return kept === undefined ? entries : kept
      }

      /** Wrap one projection face with Turn filtering and rail notifications. */
      function railFaceOf(sessionId, face) {
        let wrapped = railFaces.get(face)
        if (wrapped !== undefined) return wrapped
        let raw
        let version = -1
        let current
        wrapped = {
          getSnapshot() {
            const next = face.getSnapshot()
            if (next === raw && version === railVersion) return current
            raw = next
            version = railVersion
            current = filterTurnOutline(sessionId, next)
            return current
          },
          subscribe(listener) {
            const offRaw = face.subscribe(listener)
            railListeners.add(listener)
            return () => {
              offRaw()
              railListeners.delete(listener)
            }
          },
        }
        railFaces.set(face, wrapped)
        return wrapped
      }

      /** Wrap one sessionStats projection face so internal replay turns do not count. */
      function statsFaceOf(binding, face) {
        let wrapped = statsFaces.get(face)
        if (wrapped !== undefined) return wrapped
        let raw
        let key = ''
        let current
        const internal = () => {
          const entries = binding.eventSource === undefined
            ? [] : binding.eventSource.getSnapshot().entries
          const turns = new Set()
          let steps = 0
          for (const entry of entries) {
            const event = entry && entry.event
            if (!event || !event.data || typeof event.data.turn !== 'number') continue
            if (event.type === 'turn/start' && event.data.rewindReplay === true) turns.add(event.data.turn)
            else if (event.type === 'step/end' && turns.has(event.data.turn)) steps += 1
          }
          return { turns: turns.size, steps }
        }
        wrapped = {
          getSnapshot() {
            const next = face.getSnapshot()
            const now = internal()
            const signature = String(now.turns) + ':' + String(now.steps)
            if (next === raw && signature === key) return current
            raw = next
            key = signature
            current = next === undefined || next === null ? next : {
              ...next,
              turns: Math.max(0, next.turns - now.turns),
              steps: Math.max(0, next.steps - now.steps),
            }
            return current
          },
          subscribe: listener => face.subscribe(listener),
        }
        statsFaces.set(face, wrapped)
        return wrapped
      }

      /** Decorate one Session binding's projection seat once. */
      function decorateBinding(binding) {
        if (binding === undefined || binding === null) return
        const projections = binding.session !== undefined && binding.session !== null
          ? binding.session.projections
          : undefined
        if (projections === undefined || projections === null || typeof projections.faceOf !== 'function') return
        if (decoratedStores.has(projections)) return
        decoratedStores.add(projections)
        const originalFaceOf = projections.faceOf
        const patchedFaceOf = function (key) {
          const face = originalFaceOf.call(this, key)
          if (key === 'turnOutline') return railFaceOf(binding.sessionId, face)
          if (key === 'sessionStats') return statsFaceOf(binding, face)
          return face
        }
        projections.faceOf = patchedFaceOf
        restorers.push(() => {
          if (projections.faceOf === patchedFaceOf) projections.faceOf = originalFaceOf
        })
      }

      /** Decorate bindings returned by the Session seat, and those already live. */
      function installSessions() {
        const sessions = ctx.sessions
        if (sessions === undefined || sessions === null || typeof sessions.binding !== 'function') return
        const originalBinding = sessions.binding
        const patchedBinding = function (id) {
          const binding = originalBinding.call(this, id)
          decorateBinding(binding)
          return binding
        }
        sessions.binding = patchedBinding
        restorers.push(() => {
          if (sessions.binding !== patchedBinding) return
          try {
            delete sessions.binding
          } catch {
            sessions.binding = originalBinding
          }
        })
        const list = sessions.list !== undefined && sessions.list !== null
          ? sessions.list.getSnapshot()
          : undefined
        const ids = list !== undefined && list !== null && Array.isArray(list.ids)
          ? list.ids
          : list !== undefined && list !== null && Array.isArray(list.items)
            ? list.items.map(item => item !== null && typeof item === 'object' ? item.sessionId : undefined)
            : []
        for (const id of ids) {
          if (typeof id !== 'string') continue
          decorateBinding(originalBinding.call(sessions, id))
        }
      }

      /** Install the one Definition per target from the current computed state. */
      function install() {
        for (const dispose of disposers.splice(0)) {
          try {
            dispose()
          } catch (error) {
            console.error('[gooftoken-ui] definition dispose failed', error)
          }
        }
        if (state.disposed || installedSignature === '') return
        for (const target of TARGETS) disposers.push(ctx.uiConversation.events.register(definitionOf(target)))
      }

      /** One Definition claims this service's computed decisions for one target. */
      function definitionOf(target) {
        const winners = new WeakMap()
        const failed = new Set()
        const decide = (event) => {
          const sessionId = state.eventSessions.get(event)
          if (sessionId === undefined) return null
          const record = state.sessions.get(sessionId)
          if (record === undefined) return null
          if (record.claims.get(target).has(event.seq)) {
            if (isForeignEvent(event, target, probe)) return null
            return { kind: 'hide' }
          }
          if (target === 'chat' && record.markers.has(event.seq)) {
            if (probe.check(event, 'chat')) return null
            return { kind: 'mark', marker: record.markers.get(event.seq) }
          }
          if (target !== 'chat' && record.markers.get(event.seq)?.copy === true) {
            if (isForeignEvent(event, target, probe)) return null
            return { kind: 'hide' }
          }
          if (record.mirrors.has(event.seq) && !record.show.has(event.seq)) {
            if (isForeignEvent(event, target, probe)) return null
            return { kind: 'hide' }
          }
          return null
        }
        return {
          kind: KIND_PREFIX + target,
          target,
          match(event) {
            const decision = decide(event)
            if (decision === null) {
              winners.delete(event)
              return null
            }
            if (decision.kind === 'hide') {
              winners.set(event, { kind: 'hide' })
              return { id: `hidden:${String(event.seq)}`, role: 'start', exclusive: true }
            }
            winners.set(event, { kind: 'mark', marker: decision.marker })
            return { id: `mark:${String(decision.marker.id)}`, role: 'start', exclusive: true }
          },
          start: (_context, match) => winners.get(match.event) ?? null,
          update: context => context.state,
          buildViewNode(context) {
            const state = context.state
            if (state === undefined || state === null || state.kind !== 'mark') return null
            try {
              return buildCompactionNode(state.marker, context)
            } catch (error) {
              if (!failed.has(state)) {
                failed.add(state)
                console.error('[gooftoken-ui] compaction card build failed', error)
              }
              return null
            }
          },
        }
      }

      /** Force one Definition reinstall when the computed state changed. */
      const scheduleInstall = () => {
        if (queued || state.disposed) return
        queued = true
        queueMicrotask(() => {
          queued = false
          if (state.disposed) return
          const parts = []
          for (const record of state.sessions.values()) {
            if (record.signature === '') continue
            parts.push(record.sessionId + ':' + record.signature)
          }
          parts.sort()
          const next = parts.join('\n')
          if (next === installedSignature) return
          installedSignature = next
          install()
        })
      }

      const bindRecord = (record) => {
        const binding = ctx.sessions.binding(record.sessionId)
        if (binding === undefined) return
        if (record.binding === binding) return
        if (record.unsubscribe !== undefined) record.unsubscribe()
        record.binding = binding
        record.revision = -1
        record.unsubscribe = binding.eventSource.subscribe(() => { onWindow(record) })
        onWindow(record)
      }

      const onWindow = (record) => {
        const binding = record.binding
        if (binding === undefined) return
        const window = binding.eventSource.getSnapshot()
        if (window.revision === record.revision) return
        record.revision = window.revision
        const change = window.change
        const durable = change === undefined || change === null || change.kind !== 'append'
          || (Array.isArray(change.entries) && change.entries.some(entry => entry.type === 'event'))
        if (!durable) return
        for (const entry of window.entries) {
          if (entry.type === 'event') state.eventSessions.set(entry.event, record.sessionId)
        }
        recompute(record)
        maybeRevealSources(record)
        bumpRail()
        scheduleInstall()
      }

      /** Only a retained Session renders the toggle, so only it needs a binding retry. */
      const isRetained = (summary) => Boolean(summary && summary.retainedBy
        && Object.values(summary.retainedBy).some(count => count > 0))

      const syncAll = () => {
        if (state.disposed) return
        const snapshot = ctx.sessions.list.getSnapshot()
        const byId = snapshot !== undefined && snapshot !== null && snapshot.byId !== undefined
          ? snapshot.byId : {}
        const listed = Object.keys(byId).length > 0
          ? Object.keys(byId)
          : snapshot !== undefined && snapshot !== null && Array.isArray(snapshot.ids) ? snapshot.ids : []
        const wanted = new Set(listed)
        let missing = false
        for (const sessionId of listed) {
          const record = recordOf(sessionId)
          bindRecord(record)
          if (record.binding === undefined && isRetained(byId[sessionId])) missing = true
        }
        for (const [sessionId, record] of state.sessions) {
          if (wanted.has(sessionId)) continue
          if (record.unsubscribe !== undefined) record.unsubscribe()
          state.sessions.delete(sessionId)
          bumpRail()
          scheduleInstall()
        }
        if (!missing) {
          retries = 0
          return
        }
        if (retryTimer !== undefined || retries >= MAX_RETRIES) return
        retries += 1
        retryTimer = setTimeout(() => {
          retryTimer = undefined
          syncAll()
        }, RETRY_DELAY_MS)
      }

      const createRecord = (sessionId) => {
        const record = {
          sessionId,
          binding: undefined,
          revision: -1,
          unsubscribe: undefined,
          actualHistory: false,
          historyRevealBusy: false,
          effects: new Map(),
          claims: emptyClaims(),
          mirrors: new Map(),
          show: new Set(),
          markers: new Map(),
          railHidden: new Set(),
          sourceCut: false,
          sourceBusy: false,
          signature: '',
          hiddenStore: createStore(0),
        }
        state.sessions.set(sessionId, record)
        bindRecord(record)
        return record
      }

      const recordOf = (sessionId) => {
        const record = state.sessions.get(sessionId)
        if (record !== undefined) {
          if (record.binding === undefined) bindRecord(record)
          return record
        }
        return createRecord(sessionId)
      }

      const changed = (record) => {
        recompute(record)
        maybeRevealSources(record)
        bumpRail()
        scheduleInstall()
      }

      /**
       * Load the current surface boundary when a user turns actual history on
       * while only the post-compaction tail is loaded. Without this page the
       * loaded window is already actual history and the toggle has nothing to
       * switch; one or two older pages usually expose the last checkpoint.
       */
      const revealBoundary = (record) => {
        if (state.disposed || record.historyRevealBusy) return
        if (record.hidden > 0 && !record.headCut) return
        const binding = record.binding
        if (binding === undefined) return
        const session = binding.session
        if (session === undefined || typeof session.loadOlder !== 'function') return
        if (binding.eventSource.getSnapshot().hasMore !== true) return
        record.historyRevealBusy = true
        void (async () => {
          try {
            for (let page = 0; page < 8; page += 1) {
              if (state.disposed) break
              if (binding.eventSource.getSnapshot().hasMore !== true) break
              if (record.hidden > 0 && !record.headCut) break
              if (page > 0 && record.hidden === 0 && record.markers.size > 0 && !record.headCut) break
              if (page >= 3 && record.hidden === 0) break
              const before = binding.eventSource.getSnapshot()
              await session.loadOlder()
              const after = binding.eventSource.getSnapshot()
              if (after.entries.length === before.entries.length && after.hasMore === before.hasMore) break
            }
          } catch {
            // A refused page leaves the declared mode in place; the next window change retries.
          } finally {
            record.historyRevealBusy = false
            maybeRevealSources(record)
          }
        })()
      }

      const service = {
        /**
         * Declare whether one Session shows the history the model actually sees.
         * @param sessionId - Session identity.
         * @param enabled - whether actual history is active.
         */
        setActualHistory(sessionId, enabled, options) {
          if (state.disposed) return
          if (typeof sessionId !== 'string' || sessionId === '') {
            throw new TypeError('gooftokenUi.history.setActualHistory expects a session id')
          }
          const record = recordOf(sessionId)
          const next = enabled === true
          if (record.actualHistory === next) return
          record.actualHistory = next
          changed(record)
          if (next && options !== null && typeof options === 'object' && options.reveal === true) {
            revealBoundary(record)
          }
        },
        /**
         * Replace one producer's semantic history effects for one Session.
         * `undefined` clears them.
         * @param owner - diagnostic producer name.
         * @param sessionId - Session identity.
         * @param effects - hide ranges, mirror copies and compaction markers.
         */
        setEffects(owner, sessionId, effects) {
          if (state.disposed) return
          if (typeof owner !== 'string' || owner === '') {
            throw new TypeError('gooftokenUi.history.setEffects expects an owner')
          }
          if (typeof sessionId !== 'string' || sessionId === '') {
            throw new TypeError('gooftokenUi.history.setEffects expects a session id')
          }
          const record = recordOf(sessionId)
          if (effects === undefined || effects === null) {
            if (!record.effects.has(owner)) return
            record.effects.delete(owner)
          } else {
            record.effects.set(owner, normalizeEffects(effects))
          }
          changed(record)
        },
        /**
         * Live number of loaded shadowed rows actual history currently hides.
         * @param sessionId - Session identity.
         * @returns identity-stable observable number.
         */
        hiddenCount(sessionId) {
          return recordOf(sessionId).hiddenStore
        },
        dispose() {
          if (state.disposed) return
          state.disposed = true
          if (retryTimer !== undefined) clearTimeout(retryTimer)
          if (listDispose !== undefined) listDispose()
          railListeners.clear()
          for (const record of state.sessions.values()) {
            if (record.unsubscribe !== undefined) record.unsubscribe()
          }
          state.sessions.clear()
          for (const restore of restorers.splice(0)) {
            try {
              restore()
            } catch (error) {
              console.error('[gooftoken-ui] session restore failed', error)
            }
          }
          for (const dispose of disposers.splice(0)) {
            try {
              dispose()
            } catch (error) {
              console.error('[gooftoken-ui] definition dispose failed', error)
            }
          }
        },
      }

      installSessions()
      listDispose = ctx.sessions.list.subscribe(syncAll)
      syncAll()
      return service
    }

    /** Minimal observable store used for the live hidden count. */
    function createStore(initial) {
      let value = initial
      const listeners = new Set()
      return {
        getSnapshot: () => value,
        subscribe: (listener) => {
          listeners.add(listener)
          return () => { listeners.delete(listener) }
        },
        set: (next) => {
          if (Object.is(next, value)) return
          value = next
          for (const listener of [...listeners]) listener()
        },
      }
    }

    /** Visible time of one library toast before its fade-out starts. */
    const TOAST_HOLD_MS = 4500
    /** Errors stay up longer. */
    const TOAST_ERROR_HOLD_MS = 7000
    /** Fade-out animation length; the store unmounts after it. */
    const TOAST_FADE_MS = 1000

    /**
     * The library's single bottom toast. A later show replaces the current one.
     * Producers pass final localized text; timing and markup stay here. Hovering
     * the card freezes the countdown through pause()/resume().
     */
    function createToastStore() {
      let current = null
      let seq = 0
      let timer = null
      let deadline = 0
      let remaining = null
      let held = false
      const listeners = new Set()
      const publish = () => { for (const listener of [...listeners]) listener() }
      const clearTimer = () => {
        if (timer !== null) clearTimeout(timer)
        timer = null
      }
      const settle = () => {
        timer = null
        current = null
        held = false
        publish()
      }
      const schedule = (ms) => {
        clearTimer()
        deadline = Date.now() + ms
        remaining = null
        timer = setTimeout(settle, ms)
      }
      const dismiss = () => {
        clearTimer()
        remaining = null
        held = false
        if (current === null) return
        current = null
        publish()
      }
      return {
        subscribe(listener) {
          listeners.add(listener)
          return () => { listeners.delete(listener) }
        },
        getSnapshot: () => current,
        /**
         * Post one toast.
         * @param spec - `{ tone?, title, body?, actions?, holdMs? }`.
         */
        show(spec) {
          if (spec === null || typeof spec !== 'object') return
          const tone = spec.tone === 'error' || spec.tone === 'success' ? spec.tone : 'neutral'
          const holdMs = typeof spec.holdMs === 'number' && spec.holdMs > 0
            ? spec.holdMs
            : tone === 'error' ? TOAST_ERROR_HOLD_MS : TOAST_HOLD_MS
          const actions = Array.isArray(spec.actions)
            ? spec.actions.filter(action => action !== null && typeof action === 'object'
              && typeof action.label === 'string' && action.label !== ''
              && typeof action.onClick === 'function')
            : []
          current = {
            id: ++seq,
            tone,
            title: typeof spec.title === 'string' ? spec.title : '',
            body: typeof spec.body === 'string' && spec.body !== '' ? spec.body : undefined,
            actions,
            holdMs,
          }
          publish()
          schedule(holdMs + TOAST_FADE_MS)
          // A replacement shown under a held pointer stays paused too.
          if (held) {
            clearTimer()
            remaining = Math.max(0, deadline - Date.now())
          }
        },
        /** Freeze the countdown while the pointer or focus is on the toast. */
        pause() {
          if (held) return
          held = true
          if (current === null || timer === null) return
          clearTimer()
          remaining = Math.max(0, deadline - Date.now())
        },
        /** Resume the frozen countdown from the remaining time. */
        resume() {
          if (!held) return
          held = false
          if (current === null || timer !== null || remaining === null) return
          const ms = remaining
          schedule(ms)
        },
        dismiss,
        dispose() {
          clearTimer()
          remaining = null
          current = null
          listeners.clear()
        },
      }
    }

    const TOAST_CSS = [
      '@keyframes gooftoken-toast-in{from{opacity:0}to{opacity:1}}',
      '@keyframes gooftoken-toast-out{to{opacity:0;visibility:hidden}}',
      '.gooftoken-toast{animation:gooftoken-toast-in .16s ease-out,gooftoken-toast-out 1s ease var(--gooftoken-toast-hold,4.5s) forwards}',
      '@media (prefers-reduced-motion: reduce){.gooftoken-toast{animation:gooftoken-toast-out 1s ease var(--gooftoken-toast-hold,4.5s) forwards}}',
    ].join('')

    /** Bottom transient message above the composer, styled with theme tokens. */
    function GooftokenToast(props) {
      const toast = React.useSyncExternalStore(props.toast.subscribe, props.toast.getSnapshot, props.toast.getSnapshot)
      if (toast === null) return null
      const icon = toast.tone === 'success'
        ? h('svg', {
          width: 16, height: 16, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': true,
          style: { flex: 'none', marginTop: '3px', color: 'var(--dsw-alias-state-success-primary, #4ade80)' },
        }, h('path', { d: 'M4 12.5 9.5 18 20 6.5', stroke: 'currentColor', strokeWidth: 2.2, strokeLinecap: 'round', strokeLinejoin: 'round' }))
        : toast.tone === 'error'
          ? h('svg', {
            width: 16, height: 16, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': true,
            style: { flex: 'none', marginTop: '3px', color: 'var(--dsw-alias-state-error-primary, #f87171)' },
          },
          h('circle', { cx: 12, cy: 12, r: 9, stroke: 'currentColor', strokeWidth: 2 }),
          h('path', { d: 'M12 7.5v5.5', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round' }),
          h('circle', { cx: 12, cy: 16.6, r: 1.1, fill: 'currentColor' }))
          : null
      /**
       * Keep the toast alive while the pointer or keyboard focus is on it. The
       * card gets pointer enter/leave and focus/blur independently, so a counter
       * holds it until both are gone; the CSS fade pauses at the same time.
       */
      const hold = (event, active) => {
        const card = event === null || event === undefined ? undefined : event.currentTarget
        if (card === null || card === undefined) return
        const next = Math.max(0, (card.__gftHolds || 0) + (active ? 1 : -1))
        card.__gftHolds = next
        if (card.style !== undefined && card.style !== null) {
          card.style.animationPlayState = next > 0 ? 'paused' : ''
        }
        if (next > 0) props.toast.pause()
        else props.toast.resume()
      }
      const action = (entry) => () => {
        try {
          entry.onClick()
        } finally {
          props.toast.dismiss()
        }
      }
      return h('div', {
        style: {
          position: 'fixed', left: '50%', bottom: '96px', transform: 'translateX(-50%)', zIndex: 80,
          width: 'min(640px, calc(100vw - 48px))', pointerEvents: 'none',
        },
      },
      h('style', null, TOAST_CSS),
      h('div', {
        className: 'gooftoken-toast',
        role: toast.tone === 'error' ? 'alert' : 'status',
        'aria-live': toast.tone === 'error' ? 'assertive' : 'polite',
        onPointerEnter: event => hold(event, true),
        onPointerLeave: event => hold(event, false),
        onFocusCapture: event => hold(event, true),
        onBlurCapture: event => hold(event, false),
        style: {
          display: 'flex', gap: '10px', alignItems: 'flex-start',
          padding: '12px 16px', borderRadius: 'var(--dsw-radius-lg, 12px)',
          background: 'var(--dsw-alias-toast-bg, #1f2329)',
          color: 'var(--dsw-alias-toast-label, #ffffff)',
          boxShadow: 'var(--dsw-shadow-lv3, 0 10px 30px rgba(0,0,0,.18))',
          fontSize: '14px', lineHeight: 1.5, pointerEvents: 'auto',
          '--gooftoken-toast-hold': String(toast.holdMs) + 'ms',
        },
      },
      icon,
      h('div', { style: { minWidth: 0 } },
        h('div', { style: { fontWeight: 600 } }, toast.title),
        toast.body === undefined ? null : h('div', { style: { marginTop: '2px', opacity: 0.85 } }, toast.body),
        toast.actions.length === 0 ? null : h('div', {
          style: { display: 'flex', gap: '8px', flexWrap: 'wrap', marginTop: '8px' },
        }, toast.actions.map((entry, index) => h('button', {
          key: index,
          type: 'button',
          onClick: action(entry),
          style: {
            border: '1px solid var(--dsw-alias-toast-action, #8ab4ff)',
            borderRadius: 'var(--dsw-radius-sm, 6px)',
            background: 'transparent',
            color: 'var(--dsw-alias-toast-action, #8ab4ff)',
            font: 'inherit', fontWeight: 600, lineHeight: '18px',
            padding: '2px 10px', cursor: 'pointer',
          },
        }, entry.label))))))
    }

    const inject = ['uiConversation', 'sessions', 'slots']

    /**
     * Provide the library service and its bottom toast.
     * @param ctx - browser root context.
     */
    function apply(ctx) {
      const history = createService(ctx)
      const toast = createToastStore()
      const service = {
        history,
        toast: {
          show: (spec) => toast.show(spec),
          dismiss: () => toast.dismiss(),
        },
        dispose() {
          history.dispose()
          toast.dispose()
        },
      }
      ctx.effect(() => () => service.dispose(), 'gooftoken-ui: service')
      ctx.slots.inject('shell.overlay', () => ctx.slots.register({
        name: 'shell.overlay',
        id: 'gooftoken-ui.toast',
        inject: () => ({ toast }),
      }, GooftokenToast))
      ctx.provide('gooftokenUi', service)
    }

    return {
      name: 'gooftoken-ui-client',
      inject,
      apply,
      __test: {
        KIND_PREFIX,
        foldSurface,
        attributeTurns,
        computeClaims,
        compactionCardsOf,
        compactionCheckpoint,
        isForeignEvent,
        isShowableSurface,
        isCompactionRecord,
        isQuestionReply,
        insideRanges,
        normalizeEffects,
        createStore,
        createToastStore,
        GooftokenToast,
        TOAST_HOLD_MS,
        TOAST_ERROR_HOLD_MS,
        signatureOf,
      },
    }
  },
})
