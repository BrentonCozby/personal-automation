import { appendFile, mkdtemp, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { createTabTitleReader, type TabTitleReader } from './tab-titles.js'

const FILLER = `${JSON.stringify({ type: 'user', message: { content: 'x'.repeat(200_000) } })}\n`

function titleLine(aiTitle: string): string {
  return `${JSON.stringify({ type: 'ai-title', aiTitle })}\n`
}

async function transcript(text: string): Promise<string> {
  const path = join(await mkdtemp(join(tmpdir(), 'session-board-titles-')), 'aaa.jsonl')
  await writeFile(path, text)

  return path
}

async function readTitle({
  reader,
  path,
}: {
  reader: TabTitleReader
  path: string
}): Promise<string | undefined> {
  const { size, mtimeMs } = await stat(path)
  const transcripts = new Map([
    ['aaa', { path, size, modifiedMs: mtimeMs, writtenAt: Math.floor(mtimeMs / 1000) }],
  ])

  return (await reader.read({ transcripts })).get('aaa')
}

it('reads the last title from the end of a long transcript, as the tab words it', async () => {
  const path = await transcript(
    `${titleLine('Old title')}${FILLER}${titleLine('Acme storefront PR 1234')}{"type":"mode"}\n`,
  )

  expect(await readTitle({ reader: createTabTitleReader(), path })).toBe('Acme storefront PR 1234')
})

it('finds the title behind a long turn when the board starts in the middle of one', async () => {
  const path = await transcript(`${titleLine('Fix the cart')}${FILLER.repeat(5)}`)

  expect(await readTitle({ reader: createTabTitleReader(), path })).toBe('Fix the cart')
})

it('finds a title that starts in one chunk of the file and ends in the next', async () => {
  const line = titleLine('Fix the cart')
  // Puts the middle of the title line exactly one chunk from the end.
  const after = `${'x'.repeat(128 * 1024 - Math.floor(line.length / 2) - 1)}\n`
  const path = await transcript(`${line}${after}`)

  expect(await readTitle({ reader: createTabTitleReader(), path })).toBe('Fix the cart')
})

it('has no title for a session Claude Code has not titled yet', async () => {
  const path = await transcript(FILLER)

  expect(await readTitle({ reader: createTabTitleReader(), path })).toBeUndefined()
})

it('picks up a title written later, and keeps it through a long turn', async () => {
  const reader = createTabTitleReader()
  const path = await transcript('{"type":"mode"}\n')
  expect(await readTitle({ reader, path })).toBeUndefined()

  await appendFile(path, titleLine('Fix the cart'))
  expect(await readTitle({ reader, path })).toBe('Fix the cart')

  await appendFile(path, FILLER)
  expect(await readTitle({ reader, path })).toBe('Fix the cart')
})
