import { open } from 'node:fs/promises'
import { isFileNotFound } from '@personal-automation/common/errors'
import { z } from 'zod'
import type { Transcript } from './transcripts.js'

const CHUNK_BYTES = 128 * 1024

// Claude Code writes the title again after each turn, and the longest turn in
// 129 transcripts put 1.9MB between 2 copies.
const FIRST_LOOK_BYTES = 2 * 1024 * 1024

/** Longer than any title's line, so one split between 2 chunks is whole in the earlier. */
const OVERLAP_BYTES = 4 * 1024

const titleRecordSchema = z.object({ type: z.literal('ai-title'), aiTitle: z.string().min(1) })

function titleIn(line: string): string | undefined {
  if (!line.includes('"ai-title"')) return undefined

  try {
    return titleRecordSchema.safeParse(JSON.parse(line)).data?.aiTitle
  } catch (error) {
    // A chunk usually starts and ends partway through a line.
    if (error instanceof SyntaxError) return undefined

    throw error
  }
}

/** The last title in the final `lookBack` bytes, read from the end one chunk at a time. */
async function findLastTitle({
  path,
  size,
  lookBack,
}: {
  path: string
  size: number
  lookBack: number
}): Promise<string | undefined> {
  try {
    const handle = await open(path, 'r')
    try {
      const buffer = Buffer.alloc(CHUNK_BYTES + OVERLAP_BYTES)
      for (let end = size; end > Math.max(0, size - lookBack); end -= CHUNK_BYTES) {
        const start = Math.max(0, end - CHUNK_BYTES)
        const length = Math.min(size, end + OVERLAP_BYTES) - start
        const { bytesRead } = await handle.read(buffer, 0, length, start)
        const lines = buffer.toString('utf8', 0, bytesRead).split('\n').reverse()
        const title = lines.map(titleIn).find(Boolean)
        if (title) return title
      }

      return undefined
    } finally {
      await handle.close()
    }
  } catch (error) {
    // Deleted between the listing and the read.
    if (isFileNotFound(error)) return undefined

    throw error
  }
}

export interface TabTitleReader {
  /** The title each session shows on its terminal tab. One with none yet is left out. */
  read(input: { transcripts: Map<string, Transcript> }): Promise<Map<string, string>>
}

/** A factory for the cache: a transcript is read again only once it has grown. */
export function createTabTitleReader(): TabTitleReader {
  let cache = new Map<string, { size: number; title: string | undefined }>()

  async function read({
    transcripts,
  }: {
    transcripts: Map<string, Transcript>
  }): Promise<Map<string, string>> {
    const next: typeof cache = new Map()
    const answers = new Map<string, string>()

    await Promise.all(
      [...transcripts].map(async ([sessionId, { path, size }]) => {
        const cached = cache.get(path)
        let title = cached?.title
        if (cached?.size !== size) {
          // A title already known stands until a newer one is read, so only a
          // transcript without one is worth the longer look back.
          const lookBack = title ? CHUNK_BYTES : FIRST_LOOK_BYTES
          title = (await findLastTitle({ path, size, lookBack })) || title
        }

        next.set(path, { size, title })
        if (title) answers.set(sessionId, title)
      }),
    )

    cache = next

    return answers
  }

  return { read }
}
