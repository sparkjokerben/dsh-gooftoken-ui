# @gooftoken/dsh-gooftoken-ui

Web UI library shared by Gooftoken plugins. It provides two services:

- **`gooftokenUi.history`** — the single adapter over native session history.
  Plugins declare effects; the library adapts the transcript, the turn rail, and
  the compaction cards.
- **`gooftokenUi.toast`** — the bottom popup above the composer. Producers pass
  final localized text; the library owns markup, timing, and dismissal.

Installing it alone changes nothing visible: enable it with the plugins that use
it (`dsh-rewind`, `dsh-actual-history`). It has no Host behavior and no
configuration.

## Interface

```js
ctx.gooftokenUi.history.setActualHistory(sessionId, enabled, { reveal })

ctx.gooftokenUi.history.setEffects('rewind', sessionId, {
  hideRanges: [{ start, end, surface: true }],
  mirrors: [{ copySeq, originalSeq }],
  markers: [{ id, checkpointSeq, anchorSeq }],
})

ctx.gooftokenUi.history.hiddenCount(sessionId) // { getSnapshot, subscribe }

ctx.gooftokenUi.toast.show({ tone: 'success', title, body, actions, holdMs })
ctx.gooftokenUi.toast.dismiss()
```

Both setters are idempotent and coalesce into one rebuild;
`setEffects(owner, id, undefined)` clears that owner's effects. Only final
localized strings cross the boundary, so the library stays locale-free.

Consumers declare the bundle in `dsh.client.inject` and inject `gooftokenUi`.
Adapter rules and merge order: [docs/DESIGN.md](docs/DESIGN.md).

## Install

Install from **Plugins > Add plugin**, or with `plugin_manager`. The Host half is
inert; the Web client loads immediately.

Apache-2.0 licensed.
