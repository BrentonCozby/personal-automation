import { access } from 'node:fs/promises'
import type { Config } from './config.js'
import { type BackgroundTaskReader, createBackgroundTaskReader } from './derive/background-tasks.js'
import { type Board, type BoardRow, buildBoard, findSessionsToAutoClaim } from './derive/board.js'
import { type ContextReader, createContextReader } from './derive/context-size.js'
import {
  dropReturnedHandovers,
  PLACEHOLDER_ID_PREFIX,
  RELAUNCH_WINDOW_SECONDS,
  resolveCurrentSessionId,
  resolveRelaunchSuccessors,
  resolveSuccessors,
} from './derive/continuity.js'
import { resolveLiveProcesses } from './derive/liveness.js'
import { listProcesses } from './derive/processes.js'
import { findProgressFiles, matchProgressFile, resolveRepoRoot } from './derive/progress-files.js'
import { cwdBySession, pickSessionCwd } from './derive/repos.js'
import {
  createSessionNamer,
  findEventTitles,
  findTranscriptPaths,
  type SessionNamer,
} from './derive/session-names.js'
import { createTabTitleReader, type TabTitleReader } from './derive/tab-titles.js'
import { findTranscripts, type Transcript } from './derive/transcripts.js'
import type { HookEvent } from './events/types.js'
import type { GroupStore } from './metadata/group-store.js'
import { isOnBoard } from './metadata/on-board.js'
import type { MetadataStore } from './metadata/store.js'
import type { MetadataBySession } from './metadata/types.js'

/** How far back the Off the board drawer lists sessions you never claimed. */
const UNCLAIMED_WINDOW_DAYS = 7

const MILLISECONDS_PER_SECOND = 1000
const SECONDS_PER_DAY = 86_400

/**
 * Where a session was last working.
 *
 * An imported session has no events to read a directory from, so it falls back
 * to the one stored on its row. Without that it can never be matched to a
 * progress file at all. Both the automatic matcher and the picker read the
 * directory through here so the picker cannot offer a different repository
 * than the one the matcher searched.
 */
export function resolveSessionCwd({
  events,
  metadata,
  sessionId,
}: {
  events: HookEvent[]
  metadata: MetadataBySession
  sessionId: string
}): string | undefined {
  return pickSessionCwd({
    entry: metadata[sessionId],
    eventCwd: cwdBySession(events).get(sessionId),
  })
}

export async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path)

    return true
  } catch {
    return false
  }
}

async function findMissingProgressPaths(metadata: MetadataBySession): Promise<Set<string>> {
  const paths = [...new Set(Object.values(metadata).flatMap(entry => entry.progressPath ?? []))]
  const checks = await Promise.all(
    paths.map(async path => ({ path, exists: await fileExists(path) })),
  )

  return new Set(checks.filter(check => !check.exists).map(check => check.path))
}

/**
 * Link progress files to the claimed sessions that have none.
 *
 * A path already stored is never revisited, so a guess can never overwrite a
 * choice you made. Exact name matches are settled first across the whole repo,
 * because resolving one of them can leave exactly one file and one session
 * behind, which is what the second rule needs to fire.
 */
async function linkProgressFiles({
  events,
  metadata,
  store,
}: {
  events: HookEvent[]
  metadata: MetadataBySession
  store: MetadataStore
}): Promise<boolean> {
  const unlinked = Object.entries(metadata).filter(
    // A dismissed row is off the board and a superseded one is an empty
    // pointer. Neither is ever drawn, so neither can show a link, and each one
    // left in here costs a `git rev-parse` on every snapshot to work out a
    // repository nothing will read. On the real board that was all 19 of the
    // rows without a path, and half a second of every snapshot.
    ([, entry]) => !entry.progressPath && isOnBoard(entry),
  )

  const eventCwds = cwdBySession(events)
  const cwdBySessionId = new Map<string, string>()
  for (const [sessionId, entry] of unlinked) {
    const cwd = pickSessionCwd({ entry, eventCwd: eventCwds.get(sessionId) })
    if (cwd) cwdBySessionId.set(sessionId, cwd)
  }

  // One `git rev-parse` per directory rather than per session, and all of them
  // at once: sessions working in one repository share the answer.
  const rootByCwd = new Map(
    await Promise.all(
      [...new Set(cwdBySessionId.values())].map(
        async cwd => [cwd, await resolveRepoRoot(cwd)] as const,
      ),
    ),
  )

  const byRoot = new Map<string, { sessionId: string; name?: string | undefined }[]>()
  for (const [sessionId, entry] of unlinked) {
    const cwd = cwdBySessionId.get(sessionId)
    const root = cwd === undefined ? undefined : rootByCwd.get(cwd)
    if (!root) continue

    const sessions = byRoot.get(root) ?? []
    sessions.push({ sessionId, name: entry.name })
    byRoot.set(root, sessions)
  }

  // A dismissed row still holds its file: any edit puts it back on the board.
  const heldPaths = new Set(Object.values(metadata).flatMap(entry => entry.progressPath ?? []))
  let didLink = false

  for (const [root, sessions] of byRoot) {
    const candidates = (await findProgressFiles(root)).filter(
      candidate => !heldPaths.has(candidate),
    )
    if (candidates.length === 0) continue

    const taken = new Set<string>()
    const stillUnlinked: typeof sessions = []

    for (const session of sessions) {
      const named = matchProgressFile({
        candidates: candidates.filter(candidate => !taken.has(candidate)),
        sessionName: session.name,
        // Only the exact-name rule may fire in this pass.
        unlinkedSessionCount: 0,
      })

      if (!named) {
        stillUnlinked.push(session)
        continue
      }

      taken.add(named)
      await store.patch({ sessionId: session.sessionId, changes: { progressPath: named } })
      didLink = true
    }

    const remaining = candidates.filter(candidate => !taken.has(candidate))
    const only = matchProgressFile({
      candidates: remaining,
      unlinkedSessionCount: stillUnlinked.length,
    })
    const lonelySession = stillUnlinked[0]

    if (only && lonelySession) {
      await store.patch({ sessionId: lonelySession.sessionId, changes: { progressPath: only } })
      didLink = true
    }
  }

  return didLink
}

/**
 * Move each row onto the session that took over from it.
 *
 * Clearing a session leaves its annotations on an id that is finished while the
 * live session starts blank, so the board would show a dead twin of everything
 * you clear. What you wrote belongs to the work, not to the id it started under.
 */
async function migrateSupersededSessions({
  metadata,
  store,
  successors,
  keptApart,
  relaunched,
}: {
  metadata: MetadataBySession
  store: MetadataStore
  successors: Map<string, string>
  keptApart: Set<string>
  relaunched: Set<string>
}): Promise<boolean> {
  if (successors.size === 0) return false

  let didMigrate = false

  for (const [sessionId, entry] of Object.entries(metadata)) {
    if (keptApart.has(sessionId)) continue

    // A dismissed row holds no annotations to carry forward, and moving it
    // would stamp its marker onto the session that took over, taking a live row
    // off the board for no reason. A superseded one is already migrated, and
    // running it through again would rewrite the file on every snapshot, each
    // write waking the watcher that asks for the next one.
    if (!isOnBoard(entry)) continue

    const current = resolveCurrentSessionId({ sessionId, successors })
    if (current === sessionId) continue

    // The successor may have already claimed itself from the name it inherited,
    // so anything it holds wins and the older row only fills the gaps. The
    // `relaunchedAt` mark stays behind: carried, it would let the new row adopt
    // a third session started under the same name minutes later.
    //
    // A `/clear` handover is written in the event log, so removing the row
    // loses nothing. A relaunch is recorded nowhere else, and the id it leaves
    // behind was launched with a name, so an empty row has to stay to say where
    // its work went. It draws nothing: `buildBoard` skips a superseded id.
    const didHandOver = await store.handOver({
      from: sessionId,
      to: current,
      keepPointer: relaunched.has(sessionId),
    })
    didMigrate ||= didHandOver
  }

  return didMigrate
}

/**
 * Ids that handed off but keep a row of their own anyway.
 *
 * A `/clear` that carried the same work forward and a `/clear` that started
 * different work in the same terminal produce identical events. A name on both
 * ends is the one signal that separates them: without this, the older row is
 * folded into the newer one, and since the newer one's own fields win,
 * everything written about the older session goes with nothing to show for it.
 *
 * Compares against the end of the chain, not the next link. Clearing twice with
 * a throwaway in the middle still lands the first session's row on the last
 * one, so a pairwise check would miss exactly the case it exists to catch.
 *
 * A row you relaunched yourself is never kept apart. The ambiguity this guards
 * against belongs to `/clear`, which cannot say whether the new session carries
 * the same work; clicking resume says so outright, and both ends carry the same
 * name by design because the board passes it to the new session.
 */
function findRowsToKeepApart({
  successors,
  metadata,
  relaunched,
}: {
  successors: Map<string, string>
  metadata: MetadataBySession
  relaunched: Set<string>
}): Set<string> {
  const kept = new Set<string>()

  for (const sessionId of Object.keys(metadata)) {
    if (relaunched.has(sessionId)) continue

    const current = resolveCurrentSessionId({ sessionId, successors })
    if (current === sessionId) continue

    if (metadata[sessionId]?.name && metadata[current]?.name) kept.add(sessionId)
  }

  return kept
}

/**
 * Erase the pointers that no longer describe a handover.
 *
 * A pointer the work came back from is pruned out of the successor map on every
 * snapshot, so the row draws right without this. What it cannot do is stop the
 * rest of the board reading the file: a row carrying one is passed over by the
 * progress-file matcher, and `POST /api/sessions` does not count its name as
 * taken, so the board will start a second session under a name a live row is
 * already holding. That is the duplicate this whole path exists to prevent.
 */
async function clearStalePointers({
  metadata,
  store,
  successors,
}: {
  metadata: MetadataBySession
  store: MetadataStore
  successors: Map<string, string>
}): Promise<boolean> {
  let didClear = false

  for (const [sessionId, entry] of Object.entries(metadata)) {
    const { supersededBy, ...rest } = entry
    if (!supersededBy || successors.get(sessionId) === supersededBy) continue

    // Removed rather than emptied. An entry with no fields left is still a
    // claimed row, which the board draws as unnamed.
    if (Object.keys(rest).length === 0) {
      await store.remove(sessionId)
    } else {
      await store.patch({ sessionId, changes: { supersededBy: undefined } })
    }

    didClear = true
  }

  return didClear
}

/**
 * Drop the rows the board wrote for a session that never turned up.
 *
 * A row waits under a placeholder id until the session it asked for fires its
 * first hook and the pairing hands the row over. Past the pairing window no
 * session can take it any more: it has no events of its own and no `lastActive`
 * either, so it draws nothing at all, and left in the file it holds its name
 * against every later attempt with no row on screen to delete.
 */
async function dropUnpairedPlaceholders({
  events,
  metadata,
  store,
  relaunches,
  now,
}: {
  events: HookEvent[]
  metadata: MetadataBySession
  store: MetadataStore
  relaunches: Map<string, string>
  now: number
}): Promise<boolean> {
  const sessionIdsWithEvents = new Set(events.map(event => event.session_id))
  let didDrop = false

  for (const [sessionId, entry] of Object.entries(metadata)) {
    if (!sessionId.startsWith(PLACEHOLDER_ID_PREFIX)) continue
    // Paired, whether that happened on this snapshot or on an earlier one: the
    // pairing reads `supersededBy` back out of the file.
    if (relaunches.has(sessionId)) continue
    if (sessionIdsWithEvents.has(sessionId) || entry.lastActive) continue

    const { relaunchedAt } = entry
    if (relaunchedAt && now - relaunchedAt <= RELAUNCH_WINDOW_SECONDS) continue

    await store.remove(sessionId)
    didDrop = true
  }

  return didDrop
}

/**
 * Take the finished half of a duplicated name off the board.
 *
 * A name is one piece of work, but a session id is not. Resuming an old
 * conversation, or starting `claude -n` under a name a row already holds, files
 * the same work under a second id, and an id is what a row is keyed by. Both
 * rows then draw the same name with nothing to tell them apart, and the dead
 * one is as likely to be clicked as the live one. `POST /api/sessions` already
 * refuses a name a row is holding, so one row per name is what the rest of the
 * board assumes.
 *
 * Everything written about the work stays on the row rather than being wiped
 * the way `dismiss` does it, so editing the row in the drawer puts it back.
 */
async function dismissDeadTwins({
  metadata,
  store,
  liveSessionIds,
}: {
  metadata: MetadataBySession
  store: MetadataStore
  liveSessionIds: Set<string>
}): Promise<boolean> {
  const byName = new Map<string, string[]>()
  for (const [sessionId, entry] of Object.entries(metadata)) {
    if (!entry.name || !isOnBoard(entry)) continue

    byName.set(entry.name, [...(byName.get(entry.name) ?? []), sessionId])
  }

  let didDismiss = false

  for (const sessionIds of byName.values()) {
    if (sessionIds.length < 2) continue

    // Exactly one running session, or nothing is moved. Two of them under one
    // name are two terminals on the same work, and there is no answer to which
    // row to keep; none of them running says only that the work is idle.
    if (sessionIds.filter(sessionId => liveSessionIds.has(sessionId)).length !== 1) continue

    for (const sessionId of sessionIds) {
      if (liveSessionIds.has(sessionId)) continue

      await store.patch({ sessionId, changes: { isDismissed: true } })
      didDismiss = true
    }
  }

  return didDismiss
}

/**
 * Sessions with a metadata entry, plus those last active within the drawer's
 * window, by the newer of their last event and their transcript's write time.
 */
function findDrawableSessionIds({
  events,
  metadata,
  transcripts,
  now,
}: {
  events: HookEvent[]
  metadata: MetadataBySession
  transcripts: Map<string, Transcript>
  now: number
}): Set<string> {
  const lastEventAt = new Map<string, number>()
  for (const event of events) lastEventAt.set(event.session_id, event.t)

  const since = now - UNCLAIMED_WINDOW_DAYS * SECONDS_PER_DAY
  const drawable = new Set<string>()
  for (const [sessionId, t] of lastEventAt) {
    const lastActive = Math.max(t, transcripts.get(sessionId)?.writtenAt ?? 0)
    if (metadata[sessionId] || lastActive >= since) drawable.add(sessionId)
  }
  for (const sessionId of Object.keys(metadata)) drawable.add(sessionId)

  return drawable
}

export async function buildSnapshot({
  events,
  store,
  groups,
  config,
  namer = createSessionNamer(),
  contextReader = createContextReader(),
  taskReader = createBackgroundTaskReader(),
  tabTitleReader = createTabTitleReader(),
  now = Math.floor(Date.now() / MILLISECONDS_PER_SECOND),
}: {
  events: HookEvent[]
  store: MetadataStore
  groups: GroupStore
  config: Config
  /**
   * Holds the transcript it read for each session, so pass the same one every
   * time. A fresh namer per snapshot re-reads one file per unnamed row, every
   * ten seconds, for an answer that cannot change.
   */
  namer?: SessionNamer
  /** Holds what it read from each transcript, so pass the same one every time. */
  contextReader?: ContextReader
  /** Holds where it stopped reading each transcript, so pass the same one every time. */
  taskReader?: BackgroundTaskReader
  /** Holds the title it read from each transcript, so pass the same one every time. */
  tabTitleReader?: TabTitleReader
  now?: number
}): Promise<Board> {
  let metadata = await store.read()

  const relaunches = resolveRelaunchSuccessors({ events, metadata })
  const didDrop = await dropUnpairedPlaceholders({ events, metadata, store, relaunches, now })
  if (didDrop) metadata = await store.read()

  // The relaunch pointers are pruned before the merge as well as after it. A
  // pointer the work has come back from would otherwise go on shadowing the
  // handover the event log recorded for the same id, which is the one still
  // true, and the merged map would lose both.
  const successors = dropReturnedHandovers({
    successors: new Map([
      ...resolveSuccessors(events),
      ...dropReturnedHandovers({ successors: relaunches, events }),
    ]),
    events,
  })
  // Only the pairings that survived the pruning. A row whose relaunch the work
  // has since come back from is an ordinary row again, and treating it as
  // relaunched would exempt it from `findRowsToKeepApart` and write the stale
  // pointer back out.
  const relaunched = new Set(
    [...relaunches].filter(([sessionId, to]) => successors.get(sessionId) === to).map(([id]) => id),
  )

  if (await clearStalePointers({ metadata, store, successors })) metadata = await store.read()

  const keptApart = findRowsToKeepApart({ successors, metadata, relaunched })
  const isSuperseded = (sessionId: string): boolean =>
    !keptApart.has(sessionId) && resolveCurrentSessionId({ sessionId, successors }) !== sessionId

  const didMigrate = await migrateSupersededSessions({
    metadata,
    store,
    successors,
    keptApart,
    relaunched,
  })
  if (didMigrate) metadata = await store.read()

  // A superseded id keeps its old `session_title` in the log forever, so
  // without this it claims itself straight back after the migration removed it.
  const claims = findSessionsToAutoClaim({ events, metadata }).filter(
    claim => !isSuperseded(claim.sessionId),
  )
  for (const claim of claims) {
    await store.patch({ sessionId: claim.sessionId, changes: { name: claim.name } })
  }

  const didLink = await linkProgressFiles({ events, metadata: await store.read(), store })
  if (claims.length > 0 || didLink || didMigrate) metadata = await store.read()

  // A group named on a row but never created through the board still has to
  // survive its last session being moved out, so every name met here is taken
  // as a group that exists.
  await groups.register(
    Object.values(metadata)
      .map(entry => entry.group)
      .filter(name => name !== undefined),
  )

  // Only for the rows you never named: a name you typed always wins, so
  // reading a transcript to second-guess it would be work thrown away.
  const [processes, missingProgressPaths, transcripts, knownGroups] = await Promise.all([
    listProcesses(),
    findMissingProgressPaths(metadata),
    findTranscripts({ roots: config.transcriptRoots }),
    groups.read(),
  ])

  // Only the sessions the board or the drawer can draw. The log holds every
  // session for months, and each other one costs a transcript read for nothing.
  const drawable = findDrawableSessionIds({ events, metadata, transcripts, now })
  const transcriptPaths = findTranscriptPaths({ events })
  const titles = findEventTitles({ events })
  const unnamed = [...drawable]
    .filter(sessionId => !metadata[sessionId]?.name)
    .map(sessionId => ({
      sessionId,
      transcriptPaths: transcriptPaths.get(sessionId) ?? [],
      title: titles.get(sessionId),
    }))
  // A name you gave the session is what its tab shows, so only the rest have
  // their tab's title read.
  const untitledIds = new Set(
    unnamed.filter(({ title }) => !title).map(({ sessionId }) => sessionId),
  )
  const tabTitles = await tabTitleReader.read({
    transcripts: new Map([...transcripts].filter(([sessionId]) => untitledIds.has(sessionId))),
  })
  const derivedNames = new Map([...(await namer.derive({ sessions: unnamed })), ...tabTitles])

  const lastTurns = await contextReader.read({
    transcripts: new Map([...transcripts].filter(([sessionId]) => drawable.has(sessionId))),
  })

  const liveProcesses = resolveLiveProcesses({ events, processes })
  const liveSessionIds = new Set(liveProcesses.keys())
  if (await dismissDeadTwins({ metadata, store, liveSessionIds })) metadata = await store.read()

  // Only a live session can still be running something, and the first read of
  // a transcript is the whole file.
  const taskLaunches = await taskReader.read({
    transcripts: new Map(
      [...transcripts].filter(
        ([sessionId]) => drawable.has(sessionId) && liveSessionIds.has(sessionId),
      ),
    ),
  })

  const board = buildBoard({
    events,
    metadata,
    knownGroups,
    derivedNames,
    supersededSessionIds: new Set([...successors.keys()].filter(id => !keptApart.has(id))),
    liveSessionIds,
    terminalSessionIds: new Set(
      [...liveProcesses].filter(([, { terminal }]) => terminal).map(([sessionId]) => sessionId),
    ),
    missingProgressPaths,
    transcriptTimes: new Map(
      [...transcripts].map(([sessionId, transcript]) => [sessionId, transcript.writtenAt]),
    ),
    lastTurns,
    taskLaunches,
    now,
    freshMinutes: config.freshMinutes,
    unclaimedWindowDays: UNCLAIMED_WINDOW_DAYS,
  })
  await placeNewRows({ board, metadata, store })

  return board
}

/**
 * Whether every row has an `order` and no two share one.
 *
 * A shared one comes from a row that kept its number while off the board, a
 * dismissed twin brought back say, and leaves the two rows' spots to chance.
 */
function isNumbered({
  rows,
  metadata,
}: {
  rows: BoardRow[]
  metadata: MetadataBySession
}): boolean {
  const orders = rows.map(row => metadata[row.sessionId]?.order)

  return orders.every(
    (order, index) => order !== undefined && (index === 0 || order > (orders[index - 1] ?? -1)),
  )
}

/**
 * Number the rows of every group that has one with no `order`, or two sharing
 * one, in the order they are drawn.
 *
 * A row without one sorts by age, so its spot would keep moving as sessions
 * run. Groups already numbered are left alone.
 */
async function placeNewRows({
  board,
  metadata,
  store,
}: {
  board: Board
  metadata: MetadataBySession
  store: MetadataStore
}): Promise<void> {
  const patches = board.groups
    .filter(group => !isNumbered({ rows: group.rows, metadata }))
    .flatMap(group =>
      group.rows
        .map((row, order) => ({ sessionId: row.sessionId, changes: { order } }))
        .filter(({ sessionId, changes }) => metadata[sessionId]?.order !== changes.order),
    )
  if (patches.length > 0) await store.patchMany(patches)
}
