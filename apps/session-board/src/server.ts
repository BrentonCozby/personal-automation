import { randomUUID } from 'node:crypto'
import { type FSWatcher, watch } from 'node:fs'
import { mkdir, readFile, rm, stat } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { AppError, hasErrorCode } from '@personal-automation/common/errors'
import type { z } from 'zod'
import type { Config } from './config.js'
import { createBackgroundTaskReader } from './derive/background-tasks.js'
import { type Board, UNGROUPED_LABEL } from './derive/board.js'
import { createContextReader } from './derive/context-size.js'
import { resolveLiveProcesses } from './derive/liveness.js'
import { listProcesses } from './derive/processes.js'
import {
  createProgressFile,
  listProgressCandidates,
  resolveRepoRoot,
} from './derive/progress-files.js'
import { pruneEvents } from './derive/prune-events.js'
import {
  collectGroupDirectories,
  collectSessionDirectories,
  createRepoRoots,
} from './derive/repos.js'
import { createSessionNamer } from './derive/session-names.js'
import { createTabTitleReader } from './derive/tab-titles.js'
import { findTranscripts } from './derive/transcripts.js'
import { createEventLogReader } from './events/read.js'
import type { HookEvent } from './events/types.js'
import {
  buildSystemPrompt,
  focusTerminal,
  openFile,
  openNewSession,
  openSessionFromProgress,
  openSessionTab,
} from './launch.js'
import { createGroupStore } from './metadata/group-store.js'
import { isOnBoard } from './metadata/on-board.js'
import { createMetadataStore } from './metadata/store.js'
import type { MetadataBySession, MetadataPatch } from './metadata/types.js'
import { findRequestRejection, isSessionId } from './request-guard.js'
import { buildSnapshot, fileExists, resolveSessionCwd } from './snapshot.js'
import {
  groupBodySchema,
  groupMoveBodySchema,
  newSessionBodySchema,
  patchBodySchema,
} from './wire.js'

const HERE = dirname(fileURLToPath(import.meta.url))

// Long enough that an editor's save (which fires several events) collapses into
// one rebuild, short enough that the panel still feels live.
const REBUILD_DEBOUNCE_MS = 150

/**
 * How often the board is rebuilt with no file having changed.
 *
 * A session working through a long turn writes to its transcript and to
 * nothing the board watches, so an answered permission prompt and a moving age
 * would both wait on the session's next hook, which can be half an hour away.
 * Nothing is sent unless the board actually came out different.
 */
const REBUILD_INTERVAL_MS = 10_000

const MAX_BODY_BYTES = 64 * 1024

// Twice the drawer's 7-day window, so a session is never dropped while it can
// still be drawn by the newer of its last event and its transcript's write.
const EVENT_KEEP_DAYS = 14

const MILLISECONDS_PER_SECOND = 1000

function sendJson({
  res,
  status,
  body,
}: {
  res: ServerResponse
  status: number
  body: unknown
}): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(payload),
  })
  res.end(payload)
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory()
  } catch (error) {
    if (hasErrorCode({ error, codes: ['ENOENT', 'ENOTDIR'] })) return false

    throw error
  }
}

/** A request the server cannot act on as sent, answered with `status` rather than 500. */
class BadRequestError extends AppError {
  override readonly name = 'BadRequestError'
  readonly status: number

  constructor({ message, status = 400 }: { message: string; status?: number }) {
    super({ message })
    this.status = status
  }
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  let size = 0

  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) {
      throw new BadRequestError({ message: 'Request body too large', status: 413 })
    }
    chunks.push(chunk)
  }

  if (chunks.length === 0) return undefined

  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
    throw new BadRequestError({ message: 'the request body is not valid JSON' })
  }
}

function decodePathSegment(segment: string): string {
  try {
    return decodeURIComponent(segment)
  } catch (error) {
    if (!(error instanceof URIError)) throw error
    throw new BadRequestError({ message: 'the address has a malformed escape in it' })
  }
}

// `before` is where the row goes, not a field stored on it.
const PATCH_FIELDS = patchBodySchema.omit({ before: true }).keyof().options

/**
 * The group to write on a row, which is nothing at all for Ungrouped.
 *
 * Ungrouped is the absence of a group, and `buildBoard` invents that heading
 * for the rows that have none. Storing the word would put a second heading of
 * the same name beside it, one renameable and one not. Renaming a group to it
 * is the way in: dragging onto it already clears the field.
 */
function toStoredGroup(group: string | undefined): string | undefined {
  const trimmed = group?.trim()
  if (!trimmed || trimmed.toLowerCase() === UNGROUPED_LABEL.toLowerCase()) return undefined

  return trimmed
}

function isNameOnBoard({
  metadata,
  name,
  exceptSessionId,
}: {
  metadata: MetadataBySession
  name: string
  exceptSessionId?: string
}): boolean {
  return Object.entries(metadata).some(
    ([sessionId, entry]) =>
      sessionId !== exceptSessionId && entry.name === name && isOnBoard(entry),
  )
}

/**
 * Turn a parsed request body into a metadata change.
 *
 * `null` on the wire means clear the field; a key left out means leave it be.
 */
function toPatch(body: z.infer<typeof patchBodySchema>): MetadataPatch {
  const patch: MetadataPatch = {}

  for (const field of PATCH_FIELDS) {
    if (!(field in body)) continue

    // An empty string reaches here from a field edited down to nothing, and
    // means the same as `null`.
    patch[field] = body[field] || undefined
  }

  if ('group' in body) patch.group = toStoredGroup(patch.group)

  return patch
}

export interface BoardServer {
  server: Server
  /**
   * Stop listening, end the open event streams and drop the log watcher.
   *
   * The streams have to be ended by hand: `server.close()` waits for every
   * connection to finish and an event stream never finishes on its own, so
   * without this the port stays held. A listener left on 4747 does not just
   * waste a handle, it answers from the code it was started with, so the next
   * run looks like an edit that did not take.
   */
  close(): Promise<void>
}

export function createBoardServer({ config }: { config: Config }): BoardServer {
  const store = createMetadataStore({ path: config.metadataPath })
  const groups = createGroupStore({ path: config.groupsPath })
  const reader = createEventLogReader({ path: config.eventLogPath })
  const repoRoots = createRepoRoots()

  /**
   * Every open event stream, against the last frame that stream was sent.
   *
   * Per stream rather than one "last frame" for the server, because a tab is
   * handed the board as it connects and that frame is the newest state there
   * is: recording it server-wide would count every other tab as having seen it
   * and hold the change back from them for good.
   */
  const streams = new Map<ServerResponse, string>()

  let events: HookEvent[] = []
  let rebuildTimer: NodeJS.Timeout | undefined
  let ticker: NodeJS.Timeout | undefined
  let loaded: Promise<void> | undefined
  let watchers: FSWatcher[] = []
  let isClosed = false

  // Reading the log takes a moment, and a request that arrives first would
  // otherwise be answered from zero events: an empty board, and no migration of
  // the sessions that were cleared. Every handler waits on the same load.
  function ensureLoaded(): Promise<void> {
    loaded ??= reader.readAll().then(async ({ events: initial }) => {
      events = initial

      // `close` can land while the log is still being read, and a watcher
      // started after it is one nobody will ever close.
      if (isClosed) return

      // Watch the directories, not the files. Neither may exist yet, and a
      // watch bound to one inode stops firing after a replace. Both are named
      // rather than only the log's: an edit to a row has to repaint the board
      // too, and the two files only share a directory by default.
      const directories = new Set([
        dirname(config.eventLogPath),
        dirname(config.metadataPath),
        dirname(config.groupsPath),
      ])
      // `watch` throws on a missing directory, which on a first run would end
      // the process and send launchd into a restart loop.
      await Promise.all([...directories].map(directory => mkdir(directory, { recursive: true })))
      if (isClosed) return
      watchers = [...directories].map(directory => watch(directory, scheduleRebuild))

      // `unref` so the timer alone never holds the process open: the listening
      // socket is what should decide that.
      ticker = setInterval(() => void pushToStreams(), REBUILD_INTERVAL_MS)
      ticker.unref()
    })

    return loaded
  }

  // One namer and one context reader for the life of the server, so a
  // transcript is read once rather than once per snapshot.
  const namer = createSessionNamer()
  const contextReader = createContextReader()
  const taskReader = createBackgroundTaskReader()
  const tabTitleReader = createTabTitleReader()

  // A snapshot registers every group it reads on a row, so one that read the
  // rows before a group rename or delete would write the old name back.
  let groupQueue: Promise<unknown> = Promise.resolve()
  function oneAtATime<T>(task: () => Promise<T>): Promise<T> {
    const run = groupQueue.then(task)
    groupQueue = run.catch(() => undefined)

    return run
  }

  function snapshot(): Promise<Board> {
    return oneAtATime(async () => {
      // Read before `events` is: a line logged during this await is added to
      // `events`, and the assignment below would drop it for good.
      const metadata = await store.read()
      events = pruneEvents({
        events,
        metadata,
        now: Math.floor(Date.now() / MILLISECONDS_PER_SECOND),
        keepDays: EVENT_KEEP_DAYS,
      })

      return buildSnapshot({
        events,
        store,
        groups,
        config,
        namer,
        contextReader,
        taskReader,
        tabTitleReader,
      })
    })
  }

  /**
   * Whether the session's transcript holds a turn of conversation. One that was
   * `/clear`ed and then exited still has a transcript, with nothing in it.
   */
  async function hasConversation(sessionId: string): Promise<boolean> {
    const transcript = (await findTranscripts({ roots: config.transcriptRoots })).get(sessionId)
    if (!transcript) return false

    // A reader of its own: the shared one keeps only the transcripts it was
    // last asked about, and would drop every other row's cache.
    const turns = await createContextReader().read({
      transcripts: new Map([[sessionId, transcript]]),
    })

    return turns.has(sessionId)
  }

  /**
   * The next frame for a stream. Never throws: a failed rebuild (a half-typed
   * hand edit of sessions.json) becomes a `stale` event the page shows, and the
   * next save of the file rebuilds.
   */
  async function buildFrame(): Promise<string> {
    let board: Board
    try {
      board = await snapshot()
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      process.stderr.write(`board rebuild failed: ${message}\n`)

      return `event: stale\ndata: ${JSON.stringify({ error: message })}\n\n`
    }

    return `data: ${JSON.stringify(board)}\n\n`
  }

  async function pushToStreams(): Promise<void> {
    if (streams.size === 0) return

    const frame = await buildFrame()

    // Skipping a frame a stream already has keeps the timer below silent while
    // the board sits still, and a tab redraws its whole panel on every frame it
    // is sent. Checked and recorded in the same turn, with no await between, so
    // two rebuilds that overlap cannot both decide to write the same frame.
    for (const [stream, sent] of streams) {
      if (sent === frame) continue

      streams.set(stream, frame)
      stream.write(frame)
    }
  }

  async function ingestNewEvents(): Promise<void> {
    const { events: fresh } = await reader.readAppended()
    if (fresh.length > 0) events = [...events, ...fresh]
  }

  function scheduleRebuild(): void {
    if (rebuildTimer) clearTimeout(rebuildTimer)

    rebuildTimer = setTimeout(() => {
      // Nothing awaits this, so a failed read would end the process. The board
      // rebuilds from the events it already holds instead.
      void ingestNewEvents()
        .catch(error => {
          const message = error instanceof Error ? error.message : String(error)
          process.stderr.write(`event log read failed: ${message}\n`)
        })
        .then(pushToStreams)
    }, REBUILD_DEBOUNCE_MS)
  }

  /**
   * Move every session in a group to another one, or out of any group at all.
   *
   * `keepOrder` is for a plain rename. Rows joining a group that already has
   * rows lose their `order`, so the next snapshot puts them below its own.
   */
  async function moveRowsOutOf({
    group,
    to,
    keepOrder,
  }: {
    group: string
    to: string | undefined
    keepOrder: boolean
  }): Promise<void> {
    const metadata = await store.read()
    const patches = Object.entries(metadata)
      .filter(([, entry]) => entry.group === group)
      .map(([sessionId, entry]) => ({
        sessionId,
        changes: { group: to, order: keepOrder ? entry.order : undefined },
      }))

    if (patches.length > 0) await store.patchMany(patches)
  }

  async function handleGroupApi({
    req,
    res,
    url,
  }: {
    req: IncomingMessage
    res: ServerResponse
    url: URL
  }): Promise<boolean> {
    const groupMatch = /^\/api\/groups(?:\/(.+))?$/.exec(url.pathname)
    if (!groupMatch) return false

    const name = groupMatch[1] === undefined ? undefined : decodePathSegment(groupMatch[1])

    if (!name && req.method === 'POST') {
      const body = groupBodySchema.safeParse(await readBody(req))
      if (!body.success) {
        sendJson({ res, status: 400, body: { error: body.error.issues[0]?.message } })

        return true
      }

      const created = await groups.add(body.data.name)
      if (!created) {
        sendJson({ res, status: 409, body: { error: 'that group already exists' } })

        return true
      }

      sendJson({ res, status: 200, body: { name: body.data.name } })
      await pushToStreams()

      return true
    }

    if (name && req.method === 'PATCH') {
      const raw = await readBody(req)
      if (typeof raw === 'object' && raw !== null && 'before' in raw) {
        const move = groupMoveBodySchema.safeParse(raw)
        if (!move.success) {
          sendJson({ res, status: 400, body: { error: move.error.issues[0]?.message } })

          return true
        }

        const didMove = await groups.move({ name, before: move.data.before ?? undefined })
        if (!didMove) {
          sendJson({ res, status: 404, body: { error: 'that group no longer exists' } })

          return true
        }

        sendJson({ res, status: 200, body: { ok: true } })
        await pushToStreams()

        return true
      }

      const body = groupBodySchema.safeParse(raw)
      if (!body.success) {
        sendJson({ res, status: 400, body: { error: body.error.issues[0]?.message } })

        return true
      }

      // The rows carry the name too, so both halves move or the group splits in
      // two: the old name would come back on the next snapshot, which registers
      // every group it meets on a row.
      const to = body.data.name
      const didRename = await oneAtATime(async () => {
        const isMerge = to !== name && (await groups.read()).includes(to)
        if (!(await groups.rename({ from: name, to }))) return false

        await moveRowsOutOf({ group: name, to, keepOrder: !isMerge })

        return true
      })
      if (!didRename) {
        sendJson({ res, status: 404, body: { error: 'that group no longer exists' } })

        return true
      }
      sendJson({ res, status: 200, body: { name: body.data.name } })
      await pushToStreams()

      return true
    }

    if (name && req.method === 'DELETE') {
      await oneAtATime(async () => {
        await groups.remove(name)
        await moveRowsOutOf({ group: name, to: undefined, keepOrder: false })
      })
      sendJson({ res, status: 200, body: { ok: true } })
      await pushToStreams()

      return true
    }

    return false
  }

  /**
   * The repository roots and the session the `+` on a group header starts.
   *
   * Split from `handleApi` because that one matches a path carrying a session
   * id, and the whole point here is that no id exists yet.
   */
  async function handleCreateApi({
    req,
    res,
    url,
  }: {
    req: IncomingMessage
    res: ServerResponse
    url: URL
  }): Promise<boolean> {
    if (url.pathname === '/api/repos' && req.method === 'GET') {
      const metadata = await store.read()

      // The group's own repositories come first, so the field opens already
      // holding the one that group is about rather than the one the whole board
      // uses most: on the real board those differ for four of the six groups.
      const group = toStoredGroup(url.searchParams.get('group') ?? undefined)
      const preferred = group
        ? await repoRoots.list(collectGroupDirectories({ events, metadata, group }))
        : []
      const everything = await repoRoots.list(collectSessionDirectories({ events, metadata }))

      sendJson({ res, status: 200, body: { repos: [...new Set([...preferred, ...everything])] } })

      return true
    }

    if (url.pathname !== '/api/sessions' || req.method !== 'POST') return false

    const body = newSessionBodySchema.safeParse(await readBody(req))
    if (!body.success) {
      sendJson({ res, status: 400, body: { error: body.error.issues[0]?.message } })

      return true
    }

    const { name, cwd, createProgressFile: wantsProgressFile } = body.data

    // The relaunch pairing matches on the name, so two rows waiting under one
    // name would race for the same SessionStart and one of them would keep a
    // row nothing ever fills.
    const metadata = await store.read()
    if (isNameOnBoard({ metadata, name })) {
      sendJson({ res, status: 409, body: { error: `${name} is already on the board` } })

      return true
    }

    if (!(await isDirectory(cwd))) {
      sendJson({ res, status: 400, body: { error: `${cwd} is not a directory` } })

      return true
    }

    // Worktrees collapse onto the repository they belong to rather than being
    // refused, the way the name field corrects rather than refuses. The answer
    // names the root so the correction is visible instead of silent.
    const root = (await resolveRepoRoot(cwd)) || cwd

    // Read per launch rather than at boot, so editing the grant takes effect on
    // the next click. Before the progress file, so a failed read leaves none.
    const grant = await readFile(config.subagentGrantPath, 'utf8')

    const created = wantsProgressFile
      ? await createProgressFile({ repoRoot: root, name })
      : undefined

    // Only a file that already held work gets a first prompt. A brand new one
    // is empty, so telling the session to read it and carry on would spend its
    // first turn on nothing and answer before you had typed the task.
    const prompt =
      created && !created.isNew
        ? config.progressPrompt.replaceAll('{{progress}}', created.path)
        : undefined

    // What the first prompt cannot carry goes here instead. A session that gets
    // no prompt is told nothing at all otherwise, and the standing rule about
    // keeping a progress file would have it write the file the checkbox just
    // said not to.
    const systemPrompt = buildSystemPrompt([
      grant,
      wantsProgressFile ? undefined : config.noProgressNote,
      created?.isNew ? config.newProgressNote.replaceAll('{{progress}}', created.path) : undefined,
    ])

    // No session id exists until a session starts and fires a hook, so the row
    // is written under a placeholder and the two are paired afterwards by the
    // same `relaunchedAt` machinery a resume uses. `pending-` rather than a
    // bare uuid so an unpaired row is recognisable in the metadata file.
    const sessionId = `pending-${randomUUID()}`
    if (!isSessionId(sessionId)) throw new Error('generated session id failed its own check')

    // Deliberately no `lastActive`: a row that has one draws immediately, and a
    // placeholder id has no transcript, so it would appear struck through with
    // a dead resume button. The panel says "starting…" instead.
    try {
      await store.patch({
        sessionId,
        changes: {
          name,
          group: toStoredGroup(body.data.group),
          progressPath: created?.path,
          // Written before the launch. The session about to start fires its first
          // event moments later, and this mark is the only record that the two are
          // the same work.
          relaunchedAt: Math.floor(Date.now() / MILLISECONDS_PER_SECOND),
        },
      })
      await openNewSession({
        sessionId,
        name,
        prompt,
        systemPrompt,
        cwd: root,
        commandTemplate: config.progressCommand,
      })
    } catch (error) {
      // Only a file this request wrote, and only ever the empty template: one
      // that already held work is linked as it stands and is somebody's state.
      // Left behind, the next attempt would find it and tell its session to
      // carry on from three empty headings. Before the row, whose removal can
      // fail on the same unwritable file that failed the patch.
      if (created?.isNew) await rm(created.path, { force: true })

      // No session started, so nothing will ever pair with this row, and it
      // carries no `lastActive` and so draws nothing. Left behind it would hold
      // its name against every later attempt, with no row on screen to delete.
      await store.remove(sessionId)

      throw error
    }

    sendJson({
      res,
      status: 200,
      body: {
        sessionId,
        cwd: root,
        progressPath: created?.path,
        isProgressFileNew: created?.isNew,
      },
    })
    await pushToStreams()

    return true
  }

  async function handleApi({
    req,
    res,
    url,
  }: {
    req: IncomingMessage
    res: ServerResponse
    url: URL
  }): Promise<boolean> {
    const sessionMatch = /^\/api\/sessions\/([^/]+)(\/[a-z-]+)?$/.exec(url.pathname)
    if (!sessionMatch) return false

    const sessionId = decodePathSegment(sessionMatch[1] ?? '')
    const action = sessionMatch[2]

    // `%2F` gets past the path pattern and decodes back into a slash, so the id
    // is only known to be safe after decoding, not before.
    if (!isSessionId(sessionId)) {
      sendJson({ res, status: 400, body: { error: 'invalid session id' } })

      return true
    }

    if (action === '/open' && req.method === 'POST') {
      // From the session, never the request: this runs a whole command in that
      // directory, and `/progress-candidates` refuses a request-supplied one too.
      const metadata = await store.read()
      const cwd = resolveSessionCwd({ events, metadata, sessionId })
      if (!cwd) {
        sendJson({ res, status: 404, body: { error: 'no working directory recorded' } })

        return true
      }

      // The old conversation holds everything said since the progress file was
      // last written, so it is reopened whenever it has one. The progress file
      // starts a fresh session only once there is none to reopen.
      const isReopenable = await hasConversation(sessionId)
      const entry = metadata[sessionId]
      const progressPath = entry?.progressPath
      const name = entry?.name

      // Neither branch has a first prompt to grant subagents in: one reopens a
      // conversation, the other carries the prompt that reads the progress file.
      // The grant only, and no progress-file note: a row records the path it was
      // given, never that the start panel was told to skip one, so a resume
      // cannot tell "declined" from "not linked yet".
      const systemPrompt = buildSystemPrompt([await readFile(config.subagentGrantPath, 'utf8')])

      if (!isReopenable && progressPath && name && (await fileExists(progressPath))) {
        // Written before the launch, not after. The session about to start is a
        // new id that shares nothing with this one, and this mark is the only
        // record that the two are the same work: the snapshot pairs them by
        // matching a SessionStart at or after it, so a mark made once the tab
        // is already up can miss the event it exists to catch. A launch that
        // then fails leaves the mark behind with no session to pair it to,
        // which costs nothing: it only ever matches a session that started.
        await store.patch({
          sessionId,
          changes: { relaunchedAt: Math.floor(Date.now() / MILLISECONDS_PER_SECOND) },
        })

        await openSessionFromProgress({
          sessionId,
          name,
          progressPath,
          systemPrompt,
          cwd,
          commandTemplate: config.progressCommand,
          promptTemplate: config.progressPrompt,
        })
      } else {
        await openSessionTab({
          sessionId,
          systemPrompt,
          cwd,
          commandTemplate: config.launchCommand,
        })
      }
      sendJson({ res, status: 200, body: { ok: true } })

      return true
    }

    if (action === '/view' && req.method === 'POST') {
      const terminal = resolveLiveProcesses({ events, processes: await listProcesses() }).get(
        sessionId,
      )?.terminal
      if (!terminal || !(await focusTerminal(terminal))) {
        sendJson({ res, status: 404, body: { error: 'no Ghostty tab is running this session' } })

        return true
      }

      sendJson({ res, status: 200, body: { ok: true } })

      return true
    }

    if (action === '/open-progress' && req.method === 'POST') {
      const metadata = await store.read()
      const path = metadata[sessionId]?.progressPath
      if (!path) {
        sendJson({ res, status: 404, body: { error: 'no progress file linked' } })

        return true
      }

      await openFile({ path, commandTemplate: config.openFileCommand })
      sendJson({ res, status: 200, body: { ok: true } })

      return true
    }

    if (action === '/progress-candidates' && req.method === 'GET') {
      // The directory comes from the session's own events, never from the
      // request. Taking it from the query string let any page in the browser
      // pick the directory this runs `git` in.
      const metadata = await store.read()
      const cwd = resolveSessionCwd({ events, metadata, sessionId })
      if (!cwd) {
        sendJson({ res, status: 404, body: { error: 'no working directory recorded' } })

        return true
      }

      const root = await resolveRepoRoot(cwd)
      sendJson({
        res,
        status: 200,
        body: {
          files: root ? await listProgressCandidates({ repoRoot: root, metadata, sessionId }) : [],
        },
      })

      return true
    }

    if (!action && req.method === 'PATCH') {
      const body = patchBodySchema.safeParse(await readBody(req))
      if (!body.success) {
        // Says which rule was broken rather than writing nothing and answering
        // 200, which reads as an edit that silently did not take.
        const reason = body.error.issues[0]?.message ?? 'invalid request body'
        sendJson({ res, status: 400, body: { error: reason } })

        return true
      }

      // Two rows under one name, one of them running, sends the other to the
      // drawer, so the row just edited would vanish with no word why. Any edit
      // brings a dismissed row back, under the name it already had.
      const metadata = await store.read()
      const current = metadata[sessionId]
      const name = 'name' in body.data ? body.data.name : current?.isDismissed && current.name
      if (name && isNameOnBoard({ metadata, name, exceptSessionId: sessionId })) {
        sendJson({ res, status: 409, body: { error: `${name} is already on the board` } })

        return true
      }

      // Editing a row is what puts a session that was taken off the board back
      // on it.
      const changes = { ...toPatch(body.data), isDismissed: undefined }
      const isMove =
        'before' in body.data || ('group' in changes && changes.group !== current?.group)
      // One at a time with snapshots, which number the rows they find unplaced
      // and would write a stale order over this one.
      const merged = isMove
        ? await oneAtATime(() =>
            store.place({ sessionId, changes, before: body.data.before ?? undefined }),
          )
        : await store.patch({ sessionId, changes })
      sendJson({ res, status: 200, body: merged })
      await pushToStreams()

      return true
    }

    if (!action && req.method === 'DELETE') {
      await store.dismiss(sessionId)
      sendJson({ res, status: 200, body: { ok: true } })
      await pushToStreams()

      return true
    }

    return false
  }

  const server = createServer((req, res) => {
    void (async () => {
      try {
        const rejection = findRequestRejection({
          method: req.method,
          host: req.headers.host,
          origin: req.headers.origin,
          contentType: req.headers['content-type'],
          port: config.port,
        })
        if (rejection) {
          sendJson({ res, status: rejection.status, body: { error: rejection.error } })

          return
        }

        await ensureLoaded()
        const url = new URL(req.url ?? '/', `http://localhost:${config.port}`)

        if (url.pathname === '/' && req.method === 'GET') {
          const html = await readFile(join(HERE, 'web', 'index.html'), 'utf8')
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
          res.end(html)

          return
        }

        if (url.pathname === '/board.js' && req.method === 'GET') {
          const script = await readFile(join(HERE, 'web', 'board.js'), 'utf8')
          res.writeHead(200, {
            'content-type': 'text/javascript; charset=utf-8',
            // The file changes as often as the server restarts, and a stale copy
            // looks like an edit that did not take.
            'cache-control': 'no-store',
          })
          res.end(script)

          return
        }

        if (url.pathname === '/stream' && req.method === 'GET') {
          res.writeHead(200, {
            'content-type': 'text/event-stream',
            'cache-control': 'no-cache',
            connection: 'keep-alive',
          })
          // Registered after its own frame is built, not before: a broadcast
          // landing during the snapshot would otherwise reach this tab first
          // and leave it drawing the older board last. A tab can close while
          // that snapshot is built, so the listener goes on before it.
          let isClosed = false
          res.on('close', () => {
            isClosed = true
            streams.delete(res)
          })
          const frame = await buildFrame()
          if (isClosed) return

          streams.set(res, frame)
          res.write(frame)

          return
        }

        if (await handleGroupApi({ req, res, url })) return
        if (await handleCreateApi({ req, res, url })) return
        if (await handleApi({ req, res, url })) return

        sendJson({ res, status: 404, body: { error: 'not found' } })
      } catch (error) {
        if (error instanceof BadRequestError) {
          sendJson({ res, status: error.status, body: { error: error.message } })

          return
        }
        const message = error instanceof Error ? error.message : String(error)
        sendJson({ res, status: 500, body: { error: message } })
      }
    })()
  })

  server.on('listening', () => {
    void ensureLoaded()
  })

  async function close(): Promise<void> {
    isClosed = true
    for (const watcher of watchers) watcher.close()
    watchers = []

    if (rebuildTimer) clearTimeout(rebuildTimer)
    rebuildTimer = undefined

    if (ticker) clearInterval(ticker)
    ticker = undefined

    for (const stream of streams.keys()) stream.end()
    streams.clear()

    if (!server.listening) return

    await new Promise<void>((resolve, reject) => {
      server.close(error => (error ? reject(error) : resolve()))
    })
  }

  return { server, close }
}
