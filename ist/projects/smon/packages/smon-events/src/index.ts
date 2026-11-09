/**
 * @ist/smon-events
 *
 * smon's structured data contract for consumers (switchboard collector,
 * ist-stats, smon status …): types + readers, so nobody parses smon files by hand.
 *
 *  - event stream   ~/.ist/smon/events/<YYYY-MM-DD>.jsonl   (writer + reader + prune)
 *  - live snapshot  ~/.ist/smon/live/<pid>.json             (types + reader)
 *  - daemon file    ~/.ist/smon/<pid>.json                  (types + reader)
 *  - escalations    ~/.ist/smon/escalations/*.txt           (metadata only)
 *
 * Pure leaf: no smon-* dependencies.
 */

export * from './events.js'
export * from './writer.js'
export * from './prune.js'
export * from './reader.js'
export * from './liveState.js'
export * from './instances.js'
export * from './escalations.js'
