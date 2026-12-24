import { execFile } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createConnection, createServer as createNetServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, expect, it, vi } from 'vitest'
import type { Config } from './config.js'
import type { Board } from './derive/board.js'
import { listProcesses } from './derive/processes.js'
import { findProgressFiles } from './derive/progress-files.js'
import { focusTerminal, openNewSession, openSessionFromProgress, openSessionTab } from './launch.js'
import { createBoardServer } from './server.js'

vi.mock('./derive/processes.js', async () => {
  const actual =
    await vi.importActual<typeof import('./derive/processes.js')>('./derive/processes.js')

  return { ...actual, listProcesses: vi.fn(actual.listProcesses) }
})

// Launching is the one thing a request does outside this process: it opens a
// terminal tab. Everything up to that point runs for real.
vi.mock('./launch.js', async () => ({
  ...(await vi.importActual<typeof import('./launch.js')>('./launch.js')),
  focusTerminal: vi.fn(),
  openFile: vi.fn(),
  openNewSession: vi.fn(),
  openSessionFromProgress: vi.fn(),
  openSessionTab: vi.fn(),
}))

const execFileAsync = promisify(execFile)

const GIT_IDENTITY = ['-c', 'user.name=Test', '-c', 'user.email=test@example.com']

const closers: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const close of closers.splice(0)) await close()
  vi.useRealTimers()
})

async function findFreePort(): Promise<number> {
  const probe = createNetServer()
  await new Promise<void>(resolve => {
    probe.listen(0, '127.0.0.1', resolve)
  })

  const address = probe.address()
  if (typeof address !== 'object' || address === null) throw new Error('no port assigned')

  const { port } = address
  await new Promise<void>(resolve => probe.close(() => resolve()))

  return port
}

async function startBoard({
  events = [],
  metadata,
  groups,
  transcriptRoots = [],
  isDataDirMissing = false,
}: {
  events?: Record<string, unknown>[]
  metadata?: Record<string, unknown>
  groups?: string[]
  transcriptRoots?: string[]
  isDataDirMissing?: boolean
} = {}): Promise<{
  origin: string
  metadataPath: string
  groupsPath: string
  port: number
  close: () => Promise<void>
}> {
  const root = await mkdtemp(join(tmpdir(), 'session-board-'))
  // The way a first run finds `~/.claude-board`: not there yet.
  const dir = isDataDirMissing ? join(root, 'not-yet') : root
  const eventLogPath = join(dir, 'events.jsonl')
  if (!isDataDirMissing) {
    await writeFile(eventLogPath, events.map(event => `${JSON.stringify(event)}\n`).join(''))
  }

  if (metadata) await writeFile(join(dir, 'sessions.json'), JSON.stringify(metadata))
  if (groups) await writeFile(join(dir, 'groups.json'), JSON.stringify(groups))

  // Read for real on every launch, so it has to exist on disk.
  const subagentGrantPath = join(root, 'subagent-grant.md')
  await writeFile(subagentGrantPath, 'Subagents are allowed.\n')

  const port = await findFreePort()
  const config: Config = {
    eventLogPath,
    metadataPath: join(dir, 'sessions.json'),
    groupsPath: join(dir, 'groups.json'),
    port,
    freshMinutes: 15,
    launchCommand: 'claude --resume {{id}} --append-system-prompt-file {{system}}',
    openFileCommand: 'code -- {{path}}',
    progressCommand: 'claude -n {{name}} --append-system-prompt-file {{system}} {{prompt}}',
    progressPrompt: 'Read {{progress}} and carry on.',
    subagentGrantPath,
    noProgressNote: 'Do not create a progress file.',
    newProgressNote: 'A progress file is waiting at {{progress}}.',
    transcriptRoots,
  }

  const board = createBoardServer({ config })
  await new Promise<void>(resolve => {
    board.server.listen(port, '127.0.0.1', resolve)
  })
  closers.push(() => board.close())

  return {
    origin: `http://127.0.0.1:${port}`,
    metadataPath: config.metadataPath,
    groupsPath: config.groupsPath,
    port,
    close: () => board.close(),
  }
}

/**
 * How long a frame is waited for before the assertion is allowed to fail.
 *
 * Building a snapshot spawns `ps` and stats every transcript, and advancing a
 * fake timer only drains microtasks, so the wait is for real I/O. A fixed 150ms
 * sleep stood here and failed whenever the machine was busy, which for a test
 * suite is most of the time. Well under `testTimeout`, so a frame that never
 * comes still reaches the assertion that fails with the real count; wait on
 * several streams together rather than in turn, or the bounds add up past it.
 */
const FRAME_WAIT_MS = 2000

/**
 * Open an event stream and keep every frame it sends.
 *
 * The count matters as much as the content: a test that only reads the newest
 * frame cannot tell a push that happened from one that never did.
 */
async function openFrames(port: number): Promise<{
  socket: Socket
  frames: Board[]
  staleErrors: string[]
  waitFor(count: number): Promise<void>
}> {
  const frames: Board[] = []
  const staleErrors: string[] = []
  let buffer = ''
  let onFrame: (() => void) | undefined

  const socket = createConnection({ port, host: '127.0.0.1' })
  socket.on('data', chunk => {
    buffer += chunk.toString()
    const parts = buffer.split('\n\n')
    buffer = parts.pop() ?? ''
    for (const part of parts) {
      // The response headers arrive glued to the first frame, so the payload is
      // the one line inside a part that starts with `data: `.
      const lines = part.split('\n')
      const line = lines.find(one => one.startsWith('data: '))
      if (!line) continue

      const payload = JSON.parse(line.slice('data: '.length))
      if (lines.includes('event: stale')) staleErrors.push(payload.error)
      else frames.push(payload)
    }
    onFrame?.()
  })

  await new Promise<void>(resolve => socket.once('connect', resolve))
  socket.write('GET /stream HTTP/1.1\r\nHost: localhost\r\n\r\n')
  await new Promise<void>(resolve => {
    onFrame = resolve
  })

  // Bounded, and it resolves rather than throwing: a frame that never comes has
  // to reach the caller's own assertion, which fails with the real count. An
  // open-ended wait for "the next frame" hangs on a trigger that is broken, and
  // a hanging test reports nothing at all.
  function waitFor(count: number): Promise<void> {
    if (frames.length >= count) return Promise.resolve()

    return new Promise<void>(resolve => {
      // Held as a plain `() => void`, because a bare `resolve()` reads to the
      // linter as a promise nobody handled.
      const done: () => void = resolve
      const timer = setTimeout(done, FRAME_WAIT_MS)
      onFrame = () => {
        if (frames.length < count) return
        clearTimeout(timer)
        done()
      }
    })
  }

  return { socket, frames, staleErrors, waitFor }
}

function parkedReasonIn(frame: Board | undefined): string | undefined {
  return frame?.groups.flatMap(group => group.rows)[0]?.parkedReason
}

/** A change the board really draws, for the tests that watch it arrive. */
function patchParkedReason(origin: string): Promise<Response> {
  return fetch(`${origin}/api/sessions/abc`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ parkedReason: 'a review' }),
  })
}

/** Resolves once the first frame has arrived, so the stream is really open. */
function openEventStream(port: number): Promise<Socket> {
  return new Promise(resolve => {
    const socket = createConnection({ port, host: '127.0.0.1' }, () => {
      socket.write('GET /stream HTTP/1.1\r\nHost: localhost\r\n\r\n')
    })
    socket.once('data', () => resolve(socket))
  })
}

async function isPortFree(port: number): Promise<boolean> {
  const probe = createNetServer()
  const listened = await new Promise<boolean>(resolve => {
    probe.once('error', () => resolve(false))
    probe.listen(port, '127.0.0.1', () => resolve(true))
  })
  await new Promise<void>(resolve => probe.close(() => resolve()))

  return listened
}

async function readMetadata(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, 'utf8'))
  } catch {
    return undefined
  }
}

it('serves the board on a first run, before its data directory exists', async () => {
  const board = await startBoard({ isDataDirMissing: true })

  const res = await fetch(`${board.origin}/`)

  expect(res.status).toBe(200)
})

it.each([
  { case: 'a body that is not JSON', path: '/api/sessions/abc', body: '{"name":' },
  { case: 'a session id that does not decode', path: '/api/sessions/%E0', body: '{}' },
  { case: 'a group name that does not decode', path: '/api/groups/%E0', body: '{}' },
])('answers 400 for $case', async ({ path, body }) => {
  const board = await startBoard()

  const res = await fetch(`${board.origin}${path}`, {
    method: 'PATCH',
    headers: { origin: board.origin, 'content-type': 'application/json' },
    body,
  })

  expect(res.status).toBe(400)
})

it('writes nothing at all when a field of the body is the wrong type', async () => {
  const board = await startBoard()

  const res = await fetch(`${board.origin}/api/sessions/abc`, {
    method: 'PATCH',
    headers: { origin: board.origin, 'content-type': 'application/json' },
    body: JSON.stringify({ name: 42, group: 'Bug week' }),
  })

  // Refused whole rather than half-applied, and said so: writing nothing behind
  // a 200 reads as an edit that quietly did not take.
  expect(res.status).toBe(400)
  expect(await readMetadata(board.metadataPath)).toBeUndefined()
})

it('refuses a rename onto a name another row on the board holds', async () => {
  const metadata = { abc: { name: 'old-work' }, live: { name: 'review-perf' } }
  const board = await startBoard({ metadata })

  const res = await fetch(`${board.origin}/api/sessions/abc`, {
    method: 'PATCH',
    headers: { origin: board.origin, 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'review-perf' }),
  })

  // Two rows under one name, one of them running, sends the other to the drawer:
  // the row just edited would vanish with no word why.
  expect(res.status).toBe(409)
  expect(await res.json()).toEqual({ error: 'review-perf is already on the board' })
  expect(await readMetadata(board.metadataPath)).toEqual(metadata)
})

it('refuses to bring a dismissed row back under a name another row now holds', async () => {
  const metadata = {
    abc: { name: 'review-perf', isDismissed: true },
    live: { name: 'review-perf' },
  }
  const board = await startBoard({ metadata })

  const res = await fetch(`${board.origin}/api/sessions/abc`, {
    method: 'PATCH',
    headers: { origin: board.origin, 'content-type': 'application/json' },
    body: JSON.stringify({ parkedReason: 'a review' }),
  })

  expect(res.status).toBe(409)
  expect(await readMetadata(board.metadataPath)).toEqual(metadata)
})

it('lets a row be saved again under the name it already has', async () => {
  const board = await startBoard({ metadata: { abc: { name: 'review-perf' } } })

  const res = await fetch(`${board.origin}/api/sessions/abc`, {
    method: 'PATCH',
    headers: { origin: board.origin, 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'review-perf', parkedReason: 'a review' }),
  })

  expect(res.status).toBe(200)
})

it('refuses a session name that is not kebab-case, and says which rule', async () => {
  const board = await startBoard()

  const res = await fetch(`${board.origin}/api/sessions/abc`, {
    method: 'PATCH',
    headers: { origin: board.origin, 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Impact Scoring' }),
  })

  expect(res.status).toBe(400)
  expect(await res.json()).toMatchObject({ error: expect.stringContaining('kebab-case') })
  expect(await readMetadata(board.metadataPath)).toBeUndefined()
})

it('still lets a name be cleared, leaving the row on the board', async () => {
  const board = await startBoard({ metadata: { abc: { name: 'impact-scoring' } } })

  const res = await fetch(`${board.origin}/api/sessions/abc`, {
    method: 'PATCH',
    headers: { origin: board.origin, 'content-type': 'application/json' },
    body: JSON.stringify({ name: null }),
  })

  expect(res.status).toBe(200)
  expect(await readMetadata(board.metadataPath)).toEqual({ abc: {} })
})

it('gives the port back even with an event stream still open', async () => {
  const board = await startBoard()
  const stream = await openEventStream(board.port)

  await board.close()
  stream.destroy()

  expect(await isPortFree(board.port)).toBe(true)
})

it('rebuilds on a timer, with no file it watches having changed', async () => {
  // `Date` is faked alongside the interval so the board really does come out
  // different on the tick. Nothing on disk moves: the drawer drops a session
  // once it is more than seven days old, and that is the clock alone.
  vi.useFakeTimers({ toFake: ['setInterval', 'Date'] })
  const startedAt = 1_700_000_000
  const sevenDays = 7 * 24 * 60 * 60
  vi.setSystemTime(startedAt * 1000)

  const board = await startBoard({
    // Unclaimed, with a minute left of the window it is drawn in. The prompt is
    // what keeps it in the drawer at all: a session nobody asked anything and
    // nothing named is dropped whatever its age.
    events: [
      { session_id: 'abc', hook_event_name: 'UserPromptSubmit', t: startedAt - sevenDays + 60 },
    ],
  })
  const stream = await openFrames(board.port)
  expect(stream.frames[0]?.unclaimed).toHaveLength(1)

  vi.setSystemTime((startedAt + 120) * 1000)
  await vi.advanceTimersByTimeAsync(10_000)
  await stream.waitFor(2)

  // Frame count, not just content: without the timer this stays at the one
  // frame the stream opened with, and the drawer keeps the row for good.
  expect(stream.frames).toHaveLength(2)
  expect(stream.frames[1]?.unclaimed).toHaveLength(0)
  stream.socket.destroy()
})

it('sends nothing on a tick that leaves the board exactly as it was', async () => {
  vi.useFakeTimers({ toFake: ['setInterval'] })

  const board = await startBoard({
    events: [{ session_id: 'abc', hook_event_name: 'SessionStart', t: 1_700_000_000 }],
    metadata: { abc: { name: 'impact-scoring' } },
  })
  const stream = await openFrames(board.port)

  await vi.advanceTimersByTimeAsync(30_000)

  // A real change afterwards, waited for. Whatever arrives next is frame two,
  // so a duplicate from one of the three ticks is caught as a second frame
  // carrying nothing new. Waiting a fixed stretch for a frame that never comes
  // is the alternative, and it is both slow and load-dependent.
  await patchParkedReason(board.origin)
  await stream.waitFor(2)

  expect(parkedReasonIn(stream.frames[1])).toBe('a review')
  expect(stream.frames).toHaveLength(2)
  stream.socket.destroy()
})

it('stays up through a hand edit that leaves sessions.json unreadable, and says why', async () => {
  const board = await startBoard({
    events: [{ session_id: 'abc', hook_event_name: 'SessionStart', t: 1_700_000_000 }],
    metadata: { abc: { name: 'impact-scoring' } },
  })
  const stream = await openFrames(board.port)

  // Long enough for the watcher's debounce to fire and the rebuild to fail
  // before the repair, or the two writes fold into one rebuild.
  await writeFile(board.metadataPath, '{ broken')
  await new Promise(resolve => setTimeout(resolve, 500))
  expect(stream.staleErrors).toHaveLength(1)
  expect(stream.staleErrors[0]).toMatch(/JSON/)

  // A tab opened now is told the same, rather than refused.
  const late = await openFrames(board.port)
  expect(late.staleErrors).toHaveLength(1)
  late.socket.destroy()

  await writeFile(
    board.metadataPath,
    JSON.stringify({ abc: { name: 'impact-scoring', parkedReason: 'a review' } }),
  )
  await stream.waitFor(2)

  expect(parkedReasonIn(stream.frames[1])).toBe('a review')
  stream.socket.destroy()
})

it('stays up when the event log cannot be read', async () => {
  const board = await startBoard({
    events: [{ session_id: 'abc', hook_event_name: 'SessionStart', t: 1_700_000_000 }],
    metadata: { abc: { name: 'impact-scoring' } },
  })
  const stream = await openFrames(board.port)

  // A directory where the log should be: every read of it fails.
  const eventLogPath = join(dirname(board.metadataPath), 'events.jsonl')
  await rm(eventLogPath)
  await mkdir(eventLogPath)
  await new Promise(resolve => setTimeout(resolve, 500))
  await patchParkedReason(board.origin)
  await stream.waitFor(2)

  expect(parkedReasonIn(stream.frames.at(-1))).toBe('a review')
  stream.socket.destroy()
})

it('sends a change to every tab, not only the one that asked for it', async () => {
  const board = await startBoard({
    events: [{ session_id: 'abc', hook_event_name: 'SessionStart', t: 1_700_000_000 }],
    metadata: { abc: { name: 'impact-scoring' } },
  })
  const first = await openFrames(board.port)
  const second = await openFrames(board.port)

  await patchParkedReason(board.origin)
  // Together, not one after the other: two bounds in a row add up past vitest's
  // own test timeout, and the test then reports a timeout rather than the frame
  // that went missing.
  await Promise.all([first.waitFor(2), second.waitFor(2)])

  expect(parkedReasonIn(first.frames[1])).toBe('a review')
  expect(parkedReasonIn(second.frames[1])).toBe('a review')
  first.socket.destroy()
  second.socket.destroy()
})

it('lists the progress files of the repo the session was working in', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'session-board-repo-')))
  await execFileAsync('git', ['-C', root, 'init', '-q'])
  await writeFile(join(root, 'a-task.progress.local.md'), '')

  const board = await startBoard({
    events: [{ hook_event_name: 'SessionStart', session_id: 'abc', t: 1, cwd: root }],
  })

  const res = await fetch(`${board.origin}/api/sessions/abc/progress-candidates`)

  expect(res.status).toBe(200)
  expect(await res.json()).toEqual({
    files: [{ path: join(root, 'a-task.progress.local.md'), slug: 'a-task' }],
  })
})

it('takes the directory from the session, not from a directory the caller names', async () => {
  const own = await realpath(await mkdtemp(join(tmpdir(), 'session-board-own-')))
  const other = await realpath(await mkdtemp(join(tmpdir(), 'session-board-other-')))
  await execFileAsync('git', ['-C', own, 'init', '-q'])
  await execFileAsync('git', ['-C', other, 'init', '-q'])
  await writeFile(join(own, 'mine.progress.local.md'), '')
  await writeFile(join(other, 'theirs.progress.local.md'), '')

  const board = await startBoard({
    events: [{ hook_event_name: 'SessionStart', session_id: 'abc', t: 1, cwd: own }],
  })

  const res = await fetch(
    `${board.origin}/api/sessions/abc/progress-candidates?cwd=${encodeURIComponent(other)}`,
  )

  expect(await res.json()).toEqual({
    files: [{ path: join(own, 'mine.progress.local.md'), slug: 'mine' }],
  })
})

it('falls back to the directory stored on an imported row that has no events', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'session-board-imported-')))
  await execFileAsync('git', ['-C', root, 'init', '-q'])
  await writeFile(join(root, 'a-task.progress.local.md'), '')

  const board = await startBoard({ metadata: { abc: { name: 'imported', cwd: root } } })

  const res = await fetch(`${board.origin}/api/sessions/abc/progress-candidates`)

  expect(await res.json()).toEqual({
    files: [{ path: join(root, 'a-task.progress.local.md'), slug: 'a-task' }],
  })
})

it('says so rather than guessing when a session has no directory recorded', async () => {
  const board = await startBoard()

  const res = await fetch(`${board.origin}/api/sessions/abc/progress-candidates`)

  expect(res.status).toBe(404)
  expect(await res.json()).toEqual({ error: 'no working directory recorded' })
})

it('refuses a POST carrying another site as its origin', async () => {
  const board = await startBoard()

  const res = await fetch(`${board.origin}/api/sessions/abc/open`, {
    method: 'POST',
    headers: { origin: 'https://evil.example', 'content-type': 'application/json' },
    body: JSON.stringify({ cwd: '/tmp' }),
  })

  expect(res.status).toBe(403)
})

it('refuses a read addressed to another site name, as DNS rebinding sends', async () => {
  const board = await startBoard()

  // A raw socket, since fetch will not set Host. A page on evil.example whose
  // name was pointed at 127.0.0.1 sends exactly this, and reads the answer.
  const socket = createConnection({ port: board.port, host: '127.0.0.1' })
  await new Promise<void>(resolve => socket.once('connect', resolve))
  socket.write(`GET /stream HTTP/1.1\r\nHost: evil.example:${board.port}\r\n\r\n`)
  const head = await new Promise<string>(resolve => {
    socket.once('data', chunk => resolve(chunk.toString()))
  })
  socket.destroy()

  expect(head).toMatch(/^HTTP\/1\.1 403/)
})

it('refuses the form-shaped POST that reaches a localhost port with no preflight', async () => {
  const board = await startBoard()

  // What a hostile page can send without the browser asking permission first:
  // a form POST, text/plain, whose body happens to parse as JSON.
  const res = await fetch(`${board.origin}/api/sessions/abc/open`, {
    method: 'POST',
    headers: { origin: 'https://evil.example', 'content-type': 'text/plain' },
    body: '{"cwd":"/tmp","z":"="}',
  })

  expect(res.status).toBe(403)
})

it('refuses a body that is not json even when no origin is sent', async () => {
  const board = await startBoard()

  const res = await fetch(`${board.origin}/api/sessions/abc/open`, {
    method: 'POST',
    headers: { 'content-type': 'text/plain' },
    body: '{"cwd":"/tmp"}',
  })

  expect(res.status).toBe(415)
})

it('refuses a session id that would not survive substitution into the launch command', async () => {
  const board = await startBoard()

  const res = await fetch(`${board.origin}/api/sessions/x%3B%20touch%20%2Ftmp%2Fpwned/open`, {
    method: 'POST',
    headers: { origin: board.origin, 'content-type': 'application/json' },
    body: JSON.stringify({ cwd: '/tmp' }),
  })

  expect(res.status).toBe(400)
})

it('refuses a cross-origin PATCH before it can write metadata', async () => {
  const board = await startBoard()

  const res = await fetch(`${board.origin}/api/sessions/abc`, {
    method: 'PATCH',
    headers: { origin: 'https://evil.example', 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'OWNED' }),
  })

  expect(res.status).toBe(403)
  expect(await readMetadata(board.metadataPath)).toBeUndefined()
})

it('refuses a cross-origin DELETE', async () => {
  const board = await startBoard()

  const res = await fetch(`${board.origin}/api/sessions/abc`, {
    method: 'DELETE',
    headers: { origin: 'https://evil.example' },
  })

  expect(res.status).toBe(403)
})

it('accepts a PATCH from the board page itself', async () => {
  const board = await startBoard()

  const res = await fetch(`${board.origin}/api/sessions/abc`, {
    method: 'PATCH',
    headers: { origin: board.origin, 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'impact-scoring' }),
  })

  expect(res.status).toBe(200)
  expect(await readMetadata(board.metadataPath)).toEqual({ abc: { name: 'impact-scoring' } })
})

it('accepts a json content-type that carries a charset', async () => {
  const board = await startBoard()

  const res = await fetch(`${board.origin}/api/sessions/abc`, {
    method: 'PATCH',
    headers: { origin: board.origin, 'content-type': 'application/json; charset=utf-8' },
    body: JSON.stringify({ name: 'impact-scoring' }),
  })

  expect(res.status).toBe(200)
})

it('still serves the board page, which sends no origin of its own', async () => {
  const board = await startBoard()

  const res = await fetch(board.origin)

  expect(res.status).toBe(200)
  expect(res.headers.get('content-type')).toContain('text/html')
})

it('clears the group when one is renamed to Ungrouped rather than storing that word', async () => {
  const board = await startBoard({ metadata: { abc: { name: 'soc2', group: 'Bug week' } } })

  const res = await fetch(`${board.origin}/api/sessions/abc`, {
    method: 'PATCH',
    headers: { origin: board.origin, 'content-type': 'application/json' },
    body: JSON.stringify({ group: 'Ungrouped' }),
  })

  // Storing it would stand a second heading of that name beside the one
  // buildBoard invents for the rows that have no group.
  expect(res.status).toBe(200)
  expect(await readMetadata(board.metadataPath)).toEqual({ abc: { name: 'soc2', order: 0 } })
})

it('marks a row relaunched so the fresh session takes the row over', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'session-board-progress-'))
  const progressPath = join(dir, 'soc2.progress.local.md')
  await writeFile(progressPath, '# soc2\n')

  const board = await startBoard({ metadata: { abc: { name: 'soc2', progressPath, cwd: dir } } })

  const res = await fetch(`${board.origin}/api/sessions/abc/open`, {
    method: 'POST',
    headers: { origin: board.origin, 'content-type': 'application/json' },
    body: '{}',
  })

  expect(res.status).toBe(200)
  expect(openSessionFromProgress).toHaveBeenCalledOnce()

  // A resume has no message to grant subagents in, so the grant arrives
  // appended to the system prompt instead.
  expect(vi.mocked(openSessionFromProgress).mock.calls.at(-1)?.[0]).toMatchObject({
    systemPrompt: 'Subagents are allowed.',
  })

  // Without this the new session claims itself from the name it was given and
  // the row that was clicked stays behind, showing the same name twice.
  const stored = (await readMetadata(board.metadataPath)) as {
    abc: { relaunchedAt?: number }
  }
  expect(stored.abc.relaunchedAt).toBeGreaterThan(0)
})

it.each([
  {
    transcript: 'a conversation',
    lines: [{ type: 'assistant', message: { usage: { input_tokens: 5 } } }],
    isReopened: true,
  },
  // What `/clear` and then exiting leaves behind.
  {
    transcript: 'nothing said since a /clear',
    lines: [{ type: 'user', message: { content: '<command-name>/clear</command-name>' } }],
    isReopened: false,
  },
])(
  'resumes a row with a progress file and a transcript holding $transcript',
  async ({ lines, isReopened }) => {
    const dir = await mkdtemp(join(tmpdir(), 'session-board-progress-'))
    const progressPath = join(dir, 'soc2.progress.local.md')
    await writeFile(progressPath, '# soc2\n')
    const root = await mkdtemp(join(tmpdir(), 'session-board-transcripts-'))
    await mkdir(join(root, '-Users-me-Code-repo'))
    await writeFile(
      join(root, '-Users-me-Code-repo', 'abc.jsonl'),
      lines.map(line => `${JSON.stringify(line)}\n`).join(''),
    )

    const board = await startBoard({
      metadata: { abc: { name: 'soc2', progressPath, cwd: dir } },
      transcriptRoots: [root],
    })
    vi.mocked(openSessionFromProgress).mockClear()
    vi.mocked(openSessionTab).mockClear()

    const res = await fetch(`${board.origin}/api/sessions/abc/open`, {
      method: 'POST',
      headers: { origin: board.origin, 'content-type': 'application/json' },
      body: '{}',
    })

    expect(res.status).toBe(200)
    expect(vi.mocked(openSessionTab).mock.calls).toHaveLength(isReopened ? 1 : 0)
    expect(vi.mocked(openSessionFromProgress).mock.calls).toHaveLength(isReopened ? 0 : 1)
    // On a reopen, a mark would hand the row to the next session that starts
    // under its name.
    const stored = expect(await readMetadata(board.metadataPath))
    ;(isReopened ? stored.not : stored).toHaveProperty('abc.relaunchedAt')
  },
)

it('grants subagents to a row with no progress file, which reopens its conversation', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'session-board-plain-'))
  const board = await startBoard({ metadata: { abc: { name: 'soc2', cwd: dir } } })

  const res = await fetch(`${board.origin}/api/sessions/abc/open`, {
    method: 'POST',
    headers: { origin: board.origin, 'content-type': 'application/json' },
    body: '{}',
  })

  expect(res.status).toBe(200)
  expect(vi.mocked(openSessionTab).mock.calls.at(-1)?.[0]).toMatchObject({
    systemPrompt: 'Subagents are allowed.',
  })
})

it("resumes in the session's own directory, whatever the request names", async () => {
  const board = await startBoard({
    events: [{ hook_event_name: 'SessionStart', session_id: 'abc', t: 1, cwd: '/repo/own' }],
  })

  const res = await fetch(`${board.origin}/api/sessions/abc/open`, {
    method: 'POST',
    headers: { origin: board.origin, 'content-type': 'application/json' },
    body: JSON.stringify({ cwd: '/tmp/elsewhere' }),
  })

  expect(res.status).toBe(200)
  expect(vi.mocked(openSessionTab).mock.calls.at(-1)?.[0]).toMatchObject({ cwd: '/repo/own' })
})

it('resumes in a directory set by hand over the one its events report', async () => {
  const board = await startBoard({
    metadata: { abc: { name: 'audit', cwd: '/repo/set-by-hand' } },
    events: [{ hook_event_name: 'SessionStart', session_id: 'abc', t: 1, cwd: '/repo/own' }],
  })

  await fetch(`${board.origin}/api/sessions/abc/open`, {
    method: 'POST',
    headers: { origin: board.origin, 'content-type': 'application/json' },
    body: '{}',
  })

  expect(vi.mocked(openSessionTab).mock.calls.at(-1)?.[0]).toMatchObject({
    cwd: '/repo/set-by-hand',
  })
})

it.each([
  ['shows the tab a session is open in', '/dev/ttys001', true, 200, 1],
  ['says so when no Ghostty tab has that terminal', '/dev/ttys001', false, 404, 1],
  ['refuses to show a session with no terminal', undefined, true, 404, 0],
])('%s', async (_what, terminal, isFound, status, focusCount) => {
  vi.mocked(listProcesses).mockResolvedValueOnce(
    new Map([[900, { pid: 900, startedAt: 1, command: 'claude', terminal }]]),
  )
  vi.mocked(focusTerminal).mockClear().mockResolvedValue(isFound)
  const board = await startBoard({
    events: [{ hook_event_name: 'UserPromptSubmit', session_id: 'abc', t: 2, hook_ppid: 900 }],
  })

  const res = await fetch(`${board.origin}/api/sessions/abc/view`, {
    method: 'POST',
    headers: { origin: board.origin, 'content-type': 'application/json' },
  })

  expect(res.status).toBe(status)
  expect(vi.mocked(focusTerminal).mock.calls).toEqual(
    Array.from({ length: focusCount }, () => ['/dev/ttys001']),
  )
})

it('refuses to resume a session with no directory recorded', async () => {
  const board = await startBoard({ metadata: { abc: { name: 'soc2' } } })
  vi.mocked(openSessionTab).mockClear()

  const res = await fetch(`${board.origin}/api/sessions/abc/open`, {
    method: 'POST',
    headers: { origin: board.origin, 'content-type': 'application/json' },
    body: '{}',
  })

  expect(res.status).toBe(404)
  expect(openSessionTab).not.toHaveBeenCalled()
})

it('marks the row before the launch, so a fast session cannot start ahead of the mark', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'session-board-progress-'))
  const progressPath = join(dir, 'soc2.progress.local.md')
  await writeFile(progressPath, '# soc2\n')

  const board = await startBoard({ metadata: { abc: { name: 'soc2', progressPath, cwd: dir } } })

  // Opening the tab takes about a second and the session it starts fires its
  // first event moments later. A mark made after that returns is timed after
  // the event it is meant to catch, and the row is never paired with the
  // session it asked for.
  let markedBeforeLaunch: unknown
  vi.mocked(openSessionFromProgress).mockImplementationOnce(async () => {
    markedBeforeLaunch = ((await readMetadata(board.metadataPath)) as { abc: unknown }).abc
  })

  const res = await fetch(`${board.origin}/api/sessions/abc/open`, {
    method: 'POST',
    headers: { origin: board.origin, 'content-type': 'application/json' },
    body: '{}',
  })

  expect(res.status).toBe(200)
  expect(markedBeforeLaunch).toMatchObject({ relaunchedAt: expect.any(Number) })
})

/** A request to the group endpoints, which take a name rather than a session id. */
function groupRequest({
  origin,
  path,
  method,
  body,
}: {
  origin: string
  path: string
  method: string
  body?: unknown
}): Promise<Response> {
  return fetch(`${origin}/api/groups${path}`, {
    method,
    headers: { origin, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
}

it('creates a group that has no sessions in it yet', async () => {
  const board = await startBoard()

  const res = await groupRequest({
    origin: board.origin,
    path: '',
    method: 'POST',
    body: { name: 'Bug week' },
  })

  expect(res.status).toBe(200)
  expect(await readMetadata(board.groupsPath)).toEqual(['Bug week'])
})

it('refuses a second group of the same name', async () => {
  const board = await startBoard({ groups: ['Bug week'] })

  const res = await groupRequest({
    origin: board.origin,
    path: '',
    method: 'POST',
    body: { name: 'Bug week' },
  })

  expect(res.status).toBe(409)
  expect(await readMetadata(board.groupsPath)).toEqual(['Bug week'])
})

it('refuses Ungrouped as a group name, and says why', async () => {
  const board = await startBoard()

  const res = await groupRequest({
    origin: board.origin,
    path: '',
    method: 'POST',
    body: { name: 'ungrouped' },
  })

  expect(res.status).toBe(400)
  expect(await res.json()).toEqual({
    error: 'Ungrouped is where a row with no group goes, so it cannot be a group',
  })
})

it('renames a group and every row in it at once', async () => {
  const board = await startBoard({
    groups: ['Bug week'],
    metadata: { abc: { name: 'impact', group: 'Bug week' }, xyz: { name: 'loose' } },
  })

  const res = await groupRequest({
    origin: board.origin,
    path: `/${encodeURIComponent('Bug week')}`,
    method: 'PATCH',
    body: { name: 'Bug month' },
  })

  expect(res.status).toBe(200)
  expect(await readMetadata(board.groupsPath)).toEqual(['Bug month'])
  // Both halves move together: the snapshot registers every group it meets on a
  // row, so a row left behind would bring the old name straight back.
  expect(await readMetadata(board.metadataPath)).toEqual({
    abc: { name: 'impact', group: 'Bug month' },
    xyz: { name: 'loose' },
  })
})

it('deletes a group and drops its rows into Ungrouped', async () => {
  const board = await startBoard({
    groups: ['Bug week'],
    metadata: { abc: { name: 'impact', group: 'Bug week' } },
  })

  const res = await groupRequest({
    origin: board.origin,
    path: `/${encodeURIComponent('Bug week')}`,
    method: 'DELETE',
  })

  expect(res.status).toBe(200)
  expect(await readMetadata(board.groupsPath)).toEqual([])
  expect(await readMetadata(board.metadataPath)).toEqual({ abc: { name: 'impact' } })
})

it('moves a group above another one', async () => {
  const board = await startBoard({ groups: ['A', 'B', 'C'] })

  const res = await groupRequest({
    origin: board.origin,
    path: '/C',
    method: 'PATCH',
    body: { before: 'A' },
  })

  expect(res.status).toBe(200)
  expect(await readMetadata(board.groupsPath)).toEqual(['C', 'A', 'B'])
})

it.each([
  ['moving', { before: null }],
  ['renaming', { name: 'B' }],
])('answers 404 for %s a group that no longer exists', async (_action, body) => {
  const board = await startBoard({ groups: ['A'] })

  const res = await groupRequest({ origin: board.origin, path: '/gone', method: 'PATCH', body })

  expect(res.status).toBe(404)
  expect(await readMetadata(board.groupsPath)).toEqual(['A'])
})

it("puts the rows of a group renamed onto another one below that group's own", async () => {
  const board = await startBoard({
    groups: ['A', 'B'],
    metadata: { a: { group: 'A', order: 0 }, b: { group: 'B', order: 0 } },
  })

  await groupRequest({ origin: board.origin, path: '/A', method: 'PATCH', body: { name: 'B' } })

  // The next snapshot numbers the unplaced row after B's own.
  expect(await readMetadata(board.metadataPath)).toEqual({
    a: { group: 'B' },
    b: { group: 'B', order: 0 },
  })
})

it('keeps the order of rows in a group renamed to its own name', async () => {
  const board = await startBoard({
    groups: ['A'],
    metadata: { a: { group: 'A', order: 1 }, b: { group: 'A', order: 0 } },
  })

  await groupRequest({ origin: board.origin, path: '/A', method: 'PATCH', body: { name: 'A' } })

  expect(await readMetadata(board.metadataPath)).toEqual({
    a: { group: 'A', order: 1 },
    b: { group: 'A', order: 0 },
  })
})

it('places a dragged row above the one it was dropped on, moving its group too', async () => {
  const board = await startBoard({
    metadata: {
      a: { name: 'a', group: 'A', order: 0 },
      b: { name: 'b', group: 'B', order: 0 },
      c: { name: 'c', group: 'B', order: 1 },
    },
  })

  const res = await fetch(`${board.origin}/api/sessions/a`, {
    method: 'PATCH',
    headers: { origin: board.origin, 'content-type': 'application/json' },
    body: JSON.stringify({ group: 'B', before: 'c' }),
  })

  expect(res.status).toBe(200)
  expect(await readMetadata(board.metadataPath)).toEqual({
    a: { name: 'a', group: 'B', order: 1 },
    b: { name: 'b', group: 'B', order: 0 },
    c: { name: 'c', group: 'B', order: 2 },
  })
})

it('keeps a deleted group gone when a snapshot was already being built', async () => {
  const roots = await Promise.all([1, 2, 3, 4, 5, 6].map(() => gitRepo()))
  const metadata = Object.fromEntries(
    roots.map((_, index) => [`s${index}`, { name: `work-${index}`, group: 'Bug week' }]),
  )
  const board = await startBoard({
    groups: ['Bug week'],
    metadata,
    events: roots.map((cwd, index) => ({
      session_id: `s${index}`,
      hook_event_name: 'SessionStart',
      t: 1_800_000_000,
      cwd,
    })),
  })
  const socket = await openEventStream(board.port)

  // The edit answers before its repaint is built, so the delete arrives while
  // that snapshot is still reading the rows as they were.
  await fetch(`${board.origin}/api/sessions/s0`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ parkedReason: 'a review' }),
  })
  await groupRequest({
    origin: board.origin,
    path: `/${encodeURIComponent('Bug week')}`,
    method: 'DELETE',
  })
  await new Promise(resolve => setTimeout(resolve, 1000))
  socket.destroy()

  expect(await readMetadata(board.groupsPath)).toEqual([])
})

/** A real repository, since resolveRepoRoot runs git for real. */
async function gitRepo(): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'session-board-repo-')))
  await execFileAsync('git', ['-C', root, 'init', '-q'])

  return root
}

function postSession(board: { origin: string }, body: Record<string, unknown>): Promise<Response> {
  return fetch(`${board.origin}/api/sessions`, {
    method: 'POST',
    headers: { origin: board.origin, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

it('offers the repo roots the directories in the log collapse onto', async () => {
  const root = await gitRepo()
  const nested = join(root, 'apps', 'web')
  await execFileAsync('mkdir', ['-p', nested])
  const board = await startBoard({
    events: [
      { session_id: 'a', hook_event_name: 'SessionStart', t: 1, cwd: root },
      { session_id: 'b', hook_event_name: 'SessionStart', t: 2, cwd: nested },
    ],
  })

  const res = await fetch(`${board.origin}/api/repos`)

  // One root, not two directories: the subdirectory collapsed onto it.
  expect(await res.json()).toEqual({ repos: [root] })
})

it('starts a session under a pending row carrying the name and the group', async () => {
  const root = await gitRepo()
  const board = await startBoard()

  const res = await postSession(board, {
    name: 'review-perf',
    group: 'Bug week',
    cwd: root,
    createProgressFile: false,
  })
  const answer = (await res.json()) as { sessionId: string }

  expect(res.status).toBe(200)
  expect(answer.sessionId).toMatch(/^pending-/)
  expect(await readMetadata(board.metadataPath)).toEqual({
    [answer.sessionId]: {
      name: 'review-perf',
      group: 'Bug week',
      // No lastActive: a placeholder id has no transcript, so a row that drew
      // straight away would appear struck through with a dead resume button.
      relaunchedAt: expect.any(Number),
    },
  })
})

it('writes the progress file at the repo root and links the row to it', async () => {
  const root = await gitRepo()
  const board = await startBoard()

  const res = await postSession(board, {
    name: 'review-perf',
    cwd: root,
    createProgressFile: true,
  })
  const answer = (await res.json()) as { progressPath: string; isProgressFileNew: boolean }

  expect(answer.progressPath).toBe(join(root, 'review-perf.progress.local.md'))
  expect(answer.isProgressFileNew).toBe(true)
  expect(await readFile(answer.progressPath, 'utf8')).toMatch(/^# Review perf\n/)
})

it('tells a session with a brand new progress file nothing at all', async () => {
  const root = await gitRepo()
  const board = await startBoard()

  await postSession(board, { name: 'review-perf', cwd: root, createProgressFile: true })

  // An empty file is nothing to carry on from, and a first prompt would be
  // answered before the task had been typed.
  expect(vi.mocked(openNewSession).mock.calls.at(-1)?.[0]).toMatchObject({
    name: 'review-perf',
    prompt: undefined,
    cwd: root,
  })
})

it('tells a session to carry on when the progress file already held work', async () => {
  const root = await gitRepo()
  const existing = join(root, 'review-perf.progress.local.md')
  await writeFile(existing, 'half done\n')
  const board = await startBoard()

  const res = await postSession(board, {
    name: 'review-perf',
    cwd: root,
    createProgressFile: true,
  })

  expect(await res.json()).toMatchObject({ isProgressFileNew: false })
  expect(await readFile(existing, 'utf8')).toBe('half done\n')
  expect(vi.mocked(openNewSession).mock.calls.at(-1)?.[0]).toMatchObject({
    prompt: `Read ${existing} and carry on.`,
  })
})

it('starts no progress file when the box is unchecked', async () => {
  const root = await gitRepo()
  const board = await startBoard()

  await postSession(board, { name: 'review-perf', cwd: root, createProgressFile: false })

  expect(await findProgressFiles(root)).toEqual([])
  expect(vi.mocked(openNewSession).mock.calls.at(-1)?.[0]).toMatchObject({ prompt: undefined })
})

/** What the last new session had appended to its system prompt. */
function lastSystemPrompt(): string {
  const args = vi.mocked(openNewSession).mock.calls.at(-1)?.[0]
  if (!args) throw new Error('no session was launched')

  return args.systemPrompt
}

it('tells a session started with the box unchecked not to write a progress file', async () => {
  const root = await gitRepo()
  const board = await startBoard()

  await postSession(board, { name: 'review-perf', cwd: root, createProgressFile: false })

  // This session is given no first prompt, so the appended system prompt is the
  // only thing that reaches it before you type.
  expect(lastSystemPrompt()).toBe('Subagents are allowed.\n\nDo not create a progress file.')
})

it('names the progress file it just created, since no first prompt does', async () => {
  const root = await gitRepo()
  const board = await startBoard()

  await postSession(board, { name: 'review-perf', cwd: root, createProgressFile: true })

  expect(lastSystemPrompt()).toBe(
    `Subagents are allowed.\n\nA progress file is waiting at ${join(root, 'review-perf.progress.local.md')}.`,
  )
})

it('appends neither note when the first prompt already names the file', async () => {
  const root = await gitRepo()
  await writeFile(join(root, 'review-perf.progress.local.md'), 'half done\n')
  const board = await startBoard()

  await postSession(board, { name: 'review-perf', cwd: root, createProgressFile: true })

  expect(lastSystemPrompt()).toBe('Subagents are allowed.')
})

it('launches at the repo root when a worktree was typed, and says which root', async () => {
  const root = await gitRepo()
  await execFileAsync('git', [
    '-C',
    root,
    ...GIT_IDENTITY,
    'commit',
    '-q',
    '--allow-empty',
    '-m',
    'first',
  ])
  const worktree = join(await realpath(await mkdtemp(join(tmpdir(), 'session-board-wt-'))), 'side')
  await execFileAsync('git', ['-C', root, 'worktree', 'add', '-q', worktree, '-b', 'side'])
  const board = await startBoard()

  const res = await postSession(board, {
    name: 'review-perf',
    cwd: worktree,
    createProgressFile: true,
  })
  const answer = (await res.json()) as { cwd: string; progressPath: string }

  // Corrected rather than refused, and the answer names the root so the
  // correction is visible.
  expect(answer.cwd).toBe(root)
  expect(answer.progressPath).toBe(join(root, 'review-perf.progress.local.md'))
  expect(vi.mocked(openNewSession).mock.calls.at(-1)?.[0]).toMatchObject({ cwd: root })
})

it('starts a session in a directory that is in no repository', async () => {
  const plain = await realpath(await mkdtemp(join(tmpdir(), 'session-board-plain-')))
  const board = await startBoard()

  const res = await postSession(board, {
    name: 'review-perf',
    cwd: plain,
    createProgressFile: true,
  })

  expect(res.status).toBe(200)
  expect(await res.json()).toMatchObject({
    cwd: plain,
    progressPath: join(plain, 'review-perf.progress.local.md'),
  })
  expect(vi.mocked(openNewSession).mock.calls.at(-1)?.[0]).toMatchObject({ cwd: plain })
})

it.each([
  {
    failure: 'the grant cannot be read',
    breakBoard: (dataDir: string) => rm(join(dataDir, 'subagent-grant.md')),
  },
  {
    failure: 'the row cannot be written',
    breakBoard: async (dataDir: string) => {
      await chmod(dataDir, 0o555)
      closers.push(() => chmod(dataDir, 0o755))
    },
  },
])('leaves no progress file behind when $failure', async ({ breakBoard }) => {
  const plain = await realpath(await mkdtemp(join(tmpdir(), 'session-board-plain-')))
  const board = await startBoard()
  await breakBoard(dirname(board.metadataPath))

  const res = await postSession(board, {
    name: 'review-perf',
    cwd: plain,
    createProgressFile: true,
  })

  expect(res.status).toBe(500)
  await expect(readFile(join(plain, 'review-perf.progress.local.md'))).rejects.toThrow('ENOENT')
})

it('refuses a directory that does not exist', async () => {
  const missing = join(await realpath(tmpdir()), 'session-board-missing', 'nowhere')
  const board = await startBoard()

  const res = await postSession(board, {
    name: 'review-perf',
    cwd: missing,
    createProgressFile: true,
  })

  expect(res.status).toBe(400)
  expect(await res.json()).toEqual({ error: `${missing} is not a directory` })
  expect(await readMetadata(board.metadataPath)).toBeUndefined()
})

it('refuses a relative directory', async () => {
  const board = await startBoard()

  const res = await postSession(board, {
    name: 'review-perf',
    cwd: 'Code/marketplace',
    createProgressFile: true,
  })

  expect(res.status).toBe(400)
  expect(await res.json()).toEqual({ error: 'a working directory has to be an absolute path' })
})

it('refuses a name another row on the board already holds', async () => {
  const root = await gitRepo()
  const board = await startBoard({ metadata: { abc: { name: 'review-perf' } } })

  const res = await postSession(board, {
    name: 'review-perf',
    cwd: root,
    createProgressFile: true,
  })

  // The relaunch pairing keys on the name, so two rows waiting under one would
  // race for the same SessionStart.
  expect(res.status).toBe(409)
  expect(await res.json()).toEqual({ error: 'review-perf is already on the board' })
  expect(await findProgressFiles(root)).toEqual([])
})

it('lets a name a superseded row left behind be used again', async () => {
  const root = await gitRepo()
  const board = await startBoard({
    metadata: { abc: { name: 'review-perf', supersededBy: 'def' } },
  })

  const res = await postSession(board, {
    name: 'review-perf',
    cwd: root,
    createProgressFile: false,
  })

  expect(res.status).toBe(200)
})

it('refuses a session name that is not kebab-case', async () => {
  const root = await gitRepo()
  const board = await startBoard()

  const res = await postSession(board, {
    name: 'Review Perf',
    cwd: root,
    createProgressFile: true,
  })

  expect(res.status).toBe(400)
  expect(await findProgressFiles(root)).toEqual([])
})

it('stores no group at all for a session started from Ungrouped', async () => {
  const root = await gitRepo()
  const board = await startBoard()

  const res = await postSession(board, {
    name: 'review-perf',
    group: 'Ungrouped',
    cwd: root,
    createProgressFile: false,
  })
  const { sessionId } = (await res.json()) as { sessionId: string }

  // Ungrouped is the absence of a group, so storing the word would draw a
  // second heading of that name beside the one buildBoard invents.
  expect(await readMetadata(board.metadataPath)).toEqual({
    [sessionId]: { name: 'review-perf', relaunchedAt: expect.any(Number) },
  })
})

it('takes the row back when the tab could not be opened', async () => {
  const root = await gitRepo()
  const board = await startBoard()
  vi.mocked(openNewSession).mockRejectedValueOnce(new Error('Ghostty would not open a tab'))

  const failed = await postSession(board, {
    name: 'review-perf',
    cwd: root,
    createProgressFile: true,
  })

  expect(failed.status).toBe(500)
  // The row is written before the launch so the session about to start can be
  // paired with it. No session started, so nothing will ever pair, and the row
  // carries no `lastActive` and so draws nothing: left behind it would hold the
  // name against every later attempt with no row on screen to delete.
  expect(await readMetadata(board.metadataPath)).toEqual({})
  // The file was written for that session too. Left behind, the next attempt
  // would find it already there and tell its session to carry on from a
  // template holding nothing.
  expect(await findProgressFiles(root)).toEqual([])

  const second = await postSession(board, {
    name: 'review-perf',
    cwd: root,
    createProgressFile: true,
  })

  expect(second.status).toBe(200)
  expect(await second.json()).toMatchObject({ isProgressFileNew: true })
})
