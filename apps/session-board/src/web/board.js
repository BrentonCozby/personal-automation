const collapsed = new Set(readCollapsed())
/** New group names whose rename is still in flight, so no frame has them yet. */
const renamesInFlight = new Set()
/** Old group name to new, so a repaint can find a renamed group's header. */
const renamedGroups = new Map()
let latest = null

// Whether `latest` arrived while a repaint was held off and so has never been
// drawn. Without it every release repaints, which wipes the feedback a button
// just wrote on its own row.
let hasUndrawnSnapshot = false

// What is being dragged: `{ kind: 'row', sessionId, fromGroup }` or
// `{ kind: 'group', name }`. Held at module level because the drop lands on a
// different element than the drag started on, and because a repaint has to be
// held off for as long as a drag is in flight: rebuilding the board mid-drag
// destroys the element under the pointer and the drag dies with it.
let dragged

/** Whether the drop that just ended a drag sent a move to the server. */
let isMoveSent = false

/** Every class that marks where a drop would land. */
const DROP_MARKS = ['drop-target', 'drop-above', 'drop-below']

function clearDropMarks() {
  for (const node of document.querySelectorAll(DROP_MARKS.map(mark => `.${mark}`).join(','))) {
    node.classList.remove(...DROP_MARKS)
  }
}

/** Whether the pointer is over the top half of `node`. */
function isAboveMiddle(node, event) {
  const rect = node.getBoundingClientRect()

  return event.clientY < rect.top + rect.height / 2
}

/** The group that means "no group", which clears the field rather than setting it. */
export const UNGROUPED_LABEL = 'Ungrouped'

/** Not a group name: the drawer is drawn from `unclaimed`, not from a group. */
const DRAWER_KEY = '__drawer__'

/** Not a group name either: the board fills this group from the open tabs nobody named. */
const UNNAMED_KEY = '__unnamed__'

/**
 * The nearest kebab-case name to what was typed.
 *
 * The matcher links a session to a progress file by an exact match against the
 * file's slug, and slugs are kebab-case because filenames are, so a name in any
 * other shape can never match one. Corrected here as you type rather than
 * refused afterwards; `src/session-name.ts` enforces the same rule server-side
 * and the two have to stay in step.
 */
export function toKebabCase(value) {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
}

function readCollapsed() {
  try {
    const stored = JSON.parse(localStorage.getItem('collapsed') || '[]')

    // Anything but an array would throw inside `new Set` and take the
    // whole board down with it, leaving a blank page and no way back.
    return Array.isArray(stored) ? stored : []
  } catch {
    return []
  }
}

function saveCollapsed() {
  try {
    localStorage.setItem('collapsed', JSON.stringify([...collapsed]))
  } catch {
    // A private window refuses to store. Collapsing still works for this visit.
  }
}

// Past the first a session should clear at its next milestone; past the second
// it is closing on auto-compact at about 967k.
const GROWING_CONTEXT_TOKENS = 450_000
const LARGE_CONTEXT_TOKENS = 600_000

// `promptCacheTtl` in ~/.claude/settings.json pins the main conversation to an
// hour; without it, usage credits drop it to five minutes.
const CACHE_TTL_SECONDS = 60 * 60

/** Fills a row's cache countdown in place, so the clock can tick between frames. */
function paintCache(node) {
  const at = Number(node.dataset.at)
  const remaining = Math.floor(at + CACHE_TTL_SECONDS - Date.now() / 1000)
  // Gone cold: nothing left to save, and most rows on the board are.
  if (!at || remaining <= 0) {
    node.textContent = ''
    node.className = 'cache'

    return
  }

  const minutes = Math.floor(remaining / 60)
  node.textContent =
    minutes >= 10 ? `${minutes}m` : `${minutes}:${String(remaining % 60).padStart(2, '0')}`
  node.className = 'cache'
  if (remaining <= 5 * 60) node.classList.add('cold-soon')
  else if (remaining <= 15 * 60) node.classList.add('cooling')
}

function formatTokens(tokens) {
  if (tokens < 1000) return String(tokens)
  // 999,600 rounds to 1000k, which is a megatoken.
  if (tokens < 999_500) return `${Math.round(tokens / 1000)}k`

  return `${(tokens / 1_000_000).toFixed(1)}M`
}

// Two segments, because one is ambiguous across worktrees that share a
// repository name and a whole path does not fit 520px.
function formatCwd(cwd) {
  return cwd.split('/').filter(Boolean).slice(-2).join('/')
}

function el(tag, className, text) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text

  return node
}

function isEditing() {
  return document.activeElement?.classList.contains('edit')
}

/**
 * When the mouse button went down, or undefined while it is up.
 *
 * A browser sends `click` to the nearest ancestor the press and the release
 * still share. A repaint between the two throws away the element that was
 * pressed, leaving no shared ancestor in the document, and then no click is
 * sent at all: measured in Chrome, one press on a group chevron gave one
 * mousedown, one mouseup and zero clicks, and the group did not collapse.
 */
let pointerDownAt

/**
 * How long a press may hold a repaint off.
 *
 * A press that never reports its release (the button let go outside the window,
 * a pointer the browser forgets) would otherwise freeze the board for good.
 * Longer than any click, and far shorter than the gap between snapshots.
 */
const POINTER_HOLD_MS = 2000

function isPointerDown() {
  return pointerDownAt !== undefined && Date.now() - pointerDownAt < POINTER_HOLD_MS
}

/**
 * The group whose "start a session" panel is open, or undefined.
 *
 * The fifth thing a repaint has to wait for, and it gets a flag of its own
 * rather than leaning on `edit` having focus the way a single field does: the
 * panel holds two text fields, a checkbox and two buttons, and focus sits on
 * none of them while you read it. The board is frozen for as long as the panel
 * is open, which is what a dialog does, and unlike a release the browser never
 * reported there is always a visible way out of it.
 */
let startingIn

/** Takes the open start panel and its document listener down, without a repaint. */
let dropStartPanel

/** Whether a repaint has to wait: it would destroy what the pointer is holding. */
function isBusy() {
  return isEditing() || dragged !== undefined || isPointerDown() || startingIn !== undefined
}

/** Draw the snapshot a busy board set aside, once the board is no longer busy. */
function catchUp() {
  // A tick later, so a click in progress reaches its target before the
  // repaint replaces it.
  setTimeout(() => {
    if (hasUndrawnSnapshot && !isBusy()) render(latest)
  })
}

// What each dot means, so the status is not carried by hue alone. Five states
// across a 6px circle leaves no room to tell them apart by shape.
const STATUS_LABELS = {
  running: 'running',
  waiting: 'waiting for you',
  ready: 'just went idle',
  idle: 'idle',
  gone: 'not running',
}

/**
 * Make a span behave like the button it already acts as.
 *
 * A row is a div, so nothing inside it is reachable by keyboard unless it says
 * so. Naming a session, renaming a group, opening a progress file and
 * collapsing were all clicks on plain spans, which put every one of them out of
 * reach without a mouse.
 */
function makeActivatable(node, onActivate) {
  node.tabIndex = 0
  node.setAttribute('role', 'button')
  node.addEventListener('click', event => {
    event.stopPropagation()
    onActivate()
  })
  node.addEventListener('keydown', event => {
    if (event.key !== 'Enter' && event.key !== ' ') return

    // Space scrolls the page and Enter would reach a form. Neither is what a
    // button press means.
    event.preventDefault()
    event.stopPropagation()
    onActivate()
  })
}

// Never rejects: a failure comes back as `{ ok: false }` with the server's
// sentence when it sent one, for the caller to show on the row.
async function api(path, options) {
  try {
    const res = await fetch(path, { headers: { 'content-type': 'application/json' }, ...options })
    if (res.ok) return { ok: true }

    const text = await res.text()
    console.error('request failed', path, res.status, text)

    let error
    try {
      error = JSON.parse(text).error
    } catch {
      // A body that is not the server's own JSON, so there is no sentence to
      // show. The console line above still carries it.
    }

    return { ok: false, error }
  } catch (error) {
    console.error('request never reached the server', path, error)

    return { ok: false }
  }
}

function editLine(text) {
  const line = el('div', 'edit-line')
  line.append(el('span', 'pending', text))

  return line
}

/** The node a repaint drew in place of `node`, a `.row` or `.group` it threw away. */
function findRedrawn(node) {
  const { sessionId, group, key } = node.dataset
  if (sessionId) return document.querySelector(`.row[data-session-id="${CSS.escape(sessionId)}"]`)
  if (group) {
    const byName = name => document.querySelector(`.group[data-group="${CSS.escape(name)}"]`)
    const renamed = renamedGroups.get(group)

    return byName(group) || (renamed && byName(renamed))
  }
  if (key) return document.querySelector(`.group[data-key="${CSS.escape(key)}"]`)

  return undefined
}

/** A short-lived line under a row, for something the row itself cannot show. */
function showMessage(node, text) {
  const line = editLine(text)
  // A repaint between the request and its answer replaces the row, and a line
  // under the old one is never seen.
  const redrawn = node.isConnected ? undefined : findRedrawn(node)
  const host = redrawn || node
  host.append(line)
  messageHosts.set(line, host)
  setTimeout(() => {
    line.remove()
    messageHosts.delete(line)
  }, MESSAGE_MS)
}

/** Each line `showMessage` is still showing, and the row or group it sits under. */
const messageHosts = new Map()

/** Move each line still showing onto the row or group a repaint drew in place of its own. */
function carryMessages() {
  for (const [line, host] of messageHosts) {
    if (host.isConnected) continue

    const redrawn = findRedrawn(host)
    if (!redrawn) continue

    redrawn.append(line)
    messageHosts.set(line, redrawn)
  }
}

/**
 * Draw the snapshots a drag or a question held back, then say why a request
 * was refused. No frame follows a refusal to do either.
 */
function sayRefused({ host, error }) {
  if (!isBusy()) render(latest)
  showMessage(host, error)
}

/** For a request whose success the next frame shows on its own. */
function sayIfRefused({ host, result, fallback }) {
  if (!result.ok) sayRefused({ host, error: result.error || fallback })
}

// Answers with the parsed body whatever the status, because the server says
// what went wrong in the body and the picker shows that sentence. Undefined
// means the request never got an answer at all.
async function apiJson(path) {
  try {
    const res = await fetch(path)
    const data = await res.json()
    if (!res.ok) console.error('request failed', path, res.status, data)

    return data
  } catch (error) {
    console.error('request never reached the server', path, error)

    return undefined
  }
}

function patchSession(id, changes) {
  return api(`/api/sessions/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify(changes),
  })
}

function editIn({ host, current, placeholder, onCommit, commitUnchanged = false }) {
  const opener = document.activeElement
  const previous = [...host.childNodes]
  // A span that says it is a button must not say so while it holds a text
  // field. It goes back to being a button when the edit ends.
  const role = host.getAttribute('role')
  host.removeAttribute('role')

  // Text inside a draggable element cannot be selected with the mouse: the
  // drag wins the gesture. The row or group header gives dragging up for as
  // long as one of its fields is open, or you could not click into the middle
  // of a name to fix it.
  const closest = host.closest('.row, .group-header')
  const draggableHost = closest?.draggable ? closest : undefined
  if (draggableHost) draggableHost.draggable = false

  const input = el('input', 'edit')
  input.value = current || ''
  input.placeholder = placeholder
  host.replaceChildren(input)
  input.focus()
  input.select()

  let settled = false
  // Only Enter and Escape hand focus back. A field closed by a press elsewhere
  // leaves focus where that press put it.
  let isKeyboardExit = false
  const finish = commit => {
    if (settled) return
    settled = true
    if (role) host.setAttribute('role', role)
    if (draggableHost) draggableHost.draggable = true

    const value = input.value.trim()
    // `commitUnchanged` is for a field that opened on a suggestion rather than
    // on what the row already holds, where Enter takes it as it stands. A press
    // elsewhere does not, or a stray click on a name would claim its session.
    const isAccepted = commitUnchanged && isKeyboardExit && value
    const isSaving = commit && (value !== (current || '') || isAccepted)

    // The field closes whether or not anything is saved, rather than leaving
    // the repaint to clear it: an edit the server writes as the same value
    // (`SOC2` over `soc2`) sends no frame, and the field sat there looking
    // unsaved until the 30 second tick. A refusal sends none either.
    host.replaceChildren(...previous)
    // A host that held nothing was made to carry this input and nothing
    // else, so leaving it behind stacks an empty line on the row for
    // every edit that gets cancelled.
    if (previous.length === 0) host.remove()

    if (isKeyboardExit && opener !== document.body && opener?.isConnected) {
      // Row actions stay `display: none` until focus is inside the row, and a
      // hidden button ignores `focus()`.
      closest?.querySelector(FOCUSABLE_SELECTOR)?.focus()
      opener.focus()
    }

    if (isSaving) onCommit(value)
    catchUp()
  }

  input.addEventListener('keydown', event => {
    event.stopPropagation()
    // Blur rather than commit straight from here. Blur commits too, and
    // dropping focus is what lets the next snapshot repaint the row:
    // repainting is held off while a field has focus, so committing
    // without blurring leaves the field sitting there looking unsaved.
    if (event.key === 'Enter' || event.key === 'Escape') isKeyboardExit = true
    if (event.key === 'Enter') {
      // Focus moves to the opener before this key's keypress, which would
      // otherwise press the opener and open the field again.
      event.preventDefault()
      input.blur()
    }
    if (event.key === 'Escape') finish(false)
  })
  input.addEventListener('blur', () => {
    // Switching windows blurs the field too. Saving then would act on a half
    // edit (a cleared group name deletes the group); the field stays open and
    // takes focus back when the window does.
    if (!document.hasFocus()) return

    finish(true)
  })
  input.addEventListener('click', event => event.stopPropagation())
}

// Long enough to read a short sentence. The toast this replaced gave 1600ms,
// which is about how long it takes to notice something has appeared.
const MESSAGE_MS = 4000

// How long resume stays locked after a tab opened, covering the gap until the
// new session's first hook marks the row running and locks it for that reason.
const OPEN_LOCK_MS = 15_000

/**
 * Each resume pressed: `{ at, isPending }`, `isPending` until the server
 * answers. Kept off the row so a repaint cannot unlock it.
 */
const opens = new Map()

function isOpening(sessionId) {
  return Date.now() - (opens.get(sessionId)?.at || 0) < OPEN_LOCK_MS
}

/** Redraw with the lock gone, since no frame follows an expired open. */
function releaseOpen(sessionId) {
  opens.delete(sessionId)
  hasUndrawnSnapshot = true
  catchUp()
}

/**
 * The mark in a row's gutter saying what the row points at.
 *
 * `≡` for a linked progress file, which a click opens; `⌂` for a row that only
 * knows its directory. Both carry the detail in a popover the CSS opens on
 * hover and on focus, so the row itself stays one line.
 *
 * It sits at the right end, after the context size. The action bar is parked to
 * the left of both, since it is drawn on the same hover that has to reach the
 * pin and would otherwise cover it exactly when it is wanted.
 *
 * `undefined` when there is nothing to point at, so a row can carry no pin
 * rather than an empty one.
 */
function buildPin(row) {
  const isProgress = Boolean(row.progressLabel)
  if (!isProgress && !row.cwd) return undefined

  const pin = el('span', row.isProgressFileMissing ? 'pin missing' : 'pin')
  pin.dataset.control = 'pin'
  // `≡` rather than a document character: U+2398 and the ones like it are
  // missing from most fonts and come out as an empty box.
  pin.append(el('span', 'icon', isProgress ? '≡' : '⌂'))

  // The project the session is working in, which the row no longer says
  // anywhere. The slug is not repeated here: it is the name on the row for most
  // sessions, and the full path below spells it out for the rest.
  const popover = el('div', 'popover')
  if (row.cwd) popover.append(el('div', 'popover-title', formatCwd(row.cwd)))

  const detail = isProgress ? row.progressPath : row.cwd
  popover.append(
    el('div', 'popover-path', row.isProgressFileMissing ? `${detail} (no longer on disk)` : detail),
  )
  pin.append(popover)

  if (!isProgress) {
    // Nothing to activate, so it takes no tab stop: 16 drawer rows of a focus
    // ring that opens a directory nobody can open is worse than the tooltip.
    pin.title = row.cwd

    return pin
  }

  pin.title = row.isProgressFileMissing
    ? `${row.progressPath} (no longer on disk)`
    : row.progressPath
  makeActivatable(pin, () => {
    void api(`/api/sessions/${encodeURIComponent(row.sessionId)}/open-progress`, {
      method: 'POST',
    }).then(result =>
      sayIfRefused({
        host: pin.closest('.row') || pin,
        result,
        fallback: 'could not open the progress file',
      }),
    )
  })

  return pin
}

function makeDraggable({ node, item }) {
  node.draggable = true
  node.addEventListener('dragstart', event => {
    dragged = item
    node.classList.add('dragging')
    event.dataTransfer.effectAllowed = 'move'
    // Firefox will not start a drag whose transfer carries nothing.
    event.dataTransfer.setData('text/plain', item.sessionId || item.name)
  })
  node.addEventListener('dragend', () => {
    dragged = undefined
    node.classList.remove('dragging')
    clearDropMarks()
    // A sent move leaves the board as it is until the frame it causes arrives:
    // repainting now would draw the row back in its old spot for a moment.
    if (isMoveSent) {
      isMoveSent = false

      return
    }

    // Snapshots that arrived during the drag were set aside rather than drawn.
    render(latest)
  })
}

function buildRow(row) {
  const node = el('div', `row status-${row.status}`)
  node.dataset.sessionId = row.sessionId
  const isAlive = row.status !== 'gone'

  makeDraggable({
    node,
    item: { kind: 'row', sessionId: row.sessionId, fromGroup: row.groupName },
  })

  const top = el('div', 'row-top')

  const statusLabel =
    row.status === 'running' && row.backgroundTasks
      ? `running ${row.backgroundTasks} background ${row.backgroundTasks === 1 ? 'task' : 'tasks'}`
      : (STATUS_LABELS[row.status] ?? row.status)
  const dot = el('span', 'dot')
  dot.setAttribute('role', 'img')
  dot.setAttribute('aria-label', statusLabel)
  dot.title = statusLabel
  top.append(dot)

  // A name read out of the session stands in for one you never typed, so a row
  // off the board says what it was for instead of "unnamed" beside a path.
  const isNameDerived = !row.name && Boolean(row.derivedName)
  const label = row.name || row.derivedName || 'unnamed'
  // Struck through for the same reason a progress file that has gone missing
  // is: what the row points at is no longer there. The row itself stays, since
  // what you wrote about the work still reads.
  const nameClasses = ['name']
  if (!row.name && !isNameDerived) nameClasses.push('unnamed')
  if (isNameDerived) nameClasses.push('derived')
  if (row.isTranscriptMissing) nameClasses.push('missing')
  const name = el('span', nameClasses.join(' '), label)
  name.dataset.control = 'name'
  name.title = nameTitle(row, label)
  top.append(name)

  // A named row says what it points at with a pin rather than a line of its
  // own: 8 of 15 second lines repeated the name directly above them, and the
  // slug is worth a hover rather than a line each. The pin keeps both jobs that
  // line was doing, since it says a file is linked and opening one is still a
  // click.
  //
  // An unnamed row keeps the directory as text. It is the only thing telling
  // one from another there: the drawer is 16 rows all called "unnamed".
  const pin = row.name ? buildPin(row) : undefined

  const cache = el('span', 'cache')
  cache.dataset.at = String(row.lastTurnAt || '')
  if (row.lastTurnAt) {
    cache.title = `Prompt cache warm until ${new Date((row.lastTurnAt + CACHE_TTL_SECONDS) * 1000).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`
  }
  paintCache(cache)
  top.append(cache)

  // A session with no assistant turn yet has sent the model nothing.
  if (row.contextTokens === undefined) {
    top.append(el('span', 'context', '–'))
  } else {
    const tokens = formatTokens(row.contextTokens)
    const size = el('span', 'context', row.isCompacted ? `${tokens}+` : tokens)
    if (row.contextTokens > LARGE_CONTEXT_TOKENS) size.classList.add('large')
    else if (row.contextTokens > GROWING_CONTEXT_TOKENS) size.classList.add('growing')
    const exact = row.contextTokens.toLocaleString()
    size.title = row.isCompacted
      ? `${exact} tokens left by the compaction. The next turn adds the system prompt and tools.`
      : `${exact} tokens of context`
    top.append(size)
  }
  // An empty slot where a row has no pin keeps every size in one column.
  top.append(pin || el('span', 'pin-slot'))
  node.append(top)

  const cwdLabel = row.cwd ? formatCwd(row.cwd) : ''
  if (cwdLabel && !row.name) {
    const cwd = el('div', 'sub cwd')
    cwd.append(el('span', 'icon', '⌂'), el('span', 'label', cwdLabel))
    cwd.title = row.cwd
    node.append(cwd)
  }

  if (row.parkedReason) {
    const parked = el('div', 'sub parked')
    parked.append(el('span', 'icon', '◷'), el('span', 'label', row.parkedReason))
    makeActivatable(parked, () =>
      editIn({
        host: parked,
        current: row.parkedReason,
        placeholder: 'waiting on what?',
        onCommit: value =>
          void patchSession(row.sessionId, { parkedReason: value || null }).then(result =>
            sayIfRefused({ host: node, result, fallback: 'could not save that reason' }),
          ),
      }),
    )
    node.append(parked)
  }

  // Naming an unclaimed session is what claims it, so this is the whole
  // claim action too.
  makeActivatable(name, () =>
    editIn({
      host: name,
      current: row.name ?? row.derivedName,
      placeholder: row.isClaimed ? 'session name' : 'name it to claim it',
      // The field opens on the derived name with the text selected, so Enter
      // takes the suggestion and typing replaces it. Without this, taking the
      // suggestion unchanged would look like a field that ignores you.
      commitUnchanged: isNameDerived,
      onCommit: value => {
        // Corrected rather than refused: `Review Perf` becomes `review-perf`,
        // and the repainted row is the confirmation. The server enforces the
        // same rule, so this only ever reports a rule the two disagree on.
        const kebab = toKebabCase(value)
        void patchSession(row.sessionId, { name: kebab || null }).then(result => {
          if (!result.ok) showMessage(node, result.error || 'could not save that name')
        })
      },
    }),
  )

  const actions = el('div', 'actions')

  if (row.groupName === UNNAMED_KEY) {
    actions.append(buildViewButton({ row, host: node }))
    node.append(actions)

    return node
  }

  const openButton = el('button', null, 'resume ↗')
  openButton.dataset.control = 'resume'
  const blocked = whyResumeIsBlocked(row, isAlive)
  // A second press while the tab opens starts a second session on the same
  // work, in its own tab.
  const isOpeningNow = isOpening(row.sessionId)
  openButton.disabled = Boolean(blocked) || isOpeningNow
  openButton.title = blocked || resumeTitle(row)
  if (opens.get(row.sessionId)?.isPending) node.append(editLine('opening a tab…'))
  openButton.addEventListener('click', event => {
    event.stopPropagation()
    if (isOpening(row.sessionId)) return

    if (!startsFromProgress(row) && row.contextTokens > GROWING_CONTEXT_TOKENS) {
      askBeforeReopening({ button: openButton, tokens: row.contextTokens, onYes: resume })

      return
    }
    resume()
  })
  actions.append(openButton)

  function resume() {
    const open = { at: Date.now(), isPending: true }
    opens.set(row.sessionId, open)
    openButton.disabled = true
    // Not `showMessage`: this line stays for as long as the request does, and
    // each repaint in the meantime draws it again on the new row.
    const message = editLine('opening a tab…')
    node.append(message)

    void api(`/api/sessions/${encodeURIComponent(row.sessionId)}/open`, {
      method: 'POST',
    }).then(result => {
      open.isPending = false
      if (result.ok) {
        setTimeout(() => releaseOpen(row.sessionId), OPEN_LOCK_MS)

        return
      }

      opens.delete(row.sessionId)
      message.remove()
      if (isBusy()) hasUndrawnSnapshot = true
      else render(latest)
      showMessage(node, result.error || 'could not open a tab')
    })
  }

  if (row.isClaimed) {
    const parkButton = el('button', null, row.parkedReason ? 'unpark' : 'park')
    parkButton.dataset.control = 'park'
    parkButton.addEventListener('click', event => {
      event.stopPropagation()
      if (row.parkedReason) {
        void patchSession(row.sessionId, { parkedReason: null }).then(result =>
          sayIfRefused({ host: node, result, fallback: 'could not unpark it' }),
        )

        return
      }
      const line = el('div', 'edit-line')
      node.append(line)
      editIn({
        host: line,
        current: '',
        placeholder: 'waiting on what?',
        onCommit: value => {
          if (!value) return

          void patchSession(row.sessionId, { parkedReason: value }).then(result =>
            sayIfRefused({ host: node, result, fallback: 'could not park it' }),
          )
        },
      })
    })

    // A row named after its progress file hides the progress line, since the
    // two would read the same. The label is then the only thing that says
    // whether a file is linked at all.
    const linkButton = el('button', null, row.progressPath ? 'relink' : 'link')
    linkButton.dataset.control = 'link'
    linkButton.title = row.progressPath
      ? 'Point this session at a different progress file'
      : 'Link a progress file to this session'
    linkButton.addEventListener('click', event => {
      event.stopPropagation()
      void openProgressPicker(node, row)
    })

    const deleteButton = el('button', 'remove', '×')
    deleteButton.title = 'Take off the board. History is kept; it reappears under Off the board.'
    deleteButton.addEventListener('click', event => {
      event.stopPropagation()
      void api(`/api/sessions/${encodeURIComponent(row.sessionId)}`, { method: 'DELETE' }).then(
        result => sayIfRefused({ host: node, result, fallback: 'could not take it off the board' }),
      )
    })

    actions.append(linkButton, parkButton, deleteButton)
  }

  node.append(actions)

  return node
}

function buildViewButton({ row, host }) {
  const button = el('button', null, 'view ↗')
  button.dataset.control = 'view'
  button.title = "Bring this session's Ghostty tab to the front"
  button.addEventListener('click', event => {
    event.stopPropagation()
    void api(`/api/sessions/${encodeURIComponent(row.sessionId)}/view`, { method: 'POST' }).then(
      result => sayIfRefused({ host, result, fallback: 'could not show its tab' }),
    )
  })

  return button
}

/**
 * Whether resuming starts a clean session on the progress file rather than
 * reopening the old conversation, which happens only once there is none to
 * reopen: no transcript, or one with no turn in it, as `/clear` then exit
 * leaves. The server makes the same choice; this says which on the button.
 */
function startsFromProgress(row) {
  return (
    (row.isTranscriptMissing || row.contextTokens === undefined) &&
    Boolean(row.progressPath) &&
    Boolean(row.name) &&
    !row.isProgressFileMissing
  )
}

/**
 * Swaps resume for a second button naming the context a reopen brings back,
 * since past an hour the first turn re-reads all of it uncached. Built like
 * the group delete's question: the `edit` class and focus hold a repaint off,
 * and leaving it unanswered puts resume back.
 */
function askBeforeReopening({ button, tokens, onYes }) {
  const confirm = el('button', 'edit', `reopen ${formatTokens(tokens)} of context?`)
  confirm.title = 'Reopens the whole conversation. /clear in it afterward to start lean.'
  const question = askInPlace({ button, confirm })

  confirm.addEventListener('click', event => {
    event.stopPropagation()
    question.markAnswered()
    const row = confirm.closest('.row')
    confirm.replaceWith(button)
    onYes()
    // `onYes` disables resume, and focus left on a removed button drops to the page.
    row?.querySelector(FOCUSABLE_SELECTOR)?.focus()
    if (!button.disabled) button.focus()
    catchUp()
  })
}

/**
 * Swaps `button` for the question `confirm` and takes focus. Escape or focus
 * moving elsewhere on the page puts `button` back; switching windows does not.
 * The caller marks the question answered before acting on a yes.
 */
function askInPlace({ button, confirm }) {
  let isAnswered = false
  const putBack = () => {
    isAnswered = true
    confirm.replaceWith(button)
    catchUp()
  }

  confirm.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || isAnswered) return
    event.stopPropagation()
    putBack()
    button.focus()
  })
  confirm.addEventListener('blur', () => {
    if (isAnswered || !document.hasFocus()) return
    putBack()
  })

  button.replaceWith(confirm)
  confirm.focus()

  return {
    markAnswered() {
      isAnswered = true
    },
  }
}

/**
 * Why this session cannot be resumed, or undefined when it can.
 *
 * The button carries the answer as its disabled state and its tooltip, rather
 * than looking the same either way and answering a click with a complaint.
 */
function whyResumeIsBlocked(row, isAlive) {
  // Two Claude Code processes on one session is the mess this avoids. The board
  // cannot focus the tab that already holds it, so it cannot offer to do that
  // instead.
  if (isAlive) return 'Still running in a terminal tab, so there is nothing to resume'
  if (!row.cwd) return 'No working directory was ever recorded, so there is nowhere to resume it'

  // A missing transcript only blocks the path that needs one. A row with a
  // progress file starts a new session, which never reads the old transcript.
  if (row.isTranscriptMissing && !startsFromProgress(row)) {
    return 'No progress file and no transcript on disk, so there is nothing to pick up'
  }

  return undefined
}

/** What the resume button promises, which is two different things. */
function resumeTitle(row) {
  return startsFromProgress(row)
    ? `Start a new session named ${row.name} and point it at ${row.progressLabel}`
    : 'Reopen this session in a new Ghostty tab'
}

/**
 * What the name's tooltip says, which depends on what the row is missing.
 *
 * `label` rather than `row.name`, since a session can be both unnamed and gone
 * from disk and the tooltip still has to call it something.
 */
function nameTitle(row, label) {
  if (row.isTranscriptMissing) {
    return `${label} · ${row.sessionId} · no transcript on disk, so this session cannot be resumed`
  }
  if (row.name) return `${label} · ${row.sessionId}`

  // Said outright, because this name was never typed by anyone and a row that
  // did not say so would read as claimed.
  if (row.derivedName) {
    return `${label} · ${row.sessionId} · read from the session itself. Click to name it and claim it.`
  }

  return 'Name this session'
}

/**
 * Choose the progress file for a session, for when automatic matching gave up.
 *
 * Matching is exact-name-only on purpose, so most rows never get a file without
 * this. It is a `select` rather than a list of divs so it carries the `edit`
 * class every other field uses: repainting is held off while an `edit` has
 * focus, which is what stops an unrelated session's event wiping the picker out
 * from under the pointer.
 */
async function openProgressPicker(node, row) {
  // The answer needs a `git` call to find the repository root, so say something
  // straight away rather than leaving the button looking dead.
  const line = editLine('looking for progress files…')
  node.append(line)

  const answer = await apiJson(
    `/api/sessions/${encodeURIComponent(row.sessionId)}/progress-candidates`,
  )

  // A snapshot can land while the answer is in flight and rebuild the board,
  // so the answer goes on the row as it is drawn now.
  const host = line.isConnected ? node : findRedrawn(node)
  if (!host) return
  host.append(line)

  // Answers land where the picker would have opened, which is where you are
  // already looking after pressing the button. The corner of the row was the
  // one place on it nobody was watching.
  const answerWith = message => {
    line.remove()
    showMessage(host, message)
  }

  if (!answer) {
    answerWith('could not reach the server')

    return
  }
  if (answer.error) {
    answerWith(answer.error)

    return
  }

  const files = answer.files ?? []
  if (files.length === 0) {
    answerWith('no progress files in this repo')

    return
  }

  const select = el('select', 'edit')
  const current = row.progressPath || ''

  if (!current) {
    const placeholder = el('option', null, 'link a progress file…')
    placeholder.value = ''
    select.append(placeholder)
  }

  // A file that has been renamed or deleted is still what the row points at.
  // Without an option of its own the select would open showing some other
  // file, which reads as though the row had already been changed.
  if (current && !files.some(file => file.path === current)) {
    const missing = el('option', null, `${row.progressLabel} (no longer on disk)`)
    missing.value = current
    select.append(missing)
  }

  for (const file of files) {
    const label = file.linkedTo ? `${file.slug} (used by ${file.linkedTo})` : file.slug
    const option = el('option', null, label)
    option.value = file.path
    option.title = file.path
    select.append(option)
  }

  select.value = current
  select.setAttribute('aria-label', 'Progress file for this session')
  line.replaceChildren(select)
  // A field opened while the files loaded would lose focus and save half-typed.
  if (!isEditing()) select.focus()

  let settled = false
  const finish = value => {
    if (settled) return
    settled = true
    const hadFocus = document.activeElement === select
    line.remove()
    if (hadFocus) {
      // Row actions stay `display: none` until focus is inside the row.
      host.querySelector(FOCUSABLE_SELECTOR)?.focus()
      host.querySelector('[data-control="link"]')?.focus()
    }

    if (value !== undefined && value !== current) {
      void patchSession(row.sessionId, { progressPath: value || null }).then(result =>
        sayIfRefused({ host, result, fallback: 'could not link that file' }),
      )

      return
    }

    // Snapshots that arrived while the select held focus were set aside rather
    // than drawn. Not straight away: focus may have moved to another field.
    catchUp()
  }

  select.addEventListener('change', () => finish(select.value))
  select.addEventListener('blur', () => finish(undefined))
  select.addEventListener('keydown', event => {
    event.stopPropagation()
    if (event.key === 'Escape') finish(undefined)
  })
  select.addEventListener('click', event => event.stopPropagation())
}

function createGroup(name) {
  return api('/api/groups', { method: 'POST', body: JSON.stringify({ name }) })
}

/**
 * Delete a group, which drops its sessions into Ungrouped.
 *
 * The collapsed mark is filed under the name, so it goes with the group rather
 * than following the rows to Ungrouped, which has a mark of its own.
 *
 * `host` is where a refusal is written.
 */
async function deleteGroup({ name, host }) {
  const wasCollapsed = collapsed.delete(name)
  if (wasCollapsed) saveCollapsed()

  const result = await api(`/api/groups/${encodeURIComponent(name)}`, { method: 'DELETE' })
  if (result.ok) return result

  // The group is still there, so it stays as folded as it was.
  if (wasCollapsed) {
    collapsed.add(name)
    saveCollapsed()
  }
  sayRefused({ host, error: result.error || 'could not delete that group' })

  return result
}

/**
 * Rename a group, or delete it when the name is cleared.
 *
 * The name is written on the group and on every row in it, and the server moves
 * both halves in one request. The collapsed mark has to be moved here, since it
 * is filed under the name and would otherwise be left on a name nothing has any
 * more, springing the group open.
 *
 * `host` is where a refusal is written, since nothing repaints on one and the
 * header goes back to the old name with no word of why.
 */
async function renameGroup({ from, to, host }) {
  if (!to) return deleteGroup({ name: from, host })

  // Moved before the request, so the frame the rename pushes finds the mark
  // already filed under the new name.
  const wasCollapsed = collapsed.delete(from)
  if (wasCollapsed) {
    collapsed.add(to)
    saveCollapsed()
  }

  renamesInFlight.add(to)
  renamedGroups.set(from, to)
  const result = await api(`/api/groups/${encodeURIComponent(from)}`, {
    method: 'PATCH',
    body: JSON.stringify({ name: to }),
  })
  renamesInFlight.delete(to)
  if (result.ok) return result

  renamedGroups.delete(from)
  // Put back, or the mark sits under a name no group has and the group springs
  // open. Worse for the refusal you can actually type: `Ungrouped` is a real
  // heading, so the mark would land on it and collapse that instead.
  if (wasCollapsed) {
    collapsed.delete(to)
    collapsed.add(from)
    saveCollapsed()
  }
  showMessage(host, result.error ?? 'could not rename that group')

  return result
}

/**
 * Forget the groups that are gone.
 *
 * The mark is filed under a name, so without this a new group that happens to
 * reuse an old name opens collapsed, hiding rows nobody hid. Skipped while the
 * board has no groups at all, so a frame that arrives empty cannot wipe the
 * lot. The drawer and the Unnamed group keep their marks either way: each is
 * drawn only when it has something in it, and emptying it is not a reason to
 * forget.
 */
function pruneCollapsed(board) {
  if (board.groups.length === 0) return

  const live = new Set([UNNAMED_KEY, DRAWER_KEY, ...board.groups.map(group => group.name)])
  let didDrop = false
  for (const key of collapsed) {
    if (live.has(key) || renamesInFlight.has(key)) continue
    collapsed.delete(key)
    didDrop = true
  }

  if (didDrop) saveCollapsed()
}

/**
 * The `×` that deletes a group.
 *
 * A group holding sessions asks twice, since one stray click would otherwise
 * scatter every row in it into Ungrouped and putting them back means dragging
 * each one. The second button carries the `edit` class and takes focus, which
 * is what already holds a repaint off: without it an unrelated session's event
 * would rebuild the header and take the question away mid-click.
 */
function buildGroupDelete({ label, count, host }) {
  const moved = count === 1 ? '1 session' : `${count} sessions`
  const button = el('button', 'group-delete', '×')
  button.title =
    count === 0
      ? `Delete ${label}`
      : `Delete ${label}. Its ${moved} ${count === 1 ? 'moves' : 'move'} to Ungrouped.`

  button.addEventListener('click', event => {
    event.stopPropagation()
    if (count === 0) {
      void deleteGroup({ name: label, host })

      return
    }

    const confirm = el('button', 'group-delete edit', `delete? ${moved} to Ungrouped`)
    const question = askInPlace({ button, confirm })

    confirm.addEventListener('click', () => {
      question.markAnswered()

      // The question held the repaint off, and the repaint is what takes the
      // group away, so a button that keeps hold of focus here leaves the board
      // sitting exactly as it was until you press something else: the press
      // reads as having done nothing. Say so on the button as well, since the
      // request takes a moment and the row moves rather than disappearing.
      confirm.classList.remove('edit')
      confirm.textContent = 'deleting…'
      confirm.disabled = true
      confirm.blur()
      void deleteGroup({ name: label, host }).then(result => {
        // A refusal sends no frame to take the question away.
        if (!result.ok) confirm.replaceWith(button)
      })
    })
  })

  return button
}

/** The shared `<datalist>` every "start a session" panel suggests from. */
const REPO_LIST_ID = 'board-repos'

/**
 * Fill the datalist with the repository roots, most likely first.
 *
 * Roots rather than worktrees: a progress file lives at the real root, so a
 * session tied to one worktree cannot keep its state where the rest of that
 * repository's sessions keep theirs. The server does the collapsing, and puts
 * the group's own repositories ahead of the rest.
 */
async function loadRepos(group) {
  const answer = await apiJson(`/api/repos?group=${encodeURIComponent(group)}`)
  const repos = answer?.repos ?? []
  const list = document.getElementById(REPO_LIST_ID)

  if (list) {
    list.replaceChildren(
      ...repos.map(path => {
        const option = el('option')
        option.value = path
        // The last two segments, which is how a row names its directory, shown
        // beside the full path the field submits.
        option.label = formatCwd(path)

        return option
      }),
    )
  }

  return repos
}

/**
 * Ask the server to start a session, reading the answer even on success.
 *
 * Unlike `api`, which only reports whether a request landed: which repository
 * root the server settled on and whether the progress file was already there
 * are both things the panel says back.
 */
async function createSession(body) {
  try {
    const res = await fetch('/api/sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    const data = await res.json()
    if (!res.ok) console.error('request failed', '/api/sessions', res.status, data)

    return { ok: res.ok, ...data }
  } catch (error) {
    console.error('request never reached the server', '/api/sessions', error)

    return { ok: false }
  }
}

/**
 * The panel the `+` on a group header opens.
 *
 * There is no session to create. A row is keyed by a Claude Code session id and
 * no id exists until a session starts and fires a hook, so this writes a row
 * under a placeholder, opens a tab, and the next snapshot pairs the two by the
 * name they share.
 */
function openStartPanel({ label, button }) {
  const header = button.closest('.group-header')
  if (!header) return

  startingIn = label

  const name = el('input', 'edit')
  name.placeholder = 'session name'
  name.setAttribute('aria-label', `Name for the new session in ${label}`)

  const where = el('input', 'edit')
  where.setAttribute('list', REPO_LIST_ID)
  where.setAttribute('aria-label', 'Directory the new session starts in')
  // Filled once the roots arrive. Disabled until then so a path typed into it
  // cannot be overwritten by the answer landing a moment later.
  where.placeholder = 'looking for repositories…'
  where.disabled = true

  const withProgress = el('input', 'edit')
  withProgress.type = 'checkbox'
  withProgress.checked = true
  const check = el('label', 'start-check')
  check.append(withProgress, ' create a progress file')

  const go = el('button', 'edit start-go', 'start')
  const cancel = el('button', 'edit', 'cancel')
  const actions = el('div', 'start-actions')
  actions.append(check, cancel, go)

  const answer = el('div', 'start-answer')
  const panel = el('div', 'start-panel')
  panel.append(name, where, actions, answer)

  const group = header.parentElement
  const say = text => {
    // A repaint or a press elsewhere can take the panel down while a start is
    // in flight, and its answer would land on a node nobody sees.
    if (panel.isConnected) answer.textContent = text
    else showMessage(group, text)
  }

  // A press anywhere but the panel is what dismisses it. Read from the press
  // rather than from focus, because focus cannot tell a press on the panel's own
  // empty space from a press on the page behind: both leave it on nothing.
  const closeOnOutsidePress = event => {
    if (panel.contains(event.target)) return
    close()
  }

  let settled = false
  const drop = () => {
    if (settled) return
    settled = true
    dropStartPanel = undefined
    document.removeEventListener('pointerdown', closeOnOutsidePress, true)
    panel.remove()
  }
  dropStartPanel = drop

  const close = () => {
    if (settled) return
    const hadFocus = panel.contains(document.activeElement)
    drop()
    // `render` clears the flag itself, since it is what destroys the panel.
    // Repaint now: the snapshots that arrived while this was open were set
    // aside rather than drawn.
    render(latest)
    if (!hadFocus) return

    const redrawnHeader = findRedrawn(group)?.querySelector('.group-header')
    // The `+` stays `display: none` until focus is inside the header.
    redrawnHeader?.querySelector(FOCUSABLE_SELECTOR)?.focus()
    redrawnHeader?.querySelector('.group-start')?.focus()
  }

  void loadRepos(label).then(repos => {
    if (!where.isConnected) return

    where.disabled = false
    where.placeholder = 'repo root'
    // Preselected rather than left empty, which is what makes the common case
    // no typing at all.
    where.value = repos[0] ?? ''
  })

  cancel.addEventListener('click', close)

  go.addEventListener('click', () => {
    // Corrected in the field rather than refused, the way a row's name is. The
    // matcher links a session to a progress file by an exact match against the
    // file's slug, so a name in any other shape can never match one.
    const kebab = toKebabCase(name.value)
    if (!kebab) {
      say('a session needs a name')
      name.focus()

      return
    }
    name.value = kebab

    const cwd = where.value.trim()
    if (!cwd) {
      say('a session needs a directory to start in')
      where.focus()

      return
    }

    go.disabled = true
    cancel.disabled = true
    say('starting…')

    void createSession({
      name: kebab,
      group: label,
      cwd,
      createProgressFile: withProgress.checked,
    }).then(result => {
      if (!result.ok) {
        go.disabled = false
        cancel.disabled = false
        say(result.error ?? 'could not start that session')

        return
      }

      // The row appearing is the confirmation, so nothing is said unless
      // something happened that the row will not show: the directory was
      // corrected to a repository root, or a progress file was already there
      // and has been linked as it stands rather than written.
      const notes = []
      if (result.cwd && result.cwd !== cwd) notes.push(`started in ${formatCwd(result.cwd)}`)
      if (result.progressPath && result.isProgressFileNew === false) {
        notes.push('linked the progress file already there')
      }
      if (notes.length === 0) {
        close()

        return
      }

      say(notes.join(', '))
      setTimeout(close, MESSAGE_MS)
    })
  })

  // Only a keyboard walking focus out of the panel closes it here. A null
  // `relatedTarget` says nothing: it is what a tab switch gives, and what a
  // press on the panel's own empty space or on a suggestion in the repository
  // popup gives too, and neither of those is a reason to take the panel away.
  panel.addEventListener('focusout', event => {
    if (!event.relatedTarget) return
    if (panel.contains(event.relatedTarget)) return
    close()
  })

  // Chrome sends the page the Escape that closes its suggestion popup, and the
  // page cannot see the popup. Typing that matches a suggestion is what opens
  // it, so the first Escape after such typing is left to the popup alone.
  let isSuggesting = false
  where.addEventListener('input', () => {
    const typed = where.value.toLowerCase()
    const options = [...document.querySelectorAll(`#${REPO_LIST_ID} option`)].map(option =>
      option.value.toLowerCase(),
    )
    isSuggesting =
      Boolean(typed) && !options.includes(typed) && options.some(option => option.includes(typed))
  })

  panel.addEventListener('keydown', event => {
    // The board's own keys must not fire from inside a field.
    event.stopPropagation()
    if (event.key === 'Escape' && event.target === where && isSuggesting) {
      isSuggesting = false

      return
    }
    if (event.key === 'Escape') {
      close()

      return
    }
    if (event.key !== 'Enter') return

    // Enter walks to the next thing that still needs an answer rather than
    // submitting, so Enter on a highlighted suggestion in the directory field
    // means "take that one" and nothing else.
    if (event.target === name) {
      if (where.value) go.focus()
      else where.focus()
    }
    // Deferred, because Chrome takes focus back as it closes the suggestion
    // popup this Enter picked from, and would leave it on nothing at all.
    if (event.target === where) setTimeout(() => go.focus())
  })

  header.insertAdjacentElement('afterend', panel)
  // Capture, so a press on something that stops the event bubbling still
  // dismisses the panel.
  document.addEventListener('pointerdown', closeOnOutsidePress, true)
  name.focus()
}

/**
 * The `+` that starts a session in a group.
 *
 * `+` on a header rather than in the toolbar, which is where `+ new group`
 * lives: one makes a group, the other makes a session inside one.
 */
function buildGroupStart(label) {
  const button = el('button', 'group-start', '+')
  button.title = `Start a session in ${label}`

  button.addEventListener('click', event => {
    event.stopPropagation()
    if (startingIn !== undefined) return
    openStartPanel({ label, button })
  })

  return button
}

/**
 * Where a dragged row would land in this group: the session it goes above, or
 * `null` for last, and the line that shows it. Undefined when the drop would
 * leave the row where it already is.
 */
function findRowDrop({ label, event, wrapper, header, rows }) {
  const ids = rows.map(row => row.sessionId)
  const over = event.target.closest?.('.row')
  let before = null
  let mark

  if (over && wrapper.contains(over)) {
    const isAbove = isAboveMiddle(over, event)
    const at = ids.indexOf(over.dataset.sessionId)
    before = isAbove ? ids[at] : ids[at + 1] || null
    mark = { node: over, className: isAbove ? 'drop-above' : 'drop-below' }
  } else if (header.contains(event.target)) {
    // The header is the way to the top of the group, collapsed or not.
    before = ids[0] || null
    mark = { node: header, className: 'drop-below' }
  } else {
    const last = [...wrapper.querySelectorAll('.row')].at(-1)
    if (last) mark = { node: last, className: 'drop-below' }
  }

  if (dragged.fromGroup === label) {
    const at = ids.indexOf(dragged.sessionId)
    if (before === dragged.sessionId || before === (ids[at + 1] || null)) return undefined
  }

  return { before, mark }
}

/**
 * Where a dragged group would land: the group it goes above, or `null` for
 * last. Ungrouped is pinned last, so dropping on it means last.
 */
function findGroupDrop({ label, event, wrapper }) {
  if (label === dragged.name) return undefined

  const names = [...document.querySelectorAll('#board > .group')]
    .map(node => node.dataset.group)
    .filter(name => name && name !== UNGROUPED_LABEL)
  const isAbove = label === UNGROUPED_LABEL || isAboveMiddle(wrapper, event)
  let before = names[names.indexOf(label) + 1] || null
  if (label === UNGROUPED_LABEL) before = null
  else if (isAbove) before = label

  const after = names[names.indexOf(dragged.name) + 1] || null
  if (before === dragged.name || before === after) return undefined

  return { before, mark: { node: wrapper, className: isAbove ? 'drop-above' : 'drop-below' } }
}

/** Ungrouped is the absence of a group, so landing there clears the field. */
async function moveRow({ item, label, before, host }) {
  const changes = { before }
  if (item.fromGroup !== label) changes.group = label === UNGROUPED_LABEL ? null : label

  const result = await patchSession(item.sessionId, changes)
  if (!result.ok) sayRefused({ host, error: result.error || 'could not move that session' })
}

async function moveGroup({ name, before, host }) {
  const result = await api(`/api/groups/${encodeURIComponent(name)}`, {
    method: 'PATCH',
    body: JSON.stringify({ before }),
  })
  if (!result.ok) sayRefused({ host, error: result.error || 'could not move that group' })
}

function buildGroup({
  key,
  label,
  count,
  rows,
  isRenameable = false,
  isDropTarget = false,
  canStartSession = false,
}) {
  const wrapper = el('div', collapsed.has(key) ? 'group collapsed' : 'group')
  wrapper.dataset.key = key

  const header = el('div', 'group-header')

  if (isDropTarget) {
    wrapper.dataset.group = label
    const findDrop = event =>
      dragged.kind === 'group'
        ? findGroupDrop({ label, event, wrapper })
        : findRowDrop({ label, event, wrapper, header, rows })

    wrapper.addEventListener('dragover', event => {
      if (!dragged) return
      // Without preventDefault the browser refuses the drop, and the pointer
      // shows the "no" cursor the whole way, over the row's own spot included.
      event.preventDefault()
      event.dataTransfer.dropEffect = 'move'
      clearDropMarks()

      const drop = findDrop(event)
      if (!drop) return
      drop.mark?.node.classList.add(drop.mark.className)
      if (dragged.kind === 'row' && dragged.fromGroup !== label) {
        wrapper.classList.add('drop-target')
      }
    })
    wrapper.addEventListener('dragleave', event => {
      // `dragleave` also fires crossing between children, so the marks only
      // clear once the pointer has really left the group.
      if (!wrapper.contains(event.relatedTarget)) clearDropMarks()
    })
    wrapper.addEventListener('drop', event => {
      event.preventDefault()
      clearDropMarks()
      if (!dragged) return

      const drop = findDrop(event)
      const item = dragged
      dragged = undefined
      if (!drop) return

      isMoveSent = true
      if (item.kind === 'group') {
        void moveGroup({ name: item.name, before: drop.before, host: wrapper })
      } else {
        void moveRow({ item, label, before: drop.before, host: wrapper })
      }
    })
  }
  const title = el('span', isRenameable ? 'group-label group-name' : 'group-label', label)

  // The triangle is a few pixels across, so the thing you click is a padded box
  // around it rather than the triangle itself.
  const toggle = el('span', 'chevron-hit')
  toggle.append(el('span', 'chevron'))
  toggle.title = collapsed.has(key) ? 'Expand' : 'Collapse'
  toggle.setAttribute('aria-expanded', String(!collapsed.has(key)))
  makeActivatable(toggle, () => {
    if (collapsed.has(key)) collapsed.delete(key)
    else collapsed.add(key)
    saveCollapsed()
    render(latest)
  })

  header.append(toggle, title, el('span', 'count', `(${count})`))

  if (canStartSession) header.append(buildGroupStart(label))

  if (isRenameable) {
    title.title = 'Rename this group. Clearing the name deletes it.'
    makeActivatable(title, () =>
      editIn({
        host: title,
        current: label,
        placeholder: 'group name',
        onCommit: value => void renameGroup({ from: label, to: value, host: wrapper }),
      }),
    )

    header.append(buildGroupDelete({ label, count, host: wrapper }))
    makeDraggable({ node: header, item: { kind: 'group', name: label } })
  }

  wrapper.append(header)

  if (collapsed.has(key)) return wrapper

  // An empty group is its header and nothing else, which on the real board is
  // 38px to aim a drag at against 29px per row, and the same band that holds
  // the rename field and the ×. This doubles the target and says what the
  // group is waiting for.
  if (rows.length === 0 && isDropTarget)
    wrapper.append(el('div', 'drop-hint', 'Drag a session here'))

  for (const row of rows) wrapper.append(buildRow(row))

  return wrapper
}

// Text fields and selects are left out: one with focus holds the repaint off.
const FOCUSABLE_SELECTOR = 'button, [tabindex="0"]'

/** The focused row or group header, and which of its controls has focus. */
function findFocusedControl() {
  const focused = document.activeElement
  const host = focused?.closest('.row, .group-header')
  if (!host) return undefined

  const isHeader = host.classList.contains('group-header')

  return {
    node: isHeader ? host.parentElement : host,
    isHeader,
    // A row's controls come and go (a pin, a parked line) and its labels change
    // (park becomes unpark), so neither position nor text survives a repaint.
    key: focused.dataset.control || focused.className,
    index: [...host.querySelectorAll(FOCUSABLE_SELECTOR)].indexOf(focused),
  }
}

/** The control in `controls` that `focused` names, by key when one matches. */
function findSameControl({ controls, focused }) {
  const byKey = [...controls].find(node => (node.dataset.control || node.className) === focused.key)

  return byKey || controls[focused.index]
}

export function render(board) {
  if (!board) return

  // The rebuild replaces every node, the focused control included.
  const focused = findFocusedControl()
  drawBoard(board)
  carryMessages()
  if (!focused) return

  const redrawn = findRedrawn(focused.node)
  const host = focused.isHeader ? redrawn?.querySelector('.group-header') : redrawn
  const controls = host?.querySelectorAll(FOCUSABLE_SELECTOR)
  if (!controls) return

  // Row actions and header buttons stay `display: none` until focus is inside,
  // and a hidden button ignores `focus()`.
  controls[0]?.focus()
  findSameControl({ controls, focused })?.focus()
}

// Looked up on each repaint rather than held in module state, so the module
// can be imported and driven against a document a test builds.
function drawBoard(board) {
  latest = board
  hasUndrawnSnapshot = false
  // A rebuild throws the open "start a session" panel away with everything
  // else, so the flag holding the repaint off has to go with it or the board
  // freezes with nothing on screen to explain why. Its document listener goes
  // too, or the next press anywhere closes a panel that is already gone and
  // the repaint that follows swallows the click.
  dropStartPanel?.()
  startingIn = undefined
  pruneCollapsed(board)

  const boardEl = document.getElementById('board')
  const drawerEl = document.getElementById('drawer')
  document.getElementById('count').textContent = `${board.claimedCount} claimed`
  boardEl.replaceChildren()

  if (board.unnamed.length > 0) {
    boardEl.append(
      buildGroup({
        key: UNNAMED_KEY,
        label: 'Unnamed',
        count: board.unnamed.length,
        rows: board.unnamed.map(row => ({ ...row, isClaimed: false, groupName: UNNAMED_KEY })),
      }),
    )
  }

  if (board.claimedCount === 0) {
    const empty = el('div')
    empty.id = 'empty'
    empty.append(
      'Nothing claimed yet. Start a session with ',
      el('code', null, 'claude -n <name>'),
      // Only points at the drawer when there is one. With nothing in it the
      // section is not drawn at all, so the sentence sent you looking for
      // something that was not on the page.
      board.unclaimed.length > 0
        ? ' and it lands here on its own, or claim one from Off the board.'
        : ' and it lands here on its own.',
    )
    boardEl.append(empty)
  }

  for (const group of board.groups) {
    boardEl.append(
      buildGroup({
        key: group.name,
        label: group.name,
        count: group.rows.length,
        // `groupName` is what a drag reads to know it has landed somewhere new.
        rows: group.rows.map(row => ({ ...row, isClaimed: true, groupName: group.name })),
        // Ungrouped is the absence of a group rather than one of them, so
        // there is no name to change.
        isRenameable: group.name !== UNGROUPED_LABEL,
        isDropTarget: true,
        // Ungrouped included: starting a session that belongs to no group yet
        // is an ordinary thing to want. The drawer is left out, since it holds
        // sessions nobody claimed rather than being somewhere to put one.
        canStartSession: true,
      }),
    )
  }

  if (board.unclaimed.length === 0) {
    drawerEl.replaceChildren()

    return
  }

  drawerEl.replaceChildren(
    buildGroup({
      key: DRAWER_KEY,
      label: 'Off the board',
      count: board.unclaimed.length,
      // Dragging one of these onto a group claims it into that group. The
      // drawer itself takes no drops: taking a row off the board is what `×`
      // is for, and a drop target that removes things is too easy to hit by
      // accident on the way past.
      rows: board.unclaimed.map(row => ({ ...row, isClaimed: false, groupName: DRAWER_KEY })),
    }),
  )
}

const NEW_GROUP_LABEL = '+ new group'

/**
 * The toolbar's "new group", which creates an empty group to drag rows into.
 *
 * It sits in the toolbar rather than on a group header, where `+` means
 * something else. The toolbar is outside the part `render` rebuilds, so this is
 * built once and never replaced.
 */
function buildNewGroup() {
  const host = el('span', 'new-group', NEW_GROUP_LABEL)
  host.title = 'Create a group with no sessions in it, then drag rows into it'

  makeActivatable(host, () =>
    editIn({
      host,
      current: '',
      placeholder: 'group name',
      onCommit: async name => {
        const result = await createGroup(name)
        if (result.ok) return

        showMessage(host.parentElement, result.error ?? 'could not create that group')
      },
    }),
  )

  return host
}

/** How long a dropped stream waits before it is opened again. */
const RECONNECT_DELAY_MS = 2000

/** The open stream, so a reconnect can close the one it replaces. */
let stream

let reconnectTimer

function sayOffline(isOffline) {
  sayNotLive(isOffline ? 'not live, reconnecting' : '')
}

function sayNotLive(text) {
  const label = document.getElementById('offline')
  if (!label) return

  label.textContent = text
  label.title = text
}

/**
 * Open the event stream, and keep it open.
 *
 * `EventSource` retries a dropped connection by itself but gives up for good
 * the moment a retry is refused, which is exactly what restarting the server
 * looks like from the page. It left the board frozen on its last frame, with
 * every row still reading as whatever it said at the time and nothing on
 * screen to say so: the only way back was reloading by hand.
 */
export function connect() {
  stream?.close()
  clearTimeout(reconnectTimer)

  stream = new EventSource('/stream')

  stream.addEventListener('open', () => sayOffline(false))

  // The server is up but cannot build a board, so the rows on screen stop
  // changing. The next good frame clears this.
  stream.addEventListener('stale', event => {
    sayNotLive(`not live: ${JSON.parse(event.data).error}`)
  })

  stream.addEventListener('message', event => {
    sayOffline(false)
    const board = JSON.parse(event.data)
    // Another session's event must not yank the field out from under a name
    // being typed, or the row out from under a drag. The next snapshot is
    // moments away.
    if (isBusy()) {
      latest = board
      hasUndrawnSnapshot = true

      return
    }
    render(board)
  })

  stream.addEventListener('error', () => {
    sayOffline(true)
    if (stream?.readyState !== EventSource.CLOSED) return

    reconnectTimer = setTimeout(connect, RECONNECT_DELAY_MS)
  })
}

// The page calls this; importing the module does nothing on its own, which is
// what lets a test load it without an event stream or a running server.
export function start() {
  // Before the count, so the toolbar reads left to right as sort, action,
  // total rather than ending on a control.
  document
    .getElementById('toolbar')
    ?.insertBefore(buildNewGroup(), document.getElementById('count'))

  connect()

  // Frames arrive only when something changes, which a countdown never waits for.
  setInterval(() => {
    for (const node of document.querySelectorAll('.cache')) paintCache(node)
  }, 1000)

  // Coming back to the tab is when a board frozen while it was hidden gets
  // read, so it is the moment worth checking the stream on.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return
    if (stream?.readyState === EventSource.CLOSED) connect()
  })

  // A press holds the repaint off until the button comes back up, then the
  // board catches up with whatever arrived in between. On `document`, because
  // the release often lands somewhere other than the element that was pressed.
  document.addEventListener('pointerdown', () => {
    pointerDownAt = Date.now()
  })

  const releasePointer = () => {
    if (pointerDownAt === undefined) return
    pointerDownAt = undefined

    // The browser dispatches `pointerup`, then `mouseup`, then `click`, without
    // running a timer in between. Rebuilding here throws the pressed node away
    // before it has worked out where the click goes, so the hold would end one
    // event too early and swallow the click it exists to protect.
    catchUp()
  }
  document.addEventListener('pointerup', releasePointer)
  document.addEventListener('pointercancel', releasePointer)
}
