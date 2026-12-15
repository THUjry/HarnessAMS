// The plugin-global config (~/.dsh/harnessams.json) timing / progress_remote
// sections and the capacity limits table. Run: bare `node --test` from the
// repo root.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { testsWorkspace } from './helpers.mjs'
import {
  readGlobalStore, readTimingConfig, readTimingConfigSync, readProgressRemoteConfig,
  readProgressRemoteConfigSync, setFreshSec, setTimingConfig, setProgressRemoteConfig,
  readStoredConfig, DEFAULT_FRESH_SEC, DEFAULT_TIMING, DEFAULT_PROGRESS_REMOTE,
} from '../src/core/globalstore.js'
import { loadBatchTimingSync } from '../src/tools/batch.js'
import { toolDefinitions } from '../src/index.js'
import limits from '../src/limits.js'

const storeFile = path.join(testsWorkspace(), `hams-globalconfig-${process.pid}.json`)
process.env.HARNESSAMS_GLOBAL_STORE = storeFile

function writeStore(value) {
  fs.writeFileSync(storeFile, JSON.stringify(value), 'utf8')
}

test('global config: missing file yields the timing and progress defaults', async () => {
  fs.rmSync(storeFile, { force: true })
  assert.deepEqual(await readTimingConfig(), DEFAULT_TIMING)
  assert.deepEqual(readTimingConfigSync(), DEFAULT_TIMING)
  assert.deepEqual(await readProgressRemoteConfig(), DEFAULT_PROGRESS_REMOTE)
  assert.deepEqual(readProgressRemoteConfigSync(), DEFAULT_PROGRESS_REMOTE)
})

test('global config: per-key overrides win, invalid keys fall back to their own default', async () => {
  writeStore({
    timing: { poll_gap_sec: 2, watch_cap_sec: 300, tool_timeout_sec: 0, bridge_gap_sec: 'bad' },
    progress_remote: { cache_ttl_sec: 9, cache_max: 8.5, poll_timeout_sec: -1 },
  })
  const timing = await readTimingConfig()
  assert.equal(timing.poll_gap_sec, 2)
  assert.equal(timing.watch_cap_sec, 300)
  assert.equal(timing.tool_timeout_sec, DEFAULT_TIMING.tool_timeout_sec)
  assert.equal(timing.bridge_gap_sec, DEFAULT_TIMING.bridge_gap_sec)
  assert.equal(readTimingConfigSync().watch_cap_sec, 300)
  const progress = await readProgressRemoteConfig()
  assert.equal(progress.cache_ttl_sec, 9)
  assert.equal(progress.cache_max, DEFAULT_PROGRESS_REMOTE.cache_max)
  assert.equal(progress.poll_timeout_sec, DEFAULT_PROGRESS_REMOTE.poll_timeout_sec)
  assert.equal(readProgressRemoteConfigSync().cache_ttl_sec, 9)
})

test('global config: a read-modify-write keeps the timing sections', async () => {
  writeStore({
    display: { selfcheck_fresh_sec: 1800 },
    timing: { poll_gap_sec: 2, watch_cap_sec: 300 },
    progress_remote: { cache_ttl_sec: 9 },
  })
  const r = await setFreshSec(2700)
  assert.ok(r.ok, r.error)
  const raw = JSON.parse(fs.readFileSync(storeFile, 'utf8'))
  assert.equal(raw.display.selfcheck_fresh_sec, 2700)
  assert.equal(raw.timing.poll_gap_sec, 2)
  assert.equal(raw.timing.watch_cap_sec, 300)
  assert.equal(raw.progress_remote.cache_ttl_sec, 9)
  const store = await readGlobalStore()
  assert.equal(store.timing.watch_cap_sec, 300)
})

test('global config: setting one key writes only that key, null clears it', async () => {
  writeStore({})
  assert.deepEqual(await readStoredConfig(), { selfcheck_fresh_sec: null, timing: {}, progress_remote: {} })
  assert.ok((await setTimingConfig({ poll_gap_sec: 12 })).ok)
  let raw = JSON.parse(fs.readFileSync(storeFile, 'utf8'))
  assert.deepEqual(raw.timing, { poll_gap_sec: 12 })
  assert.equal(raw.progress_remote, undefined)
  assert.equal(raw.display, undefined)
  assert.ok((await setProgressRemoteConfig({ cache_max: 128, poll_timeout_sec: 15 })).ok)
  raw = JSON.parse(fs.readFileSync(storeFile, 'utf8'))
  assert.deepEqual(raw.timing, { poll_gap_sec: 12 })
  assert.deepEqual(raw.progress_remote, { cache_max: 128, poll_timeout_sec: 15 })
  assert.ok((await setFreshSec(1800)).ok)
  raw = JSON.parse(fs.readFileSync(storeFile, 'utf8'))
  assert.deepEqual(raw.display, { selfcheck_fresh_sec: 1800 })
  assert.deepEqual(await readStoredConfig(), {
    selfcheck_fresh_sec: 1800, timing: { poll_gap_sec: 12 },
    progress_remote: { cache_max: 128, poll_timeout_sec: 15 },
  })
  assert.ok((await setTimingConfig({ poll_gap_sec: null })).ok)
  assert.ok((await setFreshSec(null)).ok)
  raw = JSON.parse(fs.readFileSync(storeFile, 'utf8'))
  assert.equal(raw.timing, undefined)
  assert.equal(raw.display, undefined)
  assert.equal((await readGlobalStore()).display.selfcheck_fresh_sec, DEFAULT_FRESH_SEC)
  assert.equal((await setTimingConfig({ nope: 1 })).error.includes('unknown timing key'), true)
  assert.ok((await setProgressRemoteConfig({ cache_max: 1.5 })).error)
  assert.ok((await setTimingConfig({ poll_gap_sec: 0 })).error)
})

test('global config: the batch tool descriptions follow the timing section', () => {
  writeStore({ timing: { watch_cap_sec: 300, poll_turn_budget_sec: 60, wait_sec_cap_sec: 90 } })
  try {
    loadBatchTimingSync()
    const poll = toolDefinitions().find((t) => t.name === 'batch_poll')
    assert.match(poll.description, /300 s window/)
    assert.match(poll.description, /60 s old/)
    assert.match(poll.parameters.wait_sec.description, /cap 90/)
    assert.match(poll.parameters.force_wait.description, /60 s poll budget/)
  } finally {
    writeStore({})
    loadBatchTimingSync()
  }
})

test('limits: the capacity table carries the expanded positive-integer defaults', () => {
  for (const [k, v] of Object.entries(limits)) {
    assert.ok(Number.isInteger(v) && v > 0, `${k} must be a positive integer`)
  }
  assert.equal(limits.max_name, 400)
  assert.equal(limits.max_reports, 100)
  assert.equal(limits.max_session_entries, 1000)
  assert.equal(limits.max_entries, 1000)
  assert.equal(limits.store_max, 256)
  assert.equal(limits.oversize_lines, 200)
  assert.equal(limits.max_walk, 128)
})
