import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'

const code = await readFile(new URL('../client.js', import.meta.url), 'utf8')
let loadedModule
const window = { __ModuleLoader__: { load(mod) { loadedModule = mod } } }
const document = {
  createElement() { return { setAttribute() {}, remove() {}, textContent: '' } },
  head: { appendChild() {} },
}
const React = {
  createElement(type, props, ...children) {
    return { type, props: props ?? {}, children: children.flat(Infinity) }
  },
  useSyncExternalStore(_subscribe, getSnapshot) { return getSnapshot() },
  useRef(value) { return { current: value } },
  useEffect() {},
}
const ctxObject = vm.createContext({ window, document, console })
vm.runInContext(code, ctxObject)
assert.ok(loadedModule, 'module loader was called')
const plugin = loadedModule.factory((name) => {
  if (name === 'react') return React
  throw new Error('unexpected require: ' + name)
})
assert.equal(plugin.name, undefined) // module object has inject/apply only
const slots = {}
const ctx = {
  effect(fn) { fn() },
  locale: { register() { return () => {} } },
  slots: {
    inject(_name, callback) { return callback() },
    register(definition, component) { slots[definition.name] = component; return () => {} },
  },
  uiWorkspace: { async pickDirectory() { return '' } },
}
plugin.apply(ctx)
const HeaderActions = slots['conversation.session.header.actions']
const Overlay = slots['shell.overlay']
assert.ok(HeaderActions && Overlay)

const t = (key) => key
function render(node) {
  if (node == null || typeof node !== 'object') return node
  if (Array.isArray(node)) return node.map(render)
  if (typeof node.type === 'function') return render(node.type(node.props))
  return { ...node, children: (node.children ?? []).map(render) }
}
function walk(node, fn) {
  if (node == null || typeof node !== 'object') return
  if (Array.isArray(node)) { for (const child of node) walk(child, fn); return }
  fn(node)
  for (const child of node.children ?? []) walk(child, fn)
}
function find(node, predicate) {
  let found = null
  walk(node, (entry) => { if (!found && predicate(entry)) found = entry })
  return found
}
function findAll(node, predicate) {
  const out = []
  walk(node, (entry) => { if (predicate(entry)) out.push(entry) })
  return out
}

const requests = []
let nextPlan
async function fakeFetch(url, options = {}) {
  const method = options.method ?? 'GET'
  const body = options.body ? JSON.parse(options.body) : undefined
  requests.push({ url, method, body })
  let payload
  if (url.startsWith('/sync-folder/plan?')) {
    payload = nextPlan
  } else if (url === '/sync-folder/upload') {
    payload = { ok: true, fileName: 'DSHsync_test.zip', sessionCount: body.sessionIds.length, bytes: 2048, attachmentCount: 1, attachmentBytes: 8 }
  } else if (url === '/sync-folder/sync') {
    payload = {
      ok: true, reload: false, deleted: 0, skippedPackages: [],
      processed: [{ file: 'pack.zip', imported: [{ id: 's1' }], overwritten: [], identical: [], failures: [], deleted: false, unselectedCount: 0, attachmentCount: 1, attachmentsImported: 1, attachmentsExisting: 0 }],
    }
  } else {
    throw new Error('unexpected fetch ' + url)
  }
  return { async json() { return structuredClone(payload) } }
}
ctxObject.fetch = fakeFetch

async function clickHeader(op) {
  const tree = render(HeaderActions({ sessionId: 'sess-ui', t }))
  const button = find(tree, (n) => n.type === 'button' && n.props.title === op)
  assert.ok(button, 'header button ' + op)
  await button.props.onClick()
}

// --- upload selection -------------------------------------------------
nextPlan = {
  ok: true,
  items: [
    { id: 'a', title: '会话 A', parentSession: null, root: true, selectable: true },
    { id: 'b', title: '会话 B', parentSession: null, root: true, selectable: true },
    { id: 'c', title: '子会话 A', parentSession: 'a', root: false, selectable: true },
  ],
  skippedPackages: [],
}
await clickHeader('upload')
assert.equal(requests.at(-1).url, '/sync-folder/plan?op=upload&sessionId=sess-ui')
let overlay = render(Overlay({ t }))
let boxes = findAll(overlay, (n) => n.type === 'input' && n.props.type === 'checkbox')
assert.equal(boxes.length, 4)
assert.deepEqual(boxes.map((b) => b.props.checked), [false, false, false, true])
// selecting the root also selects its subagent child; sibling stays unselected
boxes[0].props.onChange()
overlay = render(Overlay({ t }))
boxes = findAll(overlay, (n) => n.type === 'input' && n.props.type === 'checkbox')
assert.deepEqual(boxes.map((b) => b.props.checked), [true, false, true, true])
// the deliverables switch sits after the session checkboxes
boxes[3].props.onChange({ target: { checked: false } })
overlay = render(Overlay({ t }))
let confirm = find(overlay, (n) => n.type === 'button' && n.props.className === 'dshsf-primary')
assert.equal(confirm.props.disabled, false)
await confirm.props.onClick()
const uploadReq = requests.find((r) => r.url === '/sync-folder/upload')
assert.ok(uploadReq)
assert.deepEqual(uploadReq.body, { sessionId: 'sess-ui', sessionIds: ['a', 'c'], includeDeliverables: false })
overlay = render(Overlay({ t }))
assert.ok(find(overlay, (n) => n.type === 'li' && String(n.children?.[0] ?? '').includes('result.upload')))
// close result and verify dialog cleared
let close = find(overlay, (n) => n.type === 'button' && n.props.className === 'dshsf-primary')
close.props.onClick()

// --- sync selection ---------------------------------------------------
nextPlan = {
  ok: true,
  items: [
    { file: 'pack.zip', id: 's1', title: '同步会话 1', action: 'create', selectable: true, parentSession: null },
    { file: 'pack.zip', id: 's2', title: '同步会话 2', action: 'skip-live', selectable: false, parentSession: null },
  ],
  skippedPackages: [{ file: 'own.zip', reason: 'own-upload', message: '本机上传的包，跳过' }],
}
await clickHeader('sync')
assert.equal(requests.at(-1).url, '/sync-folder/plan?op=sync&sessionId=sess-ui')
overlay = render(Overlay({ t }))
boxes = findAll(overlay, (n) => n.type === 'input' && n.props.type === 'checkbox')
assert.equal(boxes.length, 2)
assert.deepEqual(boxes.map((b) => b.props.disabled), [false, true])
boxes[0].props.onChange()
overlay = render(Overlay({ t }))
confirm = find(overlay, (n) => n.type === 'button' && n.props.className === 'dshsf-primary')
assert.equal(confirm.props.disabled, false)
await confirm.props.onClick()
const syncReq = requests.find((r) => r.url === '/sync-folder/sync')
assert.ok(syncReq)
assert.deepEqual(syncReq.body, { sessionId: 'sess-ui', selection: [{ file: 'pack.zip', id: 's1' }] })
overlay = render(Overlay({ t }))
assert.ok(find(overlay, (n) => n.type === 'li' && String(n.children?.[0] ?? '').includes('result.kept')))
console.log('client-smoke: PASS')
