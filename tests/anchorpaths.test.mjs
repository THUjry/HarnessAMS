// anchorToolPath unit tests: a tool path argument against the caller's
// project — absolute passes through, relative joins the project root (an
// explicit project argument or the calling session's workspace), and no
// resolvable project yields null so the tool keeps its own resolution.
import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { anchorToolPath } from '../src/core/project.js'

const SID = 'session-anchor-aaaa-1111-2222-3333-444444444444'
const WS = path.join(path.sep === '\\' ? 'D:' + path.sep : '', 'proj', 'ws-anchor')
const registry = { list: () => [{ id: 'w1', path: WS, title: 'ws', sessionIds: [SID] }] }

test('anchorToolPath: absolute passes through, relative joins the project root', () => {
  const abs = path.join(path.sep === '\\' ? 'E:' + path.sep : '', 'elsewhere', 'x.scs')
  assert.equal(anchorToolPath(registry, SID, undefined, abs), abs)
  assert.equal(anchorToolPath(registry, SID, undefined, 'runs/b1'), path.join(WS, 'runs', 'b1'))
  assert.equal(anchorToolPath(registry, SID, undefined, 'a/../b'), path.join(WS, 'b'))
  // an explicit project argument anchors the same way as the session
  assert.equal(anchorToolPath(registry, null, WS, 'runs/b1'), path.join(WS, 'runs', 'b1'))
  // forward slashes ride through path.resolve on every platform
  assert.equal(anchorToolPath(registry, SID, undefined, 'runs/b1'), path.join(WS, 'runs', 'b1'))
})

test('anchorToolPath: null without a registry, a session or a resolvable project', () => {
  assert.equal(anchorToolPath(undefined, SID, undefined, 'runs/b1'), null)
  assert.equal(anchorToolPath({ list: () => [] }, SID, undefined, 'runs/b1'), null)
  assert.equal(anchorToolPath(registry, null, undefined, 'runs/b1'), null)
  assert.equal(anchorToolPath(registry, 'session-nobody', undefined, 'runs/b1'), null)
  assert.equal(anchorToolPath(registry, null, path.join(WS, 'not-registered'), 'runs/b1'), null)
})
