import { execFile, type PromiseWithChild } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, type RequestListener } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, expect, test } from 'vitest'

const run = promisify(execFile)
const UNRESOLVABLE_REMOTE = 'https://github.invalid/vault.git'

let root: string
let vault: string
let remote: string
let script: string
let notifications: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'vault-backup-'))
  vault = join(root, 'vault')
  remote = join(root, 'remote.git')
  script = join(root, 'launchd', 'run-vault-backup.sh')
  notifications = join(root, 'notifications')

  await mkdir(join(root, 'launchd'))
  await mkdir(join(root, 'apps', 'tasks'), { recursive: true })
  await writeFile(join(root, 'apps', 'tasks', '.env'), `OBSIDIAN_VAULT_PATH=${vault}\n`)

  // The script calls osascript by absolute path, so PATH can't swap in a fake one.
  const notifier = join(root, 'notifier')
  await writeFile(notifier, `#!/bin/bash\necho "$*" >> "${notifications}"\n`)
  await chmod(notifier, 0o755)
  const source = await readFile(new URL('./run-vault-backup.sh', import.meta.url), 'utf8')
  await writeFile(script, source.replaceAll('/usr/bin/osascript', notifier))

  await run('git', ['init', '-q', '--bare', remote])
  await run('git', ['init', '-q', '-b', 'main', vault])
  await run('git', ['config', 'user.email', 'test@example.com'], { cwd: vault })
  await run('git', ['config', 'user.name', 'Test'], { cwd: vault })
  await writeFile(join(vault, 'note.md'), 'hello')
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

async function setRemote(url: string): Promise<void> {
  await run('git', ['config', 'remote.origin.url', url], { cwd: vault })
}

function backUp({
  attempts,
  waitSeconds,
}: {
  attempts: number
  waitSeconds: number
}): PromiseWithChild<{ stdout: string; stderr: string }> {
  return run('/bin/bash', [script], {
    env: {
      ...process.env,
      VAULT_BACKUP_PUSH_ATTEMPTS: String(attempts),
      VAULT_BACKUP_RETRY_SECONDS: String(waitSeconds),
    },
  })
}

test('pushes without a notification once the network comes back', async () => {
  await setRemote(UNRESOLVABLE_REMOTE)
  const backup = backUp({ attempts: 15, waitSeconds: 1 })
  const { stdout: progress } = backup.child
  if (!progress) throw new Error('the backup has no stdout to read')

  await Promise.race([once(progress, 'data'), backup])
  await setRemote(remote)
  const { stderr } = await backup

  expect(stderr).toContain('Could not resolve host')
  const { stdout } = await run('git', ['ls-tree', '--name-only', 'main'], { cwd: remote })
  expect(stdout.trim()).toBe('note.md')
  expect(existsSync(notifications)).toBe(false)
})

test('notifies once when the network never comes back', async () => {
  await setRemote(UNRESOLVABLE_REMOTE)

  await expect(backUp({ attempts: 3, waitSeconds: 0 })).rejects.toMatchObject({ code: 1 })

  const sent = await readFile(notifications, 'utf8')
  expect(sent.match(/Could not resolve host/g)).toHaveLength(1)
})

const respondWith =
  (status: number): RequestListener =>
  (_request, response) => {
    response.writeHead(status).end()
  }

test.each<{ name: string; respond: RequestListener; retries: number }>([
  { name: 'a dropped connection', respond: request => request.socket.destroy(), retries: 1 },
  { name: 'a GitHub outage', respond: respondWith(503), retries: 1 },
  { name: 'a refused login', respond: respondWith(403), retries: 0 },
])('retries $name $retries time(s), then notifies', async ({ respond, retries }) => {
  const server = createServer(respond).listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('the server has no port')
  await setRemote(`http://127.0.0.1:${address.port}/vault.git`)

  const failure = await backUp({ attempts: 2, waitSeconds: 0 }).catch((error: unknown) => error)
  server.close()

  expect(failure).toMatchObject({ code: 1, stdout: expect.any(String) })
  expect(String(Object(failure).stdout).match(/trying again/g) || []).toHaveLength(retries)
  expect(await readFile(notifications, 'utf8')).toContain('git push failed')
})
