// Sidebar Dashboard origin: the plugin-owned HTTP listener the report iframe
// is served from. A report is arbitrary HTML, so its document is delivered
// under `Content-Security-Policy: sandbox allow-scripts` — an opaque origin
// whose scripts reach no cookie and no same-origin route. The browser labels
// every request such a document makes `Sec-Fetch-Site: cross-site`, and the
// DSH web server's request-source fence rejects that label before any route
// policy applies — so on the DSH origin a sandboxed report can never load its
// data/*.js, plotly or images. This listener therefore sits OUTSIDE the web
// server: the web server's own bind address, a port chosen by the OS, and a
// per-process random token leading the path of every report URL. The token is
// the fence — it is handed only to the plugin's own client (GET
// /api/dash-base, behind the web server's cookie auth), so report content is
// unreachable without it. The packaged assets keep their absolute
// /harnessams/assets/<name> path here as well (token-less: public library
// bytes behind the whitelist), because that is the path the generated report
// HEAD references wherever it is served from.
// Cookies are not port-scoped: a same-site navigation from the shell carries
// the host's dsh-auth-* cookies to this port too. The listener ignores them
// and never logs request headers. File resolution is the Dashboard's own
// (resolveReportFile: the report's directory is the boundary, realpath-checked).
// (covered by tests/dashorigin.test.mjs — the listener; tests/dashboard.test.mjs — the /api/dash-base handout)
import http from 'node:http'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import fsp from 'node:fs/promises'
import { mimeFor, resolveReportFile } from './dashboard.js'
import { serveAsset } from './assets.js'

const ASSET_PREFIX = '/harnessams/assets/'

function plain(res, code, text) {
  res.writeHead(code, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
    'Cache-Control': 'no-store',
  })
  res.end(text)
}

function tokenMatches(given, token) {
  const a = Buffer.from(String(given ?? ''))
  const b = Buffer.from(token)
  return a.length === b.length && timingSafeEqual(a, b)
}

// An IPv6 literal needs brackets to be a URL host; an IPv4 one passes as is.
function urlHost(host) {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host
}

// createDashOrigin({ registry, host, token }) -> { start, close, token }.
// start() is idempotent (concurrent callers share one listen) and answers
// { origin, token } or { error } — never throws; close() is idempotent and
// leaves the origin restartable. `registry` is the workspace registry the
// report lookups resolve through; `host` is the web server's bind address.
export function createDashOrigin({ registry, host = '127.0.0.1', token = randomBytes(24).toString('base64url') } = {}) {
  let server = null
  let ready = null

  async function onRequest(req, res) {
    let url
    try { url = new URL(req.url ?? '/', 'http://dash.invalid') } catch { plain(res, 400, 'malformed request url'); return }
    if (req.method !== 'GET' && req.method !== 'HEAD') { plain(res, 405, 'GET/HEAD only'); return }
    if (url.pathname.startsWith(ASSET_PREFIX)) { serveAsset(req, res, url.pathname.slice(ASSET_PREFIX.length)); return }
    // /<token>/dash/<sessionId>/<reportId>/<rel…> (empty rel = the document)
    const segs = url.pathname.split('/')
    if (!tokenMatches(segs[1], token)) { plain(res, 403, 'forbidden'); return }
    const decoded = segs.slice(2).map((s) => {
      try { return decodeURIComponent(s) } catch { return null }
    })
    if (decoded[0] !== 'dash' || decoded.length < 3 || !decoded[1] || !decoded[2] || decoded.some((s) => s === null)) {
      plain(res, 400, 'bad report route (expected /<token>/dash/<sessionId>/<reportId>/<rel…>)')
      return
    }
    const hit = await resolveReportFile(registry, decoded[1], decoded[2], decoded.slice(3).join('/'))
    if (hit.error) { plain(res, hit.code ?? 404, hit.error); return }
    // read first, then size the response from the buffer: a stat-then-read race
    // against an in-place rewrite would send a wrong Content-Length
    const buf = await fsp.readFile(hit.abs).catch(() => null)
    if (!buf) { plain(res, 404, 'not found'); return }
    const headers = {
      'Content-Type': mimeFor(hit.abs),
      'Content-Length': buf.length,
      // the document is re-rendered on every run and the client reloads with
      // a nonce; nothing here is worth a stale copy
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Cross-Origin-Resource-Policy': 'cross-origin',
    }
    // The opaque origin is the point of this listener: a report's scripts
    // must never run with the DSH origin (its cookie-authenticated write
    // routes). Data scripts and images are not documents — the header would
    // be meaningless there.
    if (/\.html?$/i.test(hit.abs)) headers['Content-Security-Policy'] = 'sandbox allow-scripts'
    res.writeHead(200, headers)
    res.end(req.method === 'HEAD' ? undefined : buf)
  }

  async function start() {
    if (ready) return ready
    ready = (async () => {
      const srv = http.createServer((req, res) => {
        void onRequest(req, res).catch(() => { try { plain(res, 500, 'internal error') } catch { /* already responded */ } })
      })
      server = srv
      try {
        await new Promise((resolve, reject) => {
          srv.once('error', reject)
          srv.listen(0, host, () => { srv.off('error', reject); resolve() })
        })
      } catch (e) {
        server = null
        ready = null
        try { srv.close() } catch { /* never bound */ }
        return { error: `report viewer listener failed to start on ${host}: ${String(e?.message ?? e)}` }
      }
      // post-bind socket errors must stay value-shaped: an unlistened 'error'
      // event would take the whole host down
      srv.on('error', () => {})
      const { port } = srv.address()
      return { origin: `http://${urlHost(host)}:${port}`, token }
    })()
    return ready
  }

  async function close() {
    const srv = server
    server = null
    ready = null
    if (!srv) return
    srv.closeAllConnections?.()
    await new Promise((resolve) => { srv.close(() => resolve()) })
  }

  return { start, close, token }
}
