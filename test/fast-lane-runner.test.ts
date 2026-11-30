import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {afterEach, describe, expect, test} from 'bun:test'

/**
 * The fast-lane runner is a Python script; these tests run it for real (--once) against a stub
 * /inbox server and a fake droid command, asserting the polling contract end to end.
 */

const RUNNER = join(import.meta.dir, '..', 'runner', 'fast-lane-runner.py')
// Fake stand-ins for Nazar's user id and the #crucible-work channel id (000TEST shape: the secret scan
// keeps real ids out of tracked files, and only 000TEST-shaped fakes are allowed).
const NAZAR = 'U000TESTNAZAR'
const CHANNEL = 'C000TESTFASTLANE'
const TOKEN = 'fast-lane-test-token'

const envelope = (user: string, ts: string) => ({
  source: 'crucible-bridge',
  kind: 'top',
  ws: 'root',
  channel: CHANNEL,
  ts,
  thread_ts: ts,
  user,
  user_name: 'someone',
  text: 'hello',
})
const inboxId = (ms: number, ts: string) => `${ms}:${CHANNEL}:${ts}`
const entry = (ms: number, user: string) => {
  const ts = `${String(ms).slice(0, 10)}.000100`
  return {id: inboxId(ms, ts), envelope: envelope(user, ts)}
}

// The fake droid counts concurrent runs under a lock, so the two-slot semaphore is observable.
const FAKE_DROID = `
import fcntl, json, os, re, sys, time
state = os.environ['FAKE_DROID_STATE']
lock = open(os.path.join(state, 'lock'), 'w')
fcntl.flock(lock, fcntl.LOCK_EX)
data = {'cur': 0, 'max': 0, 'runs': 0}
if os.path.exists(os.path.join(state, 'counter.json')):
    data = json.load(open(os.path.join(state, 'counter.json')))
data['cur'] += 1
data['max'] = max(data['max'], data['cur'])
data['runs'] += 1
json.dump(data, open(os.path.join(state, 'counter.json'), 'w'))
fcntl.flock(lock, fcntl.LOCK_UN)
path = re.search(r'\\S*fastlane-\\S+\\.json', sys.argv[-1]).group(0)
with open(os.path.join(state, 'envelopes.jsonl'), 'a') as fh:
    fh.write(open(path).read().strip() + '\\n')
time.sleep(float(os.environ.get('FAKE_DROID_SLEEP', '0.3')))
fcntl.flock(lock, fcntl.LOCK_EX)
data = json.load(open(os.path.join(state, 'counter.json')))
data['cur'] -= 1
json.dump(data, open(os.path.join(state, 'counter.json'), 'w'))
fcntl.flock(lock, fcntl.LOCK_UN)
`

type Request = {method: string; path: string; auth: string | null; body: string}

describe('fast-lane runner', () => {
  let dir: string
  let server: ReturnType<typeof Bun.serve>
  let requests: Request[]

  const setup = (entries: unknown[], env: Record<string, string> = {}) => {
    dir = mkdtempSync(join(tmpdir(), 'fast-lane-test-'))
    requests = []
    server = Bun.serve({
      port: 0,
      fetch: async (req) => {
        const url = new URL(req.url)
        requests.push({
          method: req.method,
          path: url.pathname + url.search,
          auth: req.headers.get('authorization'),
          body: req.method === 'POST' ? await req.text() : '',
        })
        if (url.pathname === '/inbox' && req.method === 'GET') return Response.json({ok: true, entries})
        if (url.pathname === '/inbox/ack' && req.method === 'POST') return Response.json({ok: true})
        return new Response('not found', {status: 404})
      },
    })
    const state = join(dir, 'state')
    const droidState = join(dir, 'droid')
    mkdirSync(state, {recursive: true})
    mkdirSync(droidState, {recursive: true})
    writeFileSync(
      join(dir, 'bridge.json'),
      JSON.stringify({url: `http://127.0.0.1:${server.port}`, token: TOKEN, channel: CHANNEL, nazar: NAZAR}),
    )
    const fakeDroid = join(dir, 'fake-droid.py')
    writeFileSync(fakeDroid, FAKE_DROID)
    return {
      state,
      droidState,
      env: {
        ...process.env,
        FAST_LANE_STATE_DIR: state,
        FAST_LANE_BRIDGE_JSON: join(dir, 'bridge.json'),
        FAST_LANE_TMP_DIR: join(dir, 'tmp'),
        FAST_LANE_DROID_CMD: `/usr/bin/python3 ${fakeDroid}`,
        FAST_LANE_TIMEOUT_CMD: '',
        FAKE_DROID_STATE: droidState,
        ...env,
      } as Record<string, string>,
    }
  }

  const runOnce = async (env: Record<string, string>) => {
    mkdirSync(env.FAST_LANE_TMP_DIR as string, {recursive: true})
    // Async spawn: a synchronous spawn would block the event loop and starve the stub server.
    const proc = Bun.spawn(['/usr/bin/python3', RUNNER, '--once'], {env, stdout: 'pipe', stderr: 'pipe'})
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    expect(stderr).toBe('')
    expect(exitCode).toBe(0)
    return stdout
  }

  afterEach(() => {
    server.stop(true)
    rmSync(dir, {recursive: true, force: true})
  })

  test('polls with the bearer token, runs Nazar entries, acks everything, advances the cursor', async () => {
    const entries = [entry(1764092400000, 'U000TESTSOMEONE'), entry(1764092401000, NAZAR), entry(1764092402000, NAZAR)]
    const {env, state, droidState} = setup(entries)
    await runOnce(env)

    const get = requests.find((r) => r.method === 'GET')
    expect(get?.path).toBe('/inbox')
    expect(get?.auth).toBe(`Bearer ${TOKEN}`)
    const acks = requests.filter((r) => r.method === 'POST').map((r) => JSON.parse(r.body).id)
    expect(acks).toEqual(entries.map((e) => e.id))
    expect(requests.filter((r) => r.method === 'POST').every((r) => r.auth === `Bearer ${TOKEN}`)).toBe(true)

    // Only the two Nazar entries became runs; the other was acked without a droid exec.
    const counter = JSON.parse(readFileSync(join(droidState, 'counter.json'), 'utf8'))
    expect(counter.runs).toBe(2)
    const envelopes = readFileSync(join(droidState, 'envelopes.jsonl'), 'utf8').trim().split('\n')
    expect(envelopes.map((line) => JSON.parse(line).user)).toEqual([NAZAR, NAZAR])

    // The cursor sits on the last entry, so the next poll asks only for what is newer.
    expect(readFileSync(join(state, 'cursor'), 'utf8').trim()).toBe(entries[2]?.id ?? '')
    const runs = readFileSync(join(state, 'runs.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
    expect(runs.map((run) => run.outcome)).toEqual(['done', 'done'])
    expect(runs.every((run) => run.wait_s >= 0 && run.duration_s > 0)).toBe(true)
  })

  test('never exceeds two concurrent droid exec runs', async () => {
    const entries = [
      entry(1764092400000, NAZAR),
      entry(1764092401000, NAZAR),
      entry(1764092402000, NAZAR),
      entry(1764092403000, NAZAR),
      entry(1764092404000, NAZAR),
    ]
    const {env, droidState} = setup(entries, {FAKE_DROID_SLEEP: '0.4'})
    await runOnce(env)
    const counter = JSON.parse(readFileSync(join(droidState, 'counter.json'), 'utf8'))
    expect(counter.runs).toBe(5)
    expect(counter.max).toBeLessThanOrEqual(2)
  })

  test('resumes after the stored cursor', async () => {
    const {env, state} = setup([])
    writeFileSync(join(state, 'cursor'), `1764092400000:${CHANNEL}:1764092400.000100\n`)
    await runOnce(env)
    expect(requests[0]?.path).toBe(`/inbox?since=1764092400000:${CHANNEL}:1764092400.000100`)
  })

  test('the STOP file idles the runner without touching the inbox', async () => {
    const {env, state} = setup([entry(1764092400000, NAZAR)])
    writeFileSync(join(state, 'STOP'), '')
    await runOnce(env)
    expect(requests).toHaveLength(0)
    expect(existsSync(join(state, 'cursor'))).toBe(false)
  })

  test('an acked duplicate (envelope file already exists) spawns no second run', async () => {
    const first = entry(1764092400000, NAZAR)
    const {env, droidState} = setup([first, first])
    await runOnce(env)
    const counter = JSON.parse(readFileSync(join(droidState, 'counter.json'), 'utf8'))
    expect(counter.runs).toBe(1)
    expect(requests.filter((r) => r.method === 'POST')).toHaveLength(2)
  })
})
