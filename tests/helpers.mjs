// Shared test scaffolding for the HarnessAMS suite: the apply()-registered
// route driver (fake res + macrotask polling), the DSH_HOME mirror fixture,
// the scratch-directory root, and the client.js static-contract readers.
// Keeping these in one place keeps the per-file tests focused on their
// contracts.
// Run: bare `node --test` from the repo root.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { apply } from '../src/index.js'

// ---- scratch directories ---------------------------------------------------
// Every directory a test creates is born under the git-ignored tests_workspace/
// at the repo root, never in the system temp directory (which the project does
// not write). mkdtemp under it keeps one directory per use; a run leaves its
// directories behind inside this one folder, which can be deleted at any time.
const TESTS_WORKSPACE = fileURLToPath(new URL('../tests_workspace/', import.meta.url))

export function testsWorkspace() {
  fs.mkdirSync(TESTS_WORKSPACE, { recursive: true })
  return TESTS_WORKSPACE
}

// ---- tool batch contract (dsh-tools 0.2.2-rc.1) ---------------------------
// ctx.tools.execute speaks ToolBatchInput/ToolBatchResult: {calls:[{type,id,name,
// arguments(JSON string)}],signal,agent?} in, {results:[{callId,result}]} out.
// batchOf() shapes a one-call host reply; firstCall() reads the single call back
// out of a captured input (arguments parsed back to an object).
export function batchOf(result) {
  return { results: [{ callId: 'test-call', result }] }
}

export function firstCall(input) {
  const call = input?.calls?.[0]
  if (!call) throw new Error('expected a ToolBatchInput with exactly one call')
  return { id: call.id, type: call.type, name: call.name,
    arguments: JSON.parse(call.arguments || '{}'), agent: input.agent }
}

// ---- route driver ---------------------------------------------------------
export function fakeRes() {
  return { code: 0, body: '', writeHead(c) { this.code = c }, end(b) { this.body = String(b ?? '') } }
}

// Register the plugin's prefix route against a partial ctx (workspaceRegistry,
// tools shell, services via get, ...) and return the route handler. A
// disposer an effect returns (the report viewer listener's close) is pushed
// onto `disposers` for the tests that start one to run in their finally —
// the default harness drops it, which is fine as long as nothing started.
export async function registerRoutes(ctx = {}, disposers = []) {
  const routes = []
  const { webServer, ...rest } = ctx
  await apply({
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    // a test's own webServer stub (host, protocol, ...) keeps the harness's
    // route capture unless it brings its own register
    webServer: { register: (r) => routes.push(r), ...webServer },
    tools: { register: () => {} },
    ...rest,
  })
  return routes[0].handler
}

// The route handler fire-and-forgets its async work — drive it turn by turn
// until a status code lands: the first turns run back to back (setImmediate,
// nothing sleeps for real), a handler that takes longer then waits on short
// sleeps instead of spinning. "Never responded" needs BOTH the turn budget
// and a full second, so a handler that waits on a real timer is not cut short.
const FAST_TURNS = 20
export async function settleRoute(res, what, { timeoutMs = 1000 } = {}) {
  const t0 = Date.now()
  for (let turns = 0; res.code === 0 && (turns < 2000 || Date.now() - t0 < timeoutMs); turns++) {
    await new Promise((r) => (turns < FAST_TURNS ? setImmediate(r) : setTimeout(r, 2)))
  }
  assert.ok(res.code, `route never responded: ${what}`)
  return res
}

export async function callRoute(handler, req) {
  const res = fakeRes()
  handler(req, res)
  await settleRoute(res, `${req.method} ${req.url}`)
  return { code: res.code, body: res.body ? JSON.parse(res.body) : null }
}

export const getReq = (url) => ({ method: 'GET', url, headers: {} })
export const postReq = (url, payload) => ({
  method: 'POST', url, headers: {},
  async *[Symbol.asyncIterator]() {
    yield Buffer.from(typeof payload === 'string' ? payload : JSON.stringify(payload))
  },
})
export const putReq = (url, payload) => ({
  method: 'PUT', url, headers: {},
  async *[Symbol.asyncIterator]() {
    yield Buffer.from(typeof payload === 'string' ? payload : JSON.stringify(payload))
  },
})
export const callGet = (handler, url) => callRoute(handler, getReq(url))
export const callPost = (handler, url, payload) => callRoute(handler, postReq(url, payload))
export const callPut = (handler, url, payload) => callRoute(handler, putReq(url, payload))

// ---- client.js static contract --------------------------------------------
// The client half is a combo-loaded classic script (no ESM import), so its
// contract is asserted against the source text.
let clientSource = null
export async function clientSrc() {
  if (clientSource === null) {
    const { readFile } = await import('node:fs/promises')
    clientSource = await readFile(new URL('../src/client/client.js', import.meta.url), 'utf8')
  }
  return clientSource
}

// The package-local chunk beside client.js: the console page's first-run guide
// (dictionary lines, stylesheet lines and the GuideView component).
let guideSource = null
export async function guideSrc() {
  if (guideSource === null) {
    const { readFile } = await import('node:fs/promises')
    guideSource = await readFile(new URL('../src/client/client.guide.js', import.meta.url), 'utf8')
  }
  return guideSource
}

// Every listed key must appear exactly twice (once in zh, once in en). The full
// zh/en key-set equality lives in entry.test.mjs; this catches a listed key
// missing from one language or gaining a stray third copy.
export function assertDictKeys(src, keys) {
  for (const key of keys) {
    const hits = src.split(`'${key}':`).length - 1
    assert.equal(hits, 2, `dictionary key ${key} must exist exactly twice (zh + en), found ${hits}`)
  }
}
