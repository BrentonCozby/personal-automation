import { appendFile, mkdtemp, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { createBackgroundTaskReader, type TaskLaunch } from './background-tasks.js'
import type { Transcript } from './transcripts.js'

const LAUNCHED_AT = '2026-12-10T19:45:45.000Z'
const LAUNCHED_AT_SECONDS = Date.parse(LAUNCHED_AT) / 1000

function toolResult({
  result,
  isSidechain = false,
}: {
  result: Record<string, unknown>
  isSidechain?: boolean
}): string {
  return JSON.stringify({
    type: 'user',
    isSidechain,
    timestamp: LAUNCHED_AT,
    message: { role: 'user', content: [{ type: 'tool_result', content: 'ok' }] },
    toolUseResult: result,
  })
}

const shellLaunch = (id: string): string =>
  toolResult({ result: { stdout: '', backgroundTaskId: id } })

const agentLaunch = (id: string): string =>
  toolResult({ result: { isAsync: true, status: 'async_launched', agentId: id } })

function notification(id: string): string {
  return `<task-notification>\n<task-id>${id}</task-id>\n<status>completed</status>\n</task-notification>`
}

async function transcriptOf(lines: string[]): Promise<Transcript> {
  const path = join(await mkdtemp(join(tmpdir(), 'session-board-tasks-')), 'abc.jsonl')
  await writeFile(path, `${lines.join('\n')}\n`)

  return describe(path)
}

async function describe(path: string): Promise<Transcript> {
  const info = await stat(path)

  return { path, writtenAt: 0, size: info.size, modifiedMs: info.mtimeMs }
}

async function launchesOf(transcript: Transcript): Promise<TaskLaunch[] | undefined> {
  const reader = createBackgroundTaskReader()
  const answers = await reader.read({ transcripts: new Map([['abc', transcript]]) })

  return answers.get('abc')
}

async function openLaunches(transcript: Transcript): Promise<number[] | undefined> {
  return (await launchesOf(transcript))?.map(launch => launch.at)
}

it.each([
  ['a background shell', shellLaunch('bni2x6sre'), true],
  ['a background agent', agentLaunch('a70a180e92e16ba94'), false],
  [
    'a forked skill',
    toolResult({ result: { status: 'forked', background: true, agentId: 'ab746c428dd0fa20c' } }),
    false,
  ],
  ['a workflow', toolResult({ result: { status: 'async_launched', taskId: 'wwro4m1ok' } }), false],
])('counts %s that has not finished', async (_kind, line, isShell) => {
  expect(await launchesOf(await transcriptOf([line]))).toEqual([
    { at: LAUNCHED_AT_SECONDS, isShell },
  ])
})

it.each([
  ['queued', JSON.stringify({ type: 'queue-operation', content: notification('bni2x6sre') })],
  [
    'attached',
    JSON.stringify({ type: 'attachment', attachment: { prompt: notification('bni2x6sre') } }),
  ],
  [
    'sent as a prompt',
    JSON.stringify({ type: 'user', message: { role: 'user', content: notification('bni2x6sre') } }),
  ],
  [
    'stopped by hand',
    toolResult({
      result: { message: 'Successfully stopped task: bni2x6sre (sleep 60)', task_id: 'bni2x6sre' },
    }),
  ],
])('drops a task once its end is %s', async (_how, end) => {
  expect(await openLaunches(await transcriptOf([shellLaunch('bni2x6sre'), end]))).toBeUndefined()
})

it('keeps an agent that stopped to wait on its own background work', async () => {
  const waiting = JSON.stringify({
    type: 'queue-operation',
    content:
      '<task-notification>\n<task-id>a1</task-id>\n<status>completed</status>\n<summary>Agent "Open PR" is waiting on its own background work</summary>\n</task-notification>',
  })

  expect(await openLaunches(await transcriptOf([agentLaunch('a1'), waiting]))).toEqual([
    LAUNCHED_AT_SECONDS,
  ])
})

it('ignores a notification quoted inside other text', async () => {
  const quoted = JSON.stringify({
    type: 'user',
    message: { role: 'user', content: `look at this: ${notification('bni2x6sre')}` },
  })

  expect(await openLaunches(await transcriptOf([shellLaunch('bni2x6sre'), quoted]))).toEqual([
    LAUNCHED_AT_SECONDS,
  ])
})

it("ignores a subagent's own launches", async () => {
  const nested = toolResult({ result: { backgroundTaskId: 'bnested' }, isSidechain: true })

  expect(await openLaunches(await transcriptOf([nested]))).toBeUndefined()
})

it('picks up a launch and its end written after the first read', async () => {
  const transcript = await transcriptOf([JSON.stringify({ type: 'user', message: {} })])
  const reader = createBackgroundTaskReader()
  const read = async (): Promise<number[] | undefined> =>
    (await reader.read({ transcripts: new Map([['abc', await describe(transcript.path)]]) }))
      .get('abc')
      ?.map(launch => launch.at)

  expect(await read()).toBeUndefined()

  await appendFile(transcript.path, `${agentLaunch('a1')}\n`)
  expect(await read()).toEqual([LAUNCHED_AT_SECONDS])

  // Half a line, as a transcript being written can end in.
  const end = JSON.stringify({ type: 'queue-operation', content: notification('a1') })
  await appendFile(transcript.path, end.slice(0, 20))
  expect(await read()).toEqual([LAUNCHED_AT_SECONDS])

  await appendFile(transcript.path, `${end.slice(20)}\n`)
  expect(await read()).toBeUndefined()
})

it('reads a transcript again from the start once it shrinks', async () => {
  const transcript = await transcriptOf([shellLaunch('b1'), shellLaunch('b2')])
  const reader = createBackgroundTaskReader()
  await reader.read({ transcripts: new Map([['abc', transcript]]) })

  await writeFile(transcript.path, `${shellLaunch('b3')}\n`)
  const answers = await reader.read({
    transcripts: new Map([['abc', await describe(transcript.path)]]),
  })

  expect(answers.get('abc')?.map(launch => launch.at)).toEqual([LAUNCHED_AT_SECONDS])
})

it('leaves out a transcript deleted before it is read', async () => {
  const transcript = await transcriptOf([shellLaunch('b1')])

  expect(
    await openLaunches({ ...transcript, path: join(transcript.path, '..', 'gone.jsonl') }),
  ).toBeUndefined()
})
