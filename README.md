# @gooftoken/dsh-gooftoken-ui

DeepSeek Harness plugin: the shared Web UI library for Gooftoken companion
plugins. It owns two surfaces:

- **history** — the single native-history adapter. Companion plugins state what
  history means for a Session (actual-history mode, spans a rewind hid, replay
  copies, plugin-owned compaction markers); the library decides how the native
  views adapt.
- **toast** — the shared bottom popup message above the composer. Producers
  post final localized text and optional inline actions; the library owns
  markup, timing, tone and dismissal.

## Contract

```js
// history: show the history the model actually sees.
// `{ reveal: true }` is only for a user-initiated enable: if the loaded window
// is only the post-compaction tail, the adapter pages local history back to the
// current surface boundary first.
ctx.gooftokenUi.history.setActualHistory(sessionId, enabled, { reveal })

// history: replace this owner's effects for one Session
ctx.gooftokenUi.history.setEffects('rewind', sessionId, {
  // inclusive log spans the user rewound; `surface` spans also hide
  // compaction lifecycle records, plain spans keep them native
  hideRanges: [{ start, end, surface: true }],
  // model-only copies and the original they were cloned from
  mirrors: [{ copySeq, originalSeq }],
  // plugin-owned checkpoint and the anchor its card should use
  markers: [{ id, checkpointSeq, anchorSeq }],
})

// history: hidden count for the actual-history toggle tooltip
ctx.gooftokenUi.history.hiddenCount(sessionId) // { getSnapshot, subscribe }

// toast: one global bottom popup message above the composer
ctx.gooftokenUi.toast.show({
  tone: 'success',          // neutral | success | error
  title: t('markerTitle'),  // consumers own the text, already localized
  body: t('markerBody'),
  actions: [{ label: t('undo'), onClick }], // optional, clickable
  holdMs: 4500,             // optional; defaults 4500, errors 7000
})
ctx.gooftokenUi.toast.dismiss()
```

`setActualHistory` and `setEffects` are idempotent and coalesce into one
rebuild. `setEffects(owner, id, undefined)` clears that owner's effects.

## Toast behavior

- Rendered by the library into `shell.overlay`; producers never register a
  slot, timer or DOM node, and the toast survives consumer layout changes.
- Bottom-centered 96px above the composer, styled with native toast tokens
  (`--dsw-alias-toast-*`, `--dsw-radius-lg`, `--dsw-shadow-lv3`); errors are
  `role="alert"`, everything else `role="status"`.
- One toast at a time: a later `show` replaces the current one. It fades out
  after `holdMs` and unmounts one second later; `dismiss()` clears it now.
- Hovering or focusing the card freezes the countdown and the fade; leaving it
  resumes the remaining time, so a toast never disappears under the pointer.
- Only final localized strings cross the boundary, so the library stays
  locale-free and each producer keeps its own dictionary.
- Actions render as outline buttons under the body: clicking one runs its
  `onClick` and dismisses the toast. The card accepts pointer events; the rest
  of the fixed overlay stays click-through.

## What the history adapter owns

- Session list/binding/event-window tracking and event → Session mapping.
- `surfaceOp` fold, including spans cut by the loaded window head.
- The events the native Definitions must not render: shadowed messages, their
  paired tool calls, slash-command receipts, and the chrome of turns left
  without a visible content row.
- Native exceptions: the model prompt chain, host question replies, compaction
  lifecycle records under a plain rewind span.
- Foreign exclusive-claim probing through the live Conversation registry.
- Native `compaction` marker nodes, their anchors and the old-card fold.
- Mirror copies and the original stand-in rule.
- The Chat turn rail: `turnOutline` is filtered by the same computed state.
- The reveal page: when a user enables actual history on a post-compaction
  tail, the adapter pages older local history until the current surface span
  is fully loaded, so the switch is visible instead of a no-op.
- One exclusive Conversation Definition per target, installed only while it
  has something to claim.

## Merge rules

1. A canonical hide (rewind span or actual-history shadow) wins over a marker.
2. A marker wins over a mirror hide.
3. A mirror hide is cancelled only by actual-history's `show`; copies never
   produce `show`, so they stay hidden in actual-history mode.
4. A marker for a hidden checkpoint is dropped.
5. A producer's explicit marker overrides the actual-history surface-slot card
   for the same checkpoint.
6. The rail hides a Turn when actual history claimed its `turn/start`, or when
   a rewind `surface` span covers it.

## Usage

This is a companion bundle. Enable it together with the plugin(s) that use it
(`dsh-rewind`, `dsh-actual-history`). Consumers declare it in `dsh.client.inject`
and inject the `gooftokenUi` Cordis service. It has no Host behavior and no
configuration.

See [docs/DETAIL.md](docs/DETAIL.md) for the adaptation rules, the toast
lifecycle and the producer contract.

## Install

Install the bundle into a profile from **Plugins > Add plugin**, or with
`plugin_manager`. The Host half is inert; the Web client loads immediately.

## License

MIT
