import { type FileHandle, open } from 'node:fs/promises'
import { isFileNotFound } from '@personal-automation/common/errors'
import { z } from 'zod'
import type { Transcript } from './transcripts.js'

const CHUNK_BYTES = 1024 * 1024

const NEWLINE = 0x0a

const STOPPED_PREFIX = 'Successfully stopped task'

// Claude Code's own file, so only the fields read here are checked.
const recordSchema = z.object({
  isSidechain: z.boolean().optional(),
  timestamp: z.string().optional(),
  toolUseResult: z.unknown().optional(),
  content: z.unknown().optional(),
  attachment: z.object({ prompt: z.unknown().optional() }).optional(),
  message: z.object({ content: z.unknown().optional() }).optional(),
})

const launchSchema = z.union([
  z
    .object({ backgroundTaskId: z.string() })
    .transform(result => ({ id: result.backgroundTaskId, isShell: true })),
  z
    .object({
      status: z.literal('async_launched'),
      agentId: z.string().optional(),
      taskId: z.string().optional(),
    })
    .transform(result => ({ id: result.agentId || result.taskId, isShell: false })),
  z
    .object({ status: z.literal('forked'), background: z.literal(true), agentId: z.string() })
    .transform(result => ({ id: result.agentId, isShell: false })),
])

const stopSchema = z.object({ task_id: z.string(), message: z.string().startsWith(STOPPED_PREFIX) })

const textItemSchema = z.object({ text: z.string() })

// Anchored to the start, so a notification quoted inside other text is not one.
const NOTIFICATION = /^<task-notification>\s*<task-id>([^<]+)<\/task-id>/

// An agent that stops while a background task of its own still runs notifies
// too, and carries on once that task reports.
const STILL_WAITING = /<summary>[^<]*is waiting on its own background work<\/summary>/

export interface TaskLaunch {
  /** Unix seconds. */
  at: number
  /**
   * A shell can outlive the work it was started for, as a dev server or a
   * polling loop does. An agent always finishes and reports.
   */
  isShell: boolean
}

type TaskChange = ({ kind: 'launch'; id: string } & TaskLaunch) | { kind: 'end'; id: string }

function finishedIdIn(text: unknown): string | undefined {
  if (typeof text !== 'string' || STILL_WAITING.test(text)) return undefined

  return NOTIFICATION.exec(text)?.[1]
}

function messageTexts(content: unknown): unknown[] {
  if (!Array.isArray(content)) return [content]

  return content.map(item => textItemSchema.safeParse(item).data?.text)
}

function changesIn(line: string): TaskChange[] {
  // Most lines are turns and ordinary tool results, and parsing each would cost
  // more than the read.
  if (
    !line.includes('<task-notification>') &&
    !line.includes('backgroundTaskId') &&
    !line.includes('"async_launched"') &&
    !line.includes('"forked"') &&
    !line.includes(STOPPED_PREFIX)
  ) {
    return []
  }

  let json: unknown
  try {
    json = JSON.parse(line)
  } catch (error) {
    if (error instanceof SyntaxError) return []

    throw error
  }

  const record = recordSchema.safeParse(json).data
  // A subagent's own background work is waited on by the subagent, which the
  // session already waits on.
  if (!record || record.isSidechain) return []

  const changes: TaskChange[] = []
  const launched = launchSchema.safeParse(record.toolUseResult).data
  const launchedMs = record.timestamp ? Date.parse(record.timestamp) : Number.NaN
  if (launched?.id && !Number.isNaN(launchedMs)) {
    changes.push({
      kind: 'launch',
      id: launched.id,
      at: Math.floor(launchedMs / 1000),
      isShell: launched.isShell,
    })
  }

  const stopped = stopSchema.safeParse(record.toolUseResult).data
  if (stopped) changes.push({ kind: 'end', id: stopped.task_id })

  // A finished task's notice is queued, attached to the next turn, or sent as a
  // prompt, depending on whether the session was busy when it finished.
  for (const text of [
    record.content,
    record.attachment?.prompt,
    ...messageTexts(record.message?.content),
  ]) {
    const id = finishedIdIn(text)
    if (id) changes.push({ kind: 'end', id })
  }

  return changes
}

interface ReadState {
  /** Where the next read starts: just past the last whole line read. */
  offset: number
  /** Each unfinished task, by task id. */
  open: Map<string, TaskLaunch>
}

async function openTranscript(path: string): Promise<FileHandle | undefined> {
  try {
    return await open(path, 'r')
  } catch (error) {
    if (isFileNotFound(error)) return undefined

    throw error
  }
}

/** Reads the whole lines written since `state.offset`, and updates `state` in place. */
async function readOnward({
  path,
  size,
  state,
}: {
  path: string
  size: number
  state: ReadState
}): Promise<boolean> {
  const handle = await openTranscript(path)
  if (!handle) return false

  try {
    // The pieces of a line that runs past the end of the chunk it began in.
    let pending: Buffer[] = []
    let position = state.offset

    while (position < size) {
      const chunk = Buffer.alloc(Math.min(CHUNK_BYTES, size - position))
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, position)
      if (bytesRead === 0) break

      let lineStart = 0
      for (let index = 0; index < bytesRead; index += 1) {
        if (chunk[index] !== NEWLINE) continue

        const line = Buffer.concat([...pending, chunk.subarray(lineStart, index)])
        pending = []
        for (const change of changesIn(line.toString('utf8'))) {
          if (change.kind === 'launch') {
            state.open.set(change.id, { at: change.at, isShell: change.isShell })
          } else state.open.delete(change.id)
        }

        lineStart = index + 1
        state.offset = position + lineStart
      }

      pending.push(chunk.subarray(lineStart, bytesRead))
      position += bytesRead
    }

    return true
  } finally {
    await handle.close()
  }
}

export interface BackgroundTaskReader {
  /**
   * Each still-running background task of a session: shells, agents, forked
   * skills and workflows. A session with none is left out.
   */
  read(input: { transcripts: Map<string, Transcript> }): Promise<Map<string, TaskLaunch[]>>
}

/**
 * Background tasks read out of the session transcripts.
 *
 * A factory for the read position: a task can be launched hours before it
 * finishes, so the whole transcript counts, and reading it all again every
 * snapshot would cost tens of megabytes a time. Each file is read on from where
 * the last read stopped.
 */
export function createBackgroundTaskReader(): BackgroundTaskReader {
  let states = new Map<string, ReadState>()

  async function read({
    transcripts,
  }: {
    transcripts: Map<string, Transcript>
  }): Promise<Map<string, TaskLaunch[]>> {
    const next = new Map<string, ReadState>()
    const answers = new Map<string, TaskLaunch[]>()

    await Promise.all(
      [...transcripts].map(async ([sessionId, { path, size }]) => {
        const known = states.get(path)
        // A transcript only grows, so a smaller one was rewritten from scratch.
        const state: ReadState =
          known && known.offset <= size ? known : { offset: 0, open: new Map() }
        if (!(await readOnward({ path, size, state }))) return

        next.set(path, state)
        if (state.open.size > 0) answers.set(sessionId, [...state.open.values()])
      }),
    )

    states = next

    return answers
  }

  return { read }
}
