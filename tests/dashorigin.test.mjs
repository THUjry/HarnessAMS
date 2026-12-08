// The report viewer's own origin (server/dashorigin.js): a plugin-owned HTTP
// listener on an OS-chosen port that serves session-registered reports under
// a per-process path token, with the document sandboxed to an opaque origin
// and the packaged assets on their absolute path.
// Run: bare `node --test` from the repo root.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { writeSessionConfig } from '../src/core/project.js'
import { createDashOrigin } from '../src/server/dashorigin.js'
import { testsWorkspace } from './helpers.mjs'

const SID = 'session-dashorigin-1111-2222-3333-444444444444'

async function fixture() {
  const ws = await mkdtemp(path.join(testsWorkspace(), 'hams-dashorigin-'))
  const design = path.join(ws, 'lna', 'round2')
  await mkdir(path.join(design, 'SimResults', 'round2_report'), { recursive: true })
  const htmlPath = path.join(design, 'round2_report.html')
  await writeFile(htmlPath, '<html><body>report</body></html>')
  await writeFile(path.join(design, 'SimResults', 'round2_report', 'Sim2.js'), 'var ROUND_DATA = {};')
  await writeFile(path.join(ws, 'secret.txt'), 'secret')
  await writeSessionConfig(ws, SID, { display: 'session', reports: [{ id: 'rep-1', path: htmlPath }], dashboard_selected: 'rep-1' })
  return { ws, registry: { list: () => [{ path: ws }] } }
}

const get = async (url, init = {}) => {
  const r = await fetch(url, init)
  return { status: r.status, headers: r.headers, text: init.method === 'HEAD' ? '' : await r.text() }
}

test('dashorigin: the document is sandboxed, data scripts stay scripts, assets keep their absolute path', async () => {
  const { ws, registry } = await fixture()
  const dash = createDashOrigin({ registry })
  try {
    const base = await dash.start()
    assert.ok(base.origin, JSON.stringify(base))
    assert.match(base.origin, /^http:\/\/127\.0\.0\.1:\d+$/)
    assert.ok(dash.token.length >= 24, 'a per-process token long enough to be unguessable')
    const docUrl = `${base.origin}/${dash.token}/dash/${SID}/rep-1/`

    const doc = await get(docUrl, { headers: { cookie: 'dsh-auth-example=secret-cookie-value' } })
    assert.equal(doc.status, 200)
    assert.match(doc.headers.get('content-type'), /^text\/html/)
    assert.match(doc.headers.get('content-security-policy'), /sandbox allow-scripts/)
    assert.equal(doc.headers.get('cache-control'), 'no-store')
    assert.equal(doc.headers.get('x-content-type-options'), 'nosniff')
    // the host's cookies ride along (cookies are not port-scoped) and must
    // neither gate nor echo anywhere
    assert.equal(doc.headers.get('set-cookie'), null)
    assert.equal(doc.text, '<html><body>report</body></html>')

    const data = await get(`${docUrl}SimResults/round2_report/Sim2.js`)
    assert.equal(data.status, 200)
    assert.match(data.headers.get('content-type'), /^text\/javascript/)
    assert.equal(data.headers.get('content-security-policy'), null, 'a data script is not a document')
    assert.equal(data.text, 'var ROUND_DATA = {};')

    // the generated report HEAD references /harnessams/assets/plotly.min.js
    // as an absolute path: it must resolve on this origin too, token-less
    const plotly = await get(`${base.origin}/harnessams/assets/plotly.min.js`, { method: 'HEAD' })
    assert.equal(plotly.status, 200)
    assert.match(plotly.headers.get('content-type'), /^text\/javascript/)
    assert.equal((await get(`${base.origin}/harnessams/assets/nope.js`)).status, 404)
  } finally {
    await dash.close()
    await rm(ws, { recursive: true, force: true })
  }
})

test('dashorigin: the token is the fence — without it nothing but the public assets is reachable', async () => {
  const { ws, registry } = await fixture()
  const dash = createDashOrigin({ registry })
  try {
    const { origin, token } = await dash.start()
    assert.equal((await get(`${origin}/dash/${SID}/rep-1/`)).status, 403)
    assert.equal((await get(`${origin}/${'x'.repeat(token.length)}/dash/${SID}/rep-1/`)).status, 403)
    assert.equal((await get(`${origin}/`)).status, 403)
    assert.equal((await get(`${origin}/${token}/`)).status, 400)
    // the token opens the lookup, not the disk: unknown ids and malformed
    // segments never reach a file
    assert.equal((await get(`${origin}/${token}/dash/session-nope-0000-0000-0000-000000000000/rep-1/`)).status, 404)
    assert.equal((await get(`${origin}/${token}/dash/${SID}/rep-9/`)).status, 404)
    assert.equal((await get(`${origin}/${token}/dash/${SID}/rep-1/`)).status, 200)
    // one percent-encoded segment that decodes to a traversal: the resolver
    // sees the decoded path and fences it (the file exists outside the
    // report dir, so this is the fence, not a miss)
    const escape = await get(`${origin}/${token}/dash/${SID}/rep-1/%2e%2e%2f%2e%2e%2fsecret.txt`)
    assert.equal(escape.status, 403)
    assert.equal((await get(`${origin}/${token}/dash/${SID}/rep-1/%zz`)).status, 400)
    // read-only: no method other than GET/HEAD is answered
    const post = await fetch(`${origin}/${token}/dash/${SID}/rep-1/`, { method: 'POST', body: 'x' })
    assert.equal(post.status, 405)
    await post.text()
  } finally {
    await dash.close()
    await rm(ws, { recursive: true, force: true })
  }
})

test('dashorigin: start is idempotent, close frees the port, and both are restartable', async () => {
  const { ws, registry } = await fixture()
  const dash = createDashOrigin({ registry })
  try {
    const [a, b] = await Promise.all([dash.start(), dash.start()])
    assert.deepEqual(a, b, 'concurrent starts share one listen')
    const port = Number(new URL(a.origin).port)
    assert.equal((await get(`${a.origin}/${a.token}/dash/${SID}/rep-1/`)).status, 200)

    await dash.close()
    await assert.rejects(() => fetch(`http://127.0.0.1:${port}/`), 'the port is released')
    await dash.close() // idempotent

    const again = await dash.start()
    assert.equal(again.token, a.token, 'the token is per listener, not per start')
    assert.equal((await get(`${again.origin}/${again.token}/dash/${SID}/rep-1/`)).status, 200)
  } finally {
    await dash.close()
    await rm(ws, { recursive: true, force: true })
  }
})

test('dashorigin: a bind that cannot listen answers an error value and leaves nothing behind', async () => {
  // 203.0.113.0/24 is the documentation range: no local interface owns it
  const dash = createDashOrigin({ host: '203.0.113.1' })
  const first = await dash.start()
  assert.match(first.error ?? '', /failed to start/)
  assert.equal(first.origin, undefined)
  await dash.close()
  // the failed attempt is not memoized: a later start on a bindable host works
  const retry = createDashOrigin({ registry: { list: () => [] } })
  try {
    const ok = await retry.start()
    assert.match(ok.origin ?? '', /^http:\/\/127\.0\.0\.1:\d+$/)
  } finally {
    await retry.close()
  }
})

test('dashorigin: without a workspace registry the lookup reports the degraded shape, not a crash', async () => {
  const dash = createDashOrigin({})
  try {
    const { origin, token } = await dash.start()
    const r = await get(`${origin}/${token}/dash/${SID}/rep-1/`)
    assert.equal(r.status, 503)
    assert.match(r.text, /workspaceRegistry service unavailable/)
  } finally {
    await dash.close()
  }
})
