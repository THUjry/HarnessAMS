// Write-route same-origin fence: every untokened write route is rejected when
// Fetch-Metadata says cross-site, or when the request carries an opaque
// ("null") Origin — before any body is read or any project is resolved.
// Run: bare `node --test` from the repo root.
import test from 'node:test'
import assert from 'node:assert/strict'
import { registerRoutes, callRoute } from './helpers.mjs'

const ctxStub = () => ({
  workspaceRegistry: { list: () => [] },
  tools: { register: () => {} },
  effect: (fn) => { fn() },
  get: () => undefined,
})

function req(method, url, headers, payload) {
  return {
    method,
    url,
    headers,
    async *[Symbol.asyncIterator]() {
      yield Buffer.from(typeof payload === 'string' ? payload : JSON.stringify(payload))
    },
  }
}

test('routes: every write route rejects cross-site and opaque-origin requests', async () => {
  const handler = await registerRoutes(ctxStub())
  const writes = [
    ['PUT', '/harnessams/api/session-config?sessionId=s1', { sessionId: 's1', state: {} }],
    ['POST', '/harnessams/api/tool', { sessionId: 's1', action: 'status' }],
    ['POST', '/harnessams/api/project-init', { sessionId: 's1' }],
    ['PUT', '/harnessams/api/global-config', { selfcheck_fresh_sec: 1800 }],
  ]
  for (const [method, url, payload] of writes) {
    const cross = await callRoute(handler, req(method, url, { 'sec-fetch-site': 'cross-site' }, payload))
    assert.equal(cross.code, 403, `${method} ${url} must reject a cross-site fetch`)
    const opaque = await callRoute(handler, req(method, url, { origin: 'null', host: '127.0.0.1:1' }, payload))
    assert.equal(opaque.code, 403, `${method} ${url} must reject Origin: null`)
  }
  // a header-less client (curl, tests) still reaches the route logic: the
  // unknown session resolves to 404, never to the fence's 403
  const plain = await callRoute(handler, req('POST', '/harnessams/api/tool', {}, { sessionId: 's1', action: 'status' }))
  assert.equal(plain.code, 404)
})

test('routes: a declared non-JSON content type is refused with 415', async () => {
  const handler = await registerRoutes(ctxStub())
  const res = await callRoute(handler, req('POST', '/harnessams/api/tool', { 'content-type': 'text/plain' }, '{"sessionId":"s1"}'))
  assert.equal(res.code, 415)
  // application/json with parameters still parses
  const ok = await callRoute(handler, req('POST', '/harnessams/api/tool', { 'content-type': 'application/json; charset=utf-8' }, { sessionId: 's1', action: 'status' }))
  assert.equal(ok.code, 404)
})
