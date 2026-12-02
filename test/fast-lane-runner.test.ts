import {execSync} from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import {homedir, tmpdir} from 'node:os'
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
// A minute before the suite started: a finished run's picked-up ack is sent only for a recent message.
const RECENT_MS = Math.floor(Date.now() / 1000) * 1000 - 60_000
const recent = (offsetS: number, user = NAZAR) => entry(RECENT_MS + offsetS * 1000, user)

/** The run.json a live run leaves in its slot; the stamp ties the pid to this boot's process. */
const runFile = (pid: number, waitS: number, stamp?: string) =>
  JSON.stringify({
    pid,
    stamp: stamp ?? execSync(`ps -o lstart= -p ${pid}`).toString().trim(),
    started_at: Date.now() / 1000 - 3,
    wait_s: waitS,
  })

// The output of a droid exec that hit the account's usage limit (2026-12-01, exec.log).
const LIMIT_ERROR =
  "Error during droid execution: 402 You've reached your 5-hour standard usage limit (resets in 0h 0min) and your Extra Usage balance is empty.\nSwitch to Droid Core to continue."

// The fake droid counts concurrent runs under a lock, so the two-slot semaphore is observable.
const FAKE_DROID = `
import fcntl, json, os, re, sys, time
LIMIT_ERROR = ${JSON.stringify(LIMIT_ERROR)}
state = os.environ['FAKE_DROID_STATE']
# droid exec --list-tools, in the real layout: a category line, then one bullet per tool.
if '--list-tools' in sys.argv:
    time.sleep(float(os.environ.get('FAKE_LIST_TOOLS_SLEEP', '0')))
    print('Available tools for Fake\\nAutonomy: auto high\\n\\nRead\\n  \\u2022 Read - status: allowed')
    print('  \\u2022 Grep - status: allowed\\n  \\u2022 FetchUrl (Web Fetch) - status: allowed\\n\\nExecute')
    print('  \\u2022 Execute - status: allowed\\n  \\u2022 Script - status: allowed\\n  \\u2022 ToolSearch - status: allowed')
    sys.exit(int(os.environ.get('FAKE_LIST_TOOLS_RC', '0')))
with open(os.path.join(state, 'argv.jsonl'), 'a') as fh:
    fh.write(json.dumps(sys.argv[1:-1]) + '\\n')
if '--settings' in sys.argv:
    settings_path = sys.argv[sys.argv.index('--settings') + 1]
    with open(os.path.join(state, 'settings.jsonl'), 'a') as fh:
        fh.write(open(settings_path).read().strip() + '\\n')
    with open(os.path.join(state, 'settings-dir.jsonl'), 'a') as fh:
        run_dir = os.path.dirname(settings_path)
        fh.write(json.dumps({'name': os.path.basename(run_dir), 'mode': os.stat(run_dir).st_mode & 0o777}) + '\\n')
lock = open(os.path.join(state, 'lock'), 'w')
fcntl.flock(lock, fcntl.LOCK_EX)
data = {'cur': 0, 'max': 0, 'runs': 0}
if os.path.exists(os.path.join(state, 'counter.json')):
    data = json.load(open(os.path.join(state, 'counter.json')))
data['cur'] += 1
data['max'] = max(data['max'], data['cur'])
data['runs'] += 1
run_number = data['runs']
json.dump(data, open(os.path.join(state, 'counter.json'), 'w'))
fcntl.flock(lock, fcntl.LOCK_UN)
path = re.search(r'\\S*fastlane-\\S+\\.json', sys.argv[-1]).group(0)
with open(os.path.join(state, 'envelopes.jsonl'), 'a') as fh:
    fh.write(open(path).read().strip() + '\\n')
with open(os.path.join(state, 'prompts.jsonl'), 'a') as fh:
    fh.write(json.dumps(sys.argv[-1]) + '\\n')
json.dump(
    {
        'auth': os.environ.get('FAST_LANE_TEST_AUTH'),
        'quoted': os.environ.get('FAST_LANE_TEST_QUOTED'),
        'rejected': os.environ.get('FAST_LANE_TEST_REJECTED'),
    },
    open(os.path.join(state, 'child-env.json'), 'w'),
)
time.sleep(float(os.environ.get('FAKE_DROID_SLEEP', '0.3')))
fcntl.flock(lock, fcntl.LOCK_EX)
data = json.load(open(os.path.join(state, 'counter.json')))
data['cur'] -= 1
json.dump(data, open(os.path.join(state, 'counter.json'), 'w'))
fcntl.flock(lock, fcntl.LOCK_UN)
# The first FAKE_DROID_FAILED_RUNS runs fail the way droid exec does, with FAKE_DROID_ERROR as the output.
if run_number <= int(os.environ.get('FAKE_DROID_FAILED_RUNS', '0')):
    print(os.environ.get('FAKE_DROID_ERROR', LIMIT_ERROR))
    sys.exit(1)
print('Answered in the thread.')
print(os.environ.get('FAKE_DROID_RESULT', 'FAST_LANE_RESULT {"reply_ts": "1796000000.000200", "summary": "answered"}'))
`

// Root's forward.py and report-problem.sh stand-ins: they record their arguments.
const FAKE_FORWARD = `
import json, os, sys, time
state = os.environ['FAKE_DROID_STATE']
time.sleep(float(os.environ.get('FAKE_FORWARD_SLEEP', '0')))
envelope = json.load(open(sys.argv[1]))
with open(os.path.join(state, 'forwards.jsonl'), 'a') as fh:
    fh.write(json.dumps({'ts': envelope['ts'], 'reply_ts': sys.argv[2], 'summary': ' '.join(sys.argv[3:])}) + '\\n')
status = os.environ.get('FAKE_FORWARD_STATUS', '200')
print(envelope['ws'], status)
sys.exit(0 if status == '200' else 1)
`
const FAKE_REPORT = `
import json, os, sys
with open(os.path.join(os.environ['FAKE_DROID_STATE'], 'reports.jsonl'), 'a') as fh:
    fh.write(json.dumps(sys.argv[1:]) + '\\n')
`

/** Runs Python against the runner loaded as module `m` (main() does not run) and returns its stdout. */
const pyEval = async (code: string) => {
  const script = [
    'import importlib.util, json',
    `spec = importlib.util.spec_from_file_location('flr', ${JSON.stringify(RUNNER)})`,
    'm = importlib.util.module_from_spec(spec)',
    'spec.loader.exec_module(m)',
    code,
  ].join('\n')
  const env: Record<string, string | undefined> = {...process.env, FAST_LANE_TIMEOUT_CMD: ''}
  delete env.FAST_LANE_DROID_CMD
  const proc = Bun.spawn(['/usr/bin/python3', '-c', script], {env, stdout: 'pipe', stderr: 'pipe'})
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  expect(stderr).toBe('')
  expect(exitCode).toBe(0)
  return stdout
}

type Request = {method: string; path: string; auth: string | null; ua: string | null; body: string}

describe('fast-lane runner', () => {
  let dir: string
  let server: ReturnType<typeof Bun.serve>
  let requests: Request[]
  let acksToFail: number
  let pickedUpAcksToFail: number
  let pickedUpAckStatus: number

  const setup = (entries: unknown[] | string, env: Record<string, string> = {}) => {
    dir = mkdtempSync(join(tmpdir(), 'fast-lane-test-'))
    requests = []
    acksToFail = 0
    pickedUpAcksToFail = 0
    pickedUpAckStatus = 500
    server = Bun.serve({
      port: 0,
      fetch: async (req) => {
        const url = new URL(req.url)
        requests.push({
          method: req.method,
          path: url.pathname + url.search,
          auth: req.headers.get('authorization'),
          ua: req.headers.get('user-agent'),
          body: req.method === 'POST' ? await req.text() : '',
        })
        if (url.pathname === '/inbox' && req.method === 'GET') {
          // A string is served verbatim: malformed-payload tests need invalid top-level JSON shapes.
          return typeof entries === 'string' ? new Response(entries) : Response.json({ok: true, entries})
        }
        if (url.pathname === '/inbox/ack' && req.method === 'POST') {
          const pickedUp = (JSON.parse(requests[requests.length - 1]?.body ?? '{}') as {picked_up?: boolean}).picked_up
          if (acksToFail > 0) {
            acksToFail -= 1
            return new Response('{}', {status: 500})
          }
          if (pickedUp === true && pickedUpAcksToFail > 0) {
            pickedUpAcksToFail -= 1
            return new Response('{}', {status: pickedUpAckStatus})
          }
          return Response.json({ok: true})
        }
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
    writeFileSync(join(dir, 'fake-forward.py'), FAKE_FORWARD)
    writeFileSync(join(dir, 'fake-report.py'), FAKE_REPORT)
    return {
      state,
      droidState,
      failAcks: (n: number) => {
        acksToFail = n
      },
      failPickedUpAcks: (n: number, status = 500) => {
        pickedUpAcksToFail = n
        pickedUpAckStatus = status
      },
      env: {
        ...process.env,
        FAST_LANE_STATE_DIR: state,
        FAST_LANE_BRIDGE_JSON: join(dir, 'bridge.json'),
        FAST_LANE_TMP_DIR: join(dir, 'tmp'),
        FAST_LANE_DROID_CMD: `/usr/bin/python3 ${fakeDroid}`,
        FAST_LANE_FORWARD_CMD: `/usr/bin/python3 ${join(dir, 'fake-forward.py')}`,
        FAST_LANE_REPORT_CMD: `/usr/bin/python3 ${join(dir, 'fake-report.py')}`,
        FAST_LANE_TIMEOUT_CMD: '',
        // Hermetic by default: a dev machine's real daemon.env must never leak into a fake droid.
        FAST_LANE_DAEMON_ENV: '',
        FAKE_DROID_STATE: droidState,
        ...env,
      } as Record<string, string>,
    }
  }

  const runOnceRaw = async (env: Record<string, string>) => {
    mkdirSync(env.FAST_LANE_TMP_DIR as string, {recursive: true})
    // Async spawn: a synchronous spawn would block the event loop and starve the stub server.
    const proc = Bun.spawn(['/usr/bin/python3', RUNNER, '--once'], {env, stdout: 'pipe', stderr: 'pipe'})
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    return {stdout, stderr, exitCode}
  }

  const runOnce = async (env: Record<string, string>) => {
    const {stdout, stderr, exitCode} = await runOnceRaw(env)
    expect(stderr).toBe('')
    expect(exitCode).toBe(0)
    return stdout
  }

  afterEach(() => {
    server.stop(true)
    rmSync(dir, {recursive: true, force: true})
  })

  test('polls with the bearer token, runs Nazar entries, acks everything, advances the cursor', async () => {
    const entries = [recent(0, 'U000TESTSOMEONE'), recent(1), recent(2)]
    const {env, state, droidState} = setup(entries)
    await runOnce(env)

    const get = requests.find((r) => r.method === 'GET')
    expect(get?.path).toBe('/inbox')
    expect(get?.auth).toBe(`Bearer ${TOKEN}`)
    const acks = requests.filter((r) => r.method === 'POST').map((r) => JSON.parse(r.body))
    // Every entry leaves the inbox with a plain ack; only the runs that finished cleanly are acked again as picked
    // up, so Tundish reacts on those alone, once the run is done.
    expect(acks.filter((body) => body.picked_up === undefined).map((body) => body.id)).toEqual(entries.map((e) => e.id))
    expect(
      acks
        .filter((body) => body.picked_up === true)
        .map((body) => body.id)
        .sort(),
    ).toEqual([entries[1]?.id, entries[2]?.id])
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

  test('every bridge call carries the runner user-agent (Cloudflare 403s the urllib default)', async () => {
    const {env} = setup([entry(1764092400000, NAZAR)])
    await runOnce(env)

    expect(requests.length).toBeGreaterThan(0)
    expect(requests.every((r) => r.ua === 'crucible-fast-lane-runner/1.0')).toBe(true)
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

  test('an acked duplicate (already handled) spawns no second run', async () => {
    const first = recent(0)
    const {env, droidState} = setup([first, first])
    await runOnce(env)
    const counter = JSON.parse(readFileSync(join(droidState, 'counter.json'), 'utf8'))
    expect(counter.runs).toBe(1)
    const acks = requests.filter((r) => r.method === 'POST').map((r) => JSON.parse(r.body))
    // The redelivery is a plain ack; the one picked-up ack follows the finished run.
    expect(acks.map((body) => body.picked_up)).toEqual([undefined, undefined, true])
  })

  test('a droid that cannot be spawned loses nothing: no ack, no cursor, no leftover file', async () => {
    const entries = [entry(1764092400000, NAZAR)]
    const {env, state} = setup(entries, {FAST_LANE_DROID_CMD: '/nonexistent/droid-binary'})
    const stdout = await runOnce(env)

    expect(stdout).toContain('could not start droid')
    expect(requests.filter((r) => r.method === 'POST')).toHaveLength(0)
    expect(existsSync(join(state, 'cursor'))).toBe(false)
    expect(readdirSync(env.FAST_LANE_TMP_DIR as string)).toEqual([])
    expect(readdirSync(join(state, 'active'))).toEqual([])
  })

  test('a stale pre-existing envelope file is replaced, never treated as a live run', async () => {
    const first = entry(1764092400000, NAZAR)
    const {env, droidState} = setup([first])
    mkdirSync(env.FAST_LANE_TMP_DIR as string, {recursive: true})
    writeFileSync(join(env.FAST_LANE_TMP_DIR as string, `fastlane-${first.envelope.ts}.json`), '{"stale": true}')

    await runOnce(env)

    expect(JSON.parse(readFileSync(join(droidState, 'counter.json'), 'utf8')).runs).toBe(1)
    const seen = readFileSync(join(droidState, 'envelopes.jsonl'), 'utf8').trim().split('\n')
    expect(JSON.parse(seen[0] ?? '').user).toBe(NAZAR)
  })

  test('a redelivery after a crash between spawn and ack is acked from the handled marker, never re-run', async () => {
    const first = recent(0)
    const {env, state, droidState, failAcks} = setup([first])
    failAcks(1) // the crash window: the run is live but the ack fails, so the entry comes back
    await runOnce(env)
    expect(JSON.parse(readFileSync(join(droidState, 'counter.json'), 'utf8')).runs).toBe(1)
    expect(existsSync(join(state, 'cursor'))).toBe(false)

    await runOnce(env) // the redelivery: the marker says the envelope was handled
    expect(JSON.parse(readFileSync(join(droidState, 'counter.json'), 'utf8')).runs).toBe(1)
    expect(readFileSync(join(state, 'cursor'), 'utf8').trim()).toBe(first.id)
    // The finished run's picked-up ack marks the message even though the start ack failed.
    const acks = requests.filter((r) => r.method === 'POST').map((r) => JSON.parse(r.body))
    expect(acks.map((body) => body.picked_up)).toEqual([undefined, true, undefined])
  })

  const malformed: [string, unknown][] = [
    ['a traversal id', {...entry(1764092400000, NAZAR), id: '../../../etc/passwd'}],
    ['an absolute id', {...entry(1764092400000, NAZAR), id: '/tmp/evil'}],
    [
      'a malformed envelope timestamp',
      {...entry(1764092400000, NAZAR), envelope: {...entry(1764092400000, NAZAR).envelope, ts: 'not-a-ts'}},
    ],
    [
      'a wrong source',
      {...entry(1764092400000, NAZAR), envelope: {...entry(1764092400000, NAZAR).envelope, source: 'evil'}},
    ],
  ]
  test.each(malformed)('a batch with %s is rejected without side effects', async (_name, bad) => {
    const {env, state, droidState} = setup([bad])
    const stdout = await runOnce(env)

    expect(stdout).toContain('malformed inbox batch')
    expect(requests.filter((r) => r.method === 'POST')).toHaveLength(0)
    expect(existsSync(join(state, 'cursor'))).toBe(false)
    expect(existsSync(join(droidState, 'counter.json'))).toBe(false)
    expect(readdirSync(join(state, 'active'))).toEqual([])
  })

  test('the cursor covers only a contiguous acked prefix: a failed ack stops the batch', async () => {
    const entries = [entry(1764092400000, 'U000TESTSOMEONE'), entry(1764092401000, NAZAR)]
    const {env, state, droidState, failAcks} = setup(entries)
    failAcks(1) // the first entry's ack fails; the second entry must not be processed behind it
    await runOnce(env)

    expect(requests.filter((r) => r.method === 'POST')).toHaveLength(1)
    expect(existsSync(join(state, 'cursor'))).toBe(false)
    expect(existsSync(join(droidState, 'counter.json'))).toBe(false)
  })

  test('a missing GNU timeout refuses to start rather than run unbounded', async () => {
    const {env} = setup([entry(1764092400000, NAZAR)], {FAST_LANE_TIMEOUT_CMD: '/nonexistent/timeout'})
    const {stdout, exitCode} = await runOnceRaw(env)

    expect(exitCode).toBe(1)
    expect(stdout).toContain('/nonexistent/timeout not found')
    expect(requests).toHaveLength(0)
  })

  test('the default droid command is tilde-free and the plist sets PATH for launchd', async () => {
    const script = [
      'import importlib.util, json',
      `spec = importlib.util.spec_from_file_location('flr', ${JSON.stringify(RUNNER)})`,
      'm = importlib.util.module_from_spec(spec)',
      'spec.loader.exec_module(m)',
      'print(json.dumps(m.droid_command("PROMPT")))',
    ].join('\n')
    const env: Record<string, string | undefined> = {...process.env, FAST_LANE_TIMEOUT_CMD: ''}
    delete env.FAST_LANE_DROID_CMD
    const proc = Bun.spawn(['/usr/bin/python3', '-c', script], {env, stdout: 'pipe', stderr: 'pipe'})
    const [stdout, , exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    expect(exitCode).toBe(0)
    const cmd = JSON.parse(stdout) as string[]
    expect(cmd.some((token) => token.includes('~'))).toBe(false)
    expect(cmd[cmd.length - 1]).toBe('PROMPT')
    // No autonomy flag: the guard hook approves the one Slack reply, and nothing else is auto-approved.
    expect(cmd.some((token) => token.startsWith('--auto'))).toBe(false)
    // The per-run guard settings and tool removal go before the prompt.
    const restricted = JSON.parse(
      await pyEval('print(json.dumps(m.droid_command("PROMPT", None, ("Execute", "FetchUrl"), "/s.json")))'),
    )
    expect(restricted.slice(-5)).toEqual(['--settings', '/s.json', '--remove-tools', 'Execute,FetchUrl', 'PROMPT'])

    const plist = readFileSync(
      join(import.meta.dir, '..', 'runner', 'com.crucible.fast-lane-runner.daemon.plist'),
      'utf8',
    )
    expect(plist).toContain('<key>PATH</key>')
    // A daemon, not an agent: the smith account has no GUI session, so it must run as smith via UserName.
    expect(plist).toMatch(/<key>UserName<\/key>\s*<string>smith<\/string>/)
    expect(plist).toMatch(/<key>GroupName<\/key>\s*<string>staff<\/string>/)
  })

  test('the run prompt posts no acknowledgment: Tundish marks the pickup, the droid only answers questions', async () => {
    const script = [
      'import importlib.util, json',
      `spec = importlib.util.spec_from_file_location('flr', ${JSON.stringify(RUNNER)})`,
      'm = importlib.util.module_from_spec(spec)',
      'spec.loader.exec_module(m)',
      'print(json.dumps(m.PROMPT.format(file="/tmp/fastlane-1.json", channel="C000TESTFASTLANE")))',
    ].join('\n')
    const proc = Bun.spawn(['/usr/bin/python3', '-c', script], {
      env: {...process.env, FAST_LANE_TIMEOUT_CMD: ''},
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const [stdout, , exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    expect(exitCode).toBe(0)
    const prompt = JSON.parse(stdout) as string
    expect(prompt).not.toContain('is on it')
    expect(prompt).toContain('never post an acknowledgment')
    expect(prompt).toContain('post nothing and decide nothing')
    // forward.py records "replied": false for "-", so the orchestrator knows nobody answered yet.
    expect(prompt).toContain('<answer ts, or - when you posted nothing>')
    // The runner forwards; the droid has no shell to run forward.py, gh or report-problem.sh with.
    expect(prompt).toContain('FAST_LANE_RESULT')
    expect(prompt).not.toContain('forward.py')
    expect(prompt).not.toContain('`gh`')
    expect(prompt).not.toContain('report-problem')
  })

  const TIMEOUT_BIN = [
    '/usr/bin/timeout',
    `${homedir()}/.local/opt/coreutils-9.12/bin/timeout`,
    '/opt/homebrew/bin/gtimeout',
  ].find((candidate) => existsSync(candidate))

  test.skipIf(TIMEOUT_BIN === undefined)(
    'a missing droid is caught before the spawn even with the timeout wrapper enabled',
    async () => {
      const {env} = setup([entry(1764092400000, NAZAR)], {
        FAST_LANE_TIMEOUT_CMD: TIMEOUT_BIN as string,
        FAST_LANE_DROID_CMD: '/nonexistent/droid-binary',
      })
      const stdout = await runOnce(env)

      expect(stdout).toContain('could not start droid')
      expect(requests.filter((r) => r.method === 'POST')).toHaveLength(0)
      expect(existsSync(join(env.FAST_LANE_STATE_DIR as string, 'cursor'))).toBe(false)
      expect(readdirSync(env.FAST_LANE_TMP_DIR as string)).toEqual([])
    },
  )

  test.skipIf(TIMEOUT_BIN === undefined)('a run that ignores TERM is killed within the grace', async () => {
    const {env, state} = setup([entry(1764092400000, NAZAR)], {
      FAST_LANE_TIMEOUT_CMD: TIMEOUT_BIN as string,
      FAST_LANE_TIMEOUT_S: '1',
      FAST_LANE_KILL_AFTER_S: '1',
    })
    const stubborn = join(dir, 'stubborn.py')
    writeFileSync(
      stubborn,
      [
        'import os, signal, sys, time',
        "if '--list-tools' in sys.argv:",
        "    print('  \\u2022 Read - status: allowed')",
        '    sys.exit(0)',
        'signal.signal(signal.SIGTERM, signal.SIG_IGN)',
        `open(${JSON.stringify(join(dir, 'stubborn.pid'))}, 'w').write(str(os.getpid()))`,
        'time.sleep(30)',
        '',
      ].join('\n'),
    )
    env.FAST_LANE_DROID_CMD = `/usr/bin/python3 ${stubborn}`
    await runOnce(env)

    const runs = readFileSync(join(state, 'runs.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
    // TERM at 1 s, KILL after a 1 s grace: far under the 31 s an unbound run would take.
    expect(runs.map((run) => run.outcome)).toEqual(['timeout'])
    expect(runs[0]?.duration_s).toBeLessThan(10)
    // Nothing the run started outlives it: the supervisor waits out the TERM, and reap kills the group.
    const pid = Number(readFileSync(join(dir, 'stubborn.pid'), 'utf8'))
    // Gone, or a zombie: killed, but its new parent has not reaped it yet (kill(pid, 0) still succeeds
    // on a zombie, and on Linux the orphan's reaper may be slow).
    const psState = () =>
      Bun.spawnSync(['ps', '-o', 'stat=', '-p', String(pid)])
        .stdout.toString()
        .trim()
    for (let i = 0; i < 20 && /^[^Z]/.test(psState()); i++) await Bun.sleep(100)
    expect(psState()).toMatch(/^(Z.*)?$/)
  })

  for (const [stage, slow] of [
    ['tool listing', {FAKE_LIST_TOOLS_SLEEP: '30'}],
    ['forward', {FAKE_FORWARD_SLEEP: '30'}],
  ] as const) {
    test.skipIf(TIMEOUT_BIN === undefined)(`a slow ${stage} is bounded by the same run timeout`, async () => {
      const {env, state, droidState} = setup([entry(1764092400000, NAZAR)], {
        FAST_LANE_TIMEOUT_CMD: TIMEOUT_BIN as string,
        FAST_LANE_TIMEOUT_S: '2',
        FAST_LANE_KILL_AFTER_S: '1',
        FAKE_DROID_SLEEP: '0',
        ...slow,
      })
      await runOnce(env)

      const runs = readFileSync(join(state, 'runs.jsonl'), 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
      expect(runs.map((run) => run.outcome)).toEqual(['timeout'])
      expect(runs[0]?.duration_s).toBeLessThan(10)
      expect(existsSync(join(droidState, 'forwards.jsonl'))).toBe(false)
      expect(requests.filter((r) => r.method === 'POST' && r.body.includes('picked_up'))).toEqual([])
    })
  }

  test('a restart adopts surviving runs and never exceeds the slots', async () => {
    const entries = [entry(1764092400000, NAZAR), entry(1764092401000, NAZAR), entry(1764092402000, NAZAR)]
    const {env, droidState} = setup(entries)
    // A survivor of a previous runner: a live pid (this test process) holding one of the two slots.
    const survivor = join(
      env.FAST_LANE_STATE_DIR as string,
      'active',
      '1764092399000:C000TESTFASTLANE:1764092399.000100',
    )
    mkdirSync(survivor, {recursive: true})
    writeFileSync(join(survivor, 'run.json'), runFile(process.pid, 2.5))

    const stdout = await runOnce(env)

    expect(stdout).toContain('adopted run')
    const counter = JSON.parse(readFileSync(join(droidState, 'counter.json'), 'utf8'))
    // All three run, but the adopted survivor holds one slot: never two new runs at once.
    expect(counter.runs).toBe(3)
    expect(counter.max).toBe(1)
  })

  test('STOP interrupts a wait for a run slot: the staged entry never spawns', async () => {
    const entries = [entry(1764092400000, NAZAR), entry(1764092401000, NAZAR), entry(1764092402000, NAZAR)]
    const {env, state, droidState} = setup(entries, {FAST_LANE_SLOTS: '1', FAKE_DROID_SLEEP: '1.5'})
    const pending = runOnceRaw(env)
    const markerPath = join(state, 'handled', `${CHANNEL}-${entries[0]?.envelope.ts}`)
    for (let waited = 0; waited < 100 && !existsSync(markerPath); waited += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    writeFileSync(join(state, 'STOP'), '')
    const {exitCode} = await pending

    expect(exitCode).toBe(0)
    expect(JSON.parse(readFileSync(join(droidState, 'counter.json'), 'utf8')).runs).toBe(1)
    expect(requests.filter((r) => r.method === 'POST')).toHaveLength(1)
  })

  test('an adopted run restores its handled marker, so the redelivery is acked, never re-run', async () => {
    const adopted = entry(1764092400000, NAZAR)
    const {env, state, droidState} = setup([adopted])
    // The survivor: a live pid in the slot, but the crash took the handled marker with it.
    const slot = join(state, 'active', adopted.id)
    mkdirSync(slot, {recursive: true})
    writeFileSync(join(slot, 'run.json'), runFile(process.pid, 1.5))

    const stdout = await runOnce(env)

    expect(stdout).toContain('adopted run')
    expect(stdout).toContain('was already handled; acking the redelivery')
    expect(existsSync(join(droidState, 'counter.json'))).toBe(false)
    expect(requests.filter((r) => r.method === 'POST')).toHaveLength(1)
    const marker = JSON.parse(readFileSync(join(state, 'handled', `${CHANNEL}-${adopted.envelope.ts}`), 'utf8'))
    expect(marker.state).toBe('started')
  })

  test.each([['[]'], ['null'], ['"text"'], ['{}'], ['{"ok": true, "entries": "nope"}']])(
    'a malformed top-level payload %s is left untouched',
    async (body) => {
      const {env, state} = setup(body)
      const stdout = await runOnce(env)

      expect(stdout).toContain('malformed inbox batch')
      expect(requests.filter((r) => r.method === 'POST')).toHaveLength(0)
      expect(existsSync(join(state, 'cursor'))).toBe(false)
      expect(readdirSync(env.FAST_LANE_TMP_DIR as string)).toEqual([])
    },
  )

  test('a slot whose pid no longer matches its stamp is recorded as lost, never adopted', async () => {
    const entries = [entry(1764092400000, NAZAR), entry(1764092401000, NAZAR), entry(1764092402000, NAZAR)]
    const {env, state, droidState} = setup(entries)
    // Two stale slots: a reused pid (this process, but a stamp from before the "reboot"), a dead pid.
    const reused = join(state, 'active', '1764092399000:C000TESTFASTLANE:1764092399.000100')
    mkdirSync(reused, {recursive: true})
    writeFileSync(join(reused, 'run.json'), runFile(process.pid, 42.5, 'bogus-stamp-from-before-the-reboot'))
    const dead = join(state, 'active', '1764092398000:C000TESTFASTLANE:1764092398.000100')
    mkdirSync(dead, {recursive: true})
    writeFileSync(join(dead, 'run.json'), runFile(99999999, 7.5, 'whatever'))

    const stdout = await runOnce(env)

    expect(stdout).not.toContain('adopted run')
    const runs = readFileSync(join(state, 'runs.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
    // Both are recorded with their original wait times, then the slots are free for real runs.
    const lost = runs.filter((run) => run.outcome === 'lost')
    expect(lost.map((run) => run.wait_s)).toEqual([7.5, 42.5])
    expect(runs.filter((run) => run.outcome === 'done')).toHaveLength(3)
    const counter = JSON.parse(readFileSync(join(droidState, 'counter.json'), 'utf8'))
    expect(counter.runs).toBe(3)
    expect(counter.max).toBe(2)
  })

  test('an unwritable staging dir stops the batch with a log, never a crash', async () => {
    const {env, state} = setup([entry(1764092400000, NAZAR), entry(1764092401000, NAZAR)])
    mkdirSync(env.FAST_LANE_TMP_DIR as string, {recursive: true})
    chmodSync(env.FAST_LANE_TMP_DIR as string, 0o555)
    try {
      const proc = Bun.spawn(['/usr/bin/python3', RUNNER, '--once'], {env, stdout: 'pipe', stderr: 'pipe'})
      const [stdout, , exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ])
      expect(exitCode).toBe(0)
      expect(stdout).toContain('could not stage the envelope')
      expect(requests.filter((r) => r.method === 'POST')).toHaveLength(0)
      expect(existsSync(join(state, 'cursor'))).toBe(false)
    } finally {
      chmodSync(env.FAST_LANE_TMP_DIR as string, 0o755)
    }
  })

  test('a rejected slot loses its started marker, so the redelivery runs again', async () => {
    const adopted = recent(0)
    const {env, state, droidState} = setup([adopted])
    // Crash after the marker write, before the ack; the reboot reused the pid for this process.
    const slot = join(state, 'active', adopted.id)
    mkdirSync(slot, {recursive: true})
    writeFileSync(join(slot, 'run.json'), runFile(process.pid, 5, 'bogus-stamp-from-before-the-reboot'))
    mkdirSync(join(state, 'handled'), {recursive: true})
    writeFileSync(
      join(state, 'handled', `${CHANNEL}-${adopted.envelope.ts}`),
      JSON.stringify({pid: process.pid, state: 'started'}),
    )

    const stdout = await runOnce(env)

    expect(stdout).not.toContain('adopted run')
    // The stale marker went down with the slot: the redelivery really ran and was acked, then marked handled.
    expect(JSON.parse(readFileSync(join(droidState, 'counter.json'), 'utf8')).runs).toBe(1)
    const acks = requests.filter((r) => r.method === 'POST').map((r) => JSON.parse(r.body))
    expect(acks.map((body) => body.picked_up)).toEqual([undefined, true])
  })

  test('an adopted run that exits is reaped with its original wait and full duration', async () => {
    const {env, state} = setup([entry(1764092400000, NAZAR)], {FAST_LANE_POLL_S: '0.2'})
    mkdirSync(env.FAST_LANE_TMP_DIR as string, {recursive: true})
    // A bounded survivor: real process, real stamp, started two seconds "before the restart".
    const survivor = Bun.spawn(['sleep', '1'])
    const adoptedId = '1764092400000:C000TESTFASTLANE:1764092400.000100'
    const slot = join(state, 'active', adoptedId)
    mkdirSync(slot, {recursive: true})
    writeFileSync(
      join(slot, 'run.json'),
      JSON.stringify({
        pid: survivor.pid,
        stamp: execSync(`ps -o lstart= -p ${survivor.pid}`).toString().trim(),
        started_at: Date.now() / 1000 - 2,
        wait_s: 33.5, // record_run rounds to one decimal
      }),
    )
    const proc = Bun.spawn(['/usr/bin/python3', RUNNER], {env, stdout: 'pipe', stderr: 'pipe'})
    try {
      let record: {id?: string; outcome?: string; wait_s?: number; duration_s?: number} | undefined
      for (let waited = 0; waited < 200 && !record; waited += 1) {
        await new Promise((resolve) => setTimeout(resolve, 50))
        if (existsSync(join(state, 'runs.jsonl'))) {
          record = readFileSync(join(state, 'runs.jsonl'), 'utf8')
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line))
            .find((run) => run.outcome === 'adopted:exit')
        }
      }
      expect(record).toMatchObject({id: adoptedId, wait_s: 33.5})
      expect(record?.duration_s).toBeGreaterThanOrEqual(2)
    } finally {
      proc.kill()
      await proc.exited
    }
  })

  test('an adopted run that exits has its process group killed, so no descendant outlives the slot', async () => {
    const {env, state} = setup([], {FAST_LANE_POLL_S: '0.2'})
    mkdirSync(env.FAST_LANE_TMP_DIR as string, {recursive: true})
    // A run of a previous runner: it leads its own group, starts a long-lived child, and exits.
    const childPid = join(dir, 'descendant.pid')
    const leader = Bun.spawn([
      '/usr/bin/python3',
      '-c',
      `import os, subprocess, time\nos.setsid()\nchild = subprocess.Popen(['sleep', '30'])\nopen(${JSON.stringify(childPid)}, 'w').write(str(child.pid))\ntime.sleep(1)`,
    ])
    for (let waited = 0; waited < 100 && !existsSync(childPid); waited += 1) await Bun.sleep(20)
    const descendant = Number(readFileSync(childPid, 'utf8'))
    const slot = join(state, 'active', '1764092400000:C000TESTFASTLANE:1764092400.000100')
    mkdirSync(slot, {recursive: true})
    writeFileSync(slot + '/run.json', JSON.stringify({...JSON.parse(runFile(leader.pid, 1)), pgid: leader.pid}))
    const proc = Bun.spawn(['/usr/bin/python3', RUNNER], {env, stdout: 'pipe', stderr: 'pipe'})
    const psState = () =>
      Bun.spawnSync(['ps', '-o', 'stat=', '-p', String(descendant)])
        .stdout.toString()
        .trim()
    try {
      for (let waited = 0; waited < 100 && !existsSync(join(state, 'runs.jsonl')); waited += 1) await Bun.sleep(50)
      expect(readFileSync(join(state, 'runs.jsonl'), 'utf8')).toContain('adopted:exit')
      // Gone, or a zombie its new parent has not reaped yet.
      for (let i = 0; i < 20 && /^[^Z]/.test(psState()); i++) await Bun.sleep(100)
      expect(psState()).toMatch(/^(Z.*)?$/)
    } finally {
      proc.kill()
      await proc.exited
      if (/^[^Z]/.test(psState())) process.kill(descendant, 'SIGKILL')
    }
  })

  test('gtimeout on PATH is resolved when no explicit timeout command is set', async () => {
    const binDir = mkdtempSync(join(tmpdir(), 'fast-lane-bin-'))
    const gtimeout = join(binDir, 'gtimeout')
    writeFileSync(gtimeout, '#!/bin/sh\nexec "$@"\n', {mode: 0o755})
    const script = [
      'import importlib.util',
      `spec = importlib.util.spec_from_file_location('flr', ${JSON.stringify(RUNNER)})`,
      'm = importlib.util.module_from_spec(spec)',
      'spec.loader.exec_module(m)',
      'print(m.resolve_timeout())',
    ].join('\n')
    const env: Record<string, string | undefined> = {
      PATH: `${binDir}:/usr/bin:/bin`,
      HOME: process.env.HOME,
    }
    const proc = Bun.spawn(['/usr/bin/python3', '-c', script], {env, stdout: 'pipe', stderr: 'pipe'})
    const [stdout, , exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    expect(exitCode).toBe(0)
    expect(stdout.trim()).toBe(gtimeout)
  })

  test('finished runs are reaped during ordinary polling, not only when slots are full', async () => {
    const {env, state} = setup([entry(1764092400000, NAZAR)], {FAST_LANE_POLL_S: '0.2'})
    mkdirSync(env.FAST_LANE_TMP_DIR as string, {recursive: true})
    const proc = Bun.spawn(['/usr/bin/python3', RUNNER], {env, stdout: 'pipe', stderr: 'pipe'})
    try {
      const markerPath = join(state, 'handled', `${CHANNEL}-1764092400.000100`)
      let done = false
      for (let waited = 0; waited < 200 && !done; waited += 1) {
        await new Promise((resolve) => setTimeout(resolve, 50))
        done = existsSync(markerPath) && readFileSync(markerPath, 'utf8').includes('"done"')
      }
      expect(done).toBe(true)
    } finally {
      proc.kill()
      await proc.exited
    }
    expect(readFileSync(join(state, 'runs.jsonl'), 'utf8')).toContain('"done"')
  })

  test('exports the daemon env into the droid child env, file values overriding inherited ones', async () => {
    const {env, droidState} = setup([entry(1764092400000, NAZAR)])
    const daemonEnv = join(dir, 'daemon.env')
    writeFileSync(
      daemonEnv,
      [
        '# comment',
        'FAST_LANE_TEST_AUTH=from-daemon-env',
        'export FAST_LANE_TEST_QUOTED="with space"',
        'not a var line',
      ].join('\n'),
    )
    env.FAST_LANE_DAEMON_ENV = daemonEnv
    env.FAST_LANE_TEST_AUTH = 'inherited-loses'
    await runOnce(env)

    const childEnv = JSON.parse(readFileSync(join(droidState, 'child-env.json'), 'utf8'))
    expect(childEnv.auth).toBe('from-daemon-env')
    expect(childEnv.quoted).toBe('with space')
  })

  test('a missing daemon env file loses nothing: no spawn, no ack, no cursor', async () => {
    const {env, state} = setup([entry(1764092400000, NAZAR)])
    env.FAST_LANE_DAEMON_ENV = join(dir, 'no-such-daemon.env')
    const stdout = await runOnce(env)

    // The run would start unauthenticated and lose the message, so it must not start at all.
    expect(stdout).toContain('could not start droid')
    expect(requests.filter((r) => r.method === 'POST')).toHaveLength(0)
    expect(existsSync(join(state, 'cursor'))).toBe(false)
  })

  test('an unreadable daemon env file loses nothing: no spawn, no ack, no cursor', async () => {
    const {env, state} = setup([entry(1764092400000, NAZAR)])
    const daemonEnv = join(dir, 'daemon.env')
    writeFileSync(daemonEnv, 'FAST_LANE_TEST_AUTH=must-not-leak\n')
    chmodSync(daemonEnv, 0o000)
    env.FAST_LANE_DAEMON_ENV = daemonEnv
    const stdout = await runOnce(env)

    expect(stdout).toContain('could not start droid')
    expect(requests.filter((r) => r.method === 'POST')).toHaveLength(0)
    expect(existsSync(join(state, 'cursor'))).toBe(false)
  })

  test('loads ~/.config/droid/daemon.env by default when FAST_LANE_DAEMON_ENV is unset', async () => {
    const {env, droidState} = setup([entry(1764092400000, NAZAR)])
    const home = join(dir, 'home')
    mkdirSync(join(home, '.config', 'droid'), {recursive: true})
    writeFileSync(join(home, '.config', 'droid', 'daemon.env'), 'FAST_LANE_TEST_AUTH=default-home\n')
    delete env.FAST_LANE_DAEMON_ENV
    env.HOME = home
    await runOnce(env)

    expect(JSON.parse(readFileSync(join(droidState, 'child-env.json'), 'utf8')).auth).toBe('default-home')
  })

  test('an empty FAST_LANE_DAEMON_ENV disables the default daemon.env', async () => {
    const {env, droidState} = setup([entry(1764092400000, NAZAR)])
    const home = join(dir, 'home')
    mkdirSync(join(home, '.config', 'droid'), {recursive: true})
    writeFileSync(join(home, '.config', 'droid', 'daemon.env'), 'FAST_LANE_TEST_AUTH=must-not-leak\n')
    env.HOME = home
    // setup already pins FAST_LANE_DAEMON_ENV to the empty string
    await runOnce(env)

    expect(JSON.parse(readFileSync(join(droidState, 'child-env.json'), 'utf8')).auth).toBeNull()
  })

  test('a bare droid command resolves against the daemon env PATH, not the runner PATH', async () => {
    const {env, droidState} = setup([entry(1764092400000, NAZAR)])
    const binDir = join(dir, 'child-bin')
    mkdirSync(binDir)
    const bareDroid = join(binDir, 'bare-droid')
    writeFileSync(bareDroid, `#!/bin/sh\nexec /usr/bin/python3 ${join(dir, 'fake-droid.py')} "$@"\n`)
    chmodSync(bareDroid, 0o755)
    env.FAST_LANE_DROID_CMD = 'bare-droid'
    const daemonEnv = join(dir, 'daemon.env')
    writeFileSync(daemonEnv, `PATH=${binDir}\n`)
    env.FAST_LANE_DAEMON_ENV = daemonEnv
    await runOnce(env)

    expect(JSON.parse(readFileSync(join(droidState, 'counter.json'), 'utf8')).runs).toBe(1)
  })

  test.skipIf(TIMEOUT_BIN === undefined)(
    'a droid only on the runner PATH is not acked when the daemon env PATH excludes it',
    async () => {
      const entries = [entry(1764092400000, NAZAR)]
      const {env, state} = setup(entries)
      const runnerBin = join(dir, 'runner-bin')
      mkdirSync(runnerBin)
      writeFileSync(join(runnerBin, 'runner-only-droid'), '#!/bin/sh\nexit 0\n', {mode: 0o755})
      env.PATH = `${runnerBin}:${env.PATH}`
      env.FAST_LANE_DROID_CMD = 'runner-only-droid'
      const daemonEnv = join(dir, 'daemon.env')
      writeFileSync(daemonEnv, `PATH=${join(dir, 'empty-bin')}\n`)
      env.FAST_LANE_DAEMON_ENV = daemonEnv
      // With the timeout wrapper, a wrong preflight would spawn timeout and ack the entry.
      env.FAST_LANE_TIMEOUT_CMD = TIMEOUT_BIN as string
      const stdout = await runOnce(env)

      expect(stdout).toContain('could not start droid')
      expect(requests.filter((r) => r.method === 'POST')).toHaveLength(0)
      expect(existsSync(join(state, 'cursor'))).toBe(false)
    },
  )

  test('non-static daemon env assignments are skipped and cannot override inherited values', async () => {
    const {env, droidState} = setup([entry(1764092400000, NAZAR)])
    const daemonEnv = join(dir, 'daemon.env')
    writeFileSync(
      daemonEnv,
      [
        'FAST_LANE_TEST_AUTH=$(touch /tmp/fast-lane-pwned)',
        "FAST_LANE_TEST_REJECTED='$FACTORY_API_KEY'",
        "FAST_LANE_TEST_REJECTED='foo''bar'",
        'FAST_LANE_TEST_REJECTED=good # comment',
        'FAST_LANE_TEST_REJECTED =padded-before',
        'FAST_LANE_TEST_REJECTED=padded-after ',
        'FAST_LANE_TEST_QUOTED=plain-static',
      ].join('\n'),
    )
    env.FAST_LANE_DAEMON_ENV = daemonEnv
    env.FAST_LANE_TEST_AUTH = 'inherited-wins'
    await runOnce(env)

    const childEnv = JSON.parse(readFileSync(join(droidState, 'child-env.json'), 'utf8'))
    expect(childEnv.auth).toBe('inherited-wins')
    // Rejected values never reach the child on their own key: neither expansion syntax nor
    // concatenated quoting, quoted or not. A skipped line does not abort parsing.
    expect(childEnv.rejected).toBeNull()
    expect(childEnv.quoted).toBe('plain-static')
    expect(existsSync('/tmp/fast-lane-pwned')).toBe(false)
  })

  describe('usage-limit retries and the done reaction', () => {
    /** An entry from Nazar sent `ageS` seconds ago: retries are bounded by the message's age. */
    const fresh = (ageS = 0) => entry(Date.now() - ageS * 1000, NAZAR)
    const runsOf = (state: string) =>
      existsSync(join(state, 'runs.jsonl'))
        ? readFileSync(join(state, 'runs.jsonl'), 'utf8')
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line) as {outcome: string})
        : []
    const droidRuns = (droidState: string) =>
      existsSync(join(droidState, 'counter.json'))
        ? (JSON.parse(readFileSync(join(droidState, 'counter.json'), 'utf8')) as {runs: number}).runs
        : 0
    const retryFile = (state: string, e: ReturnType<typeof entry>) =>
      join(state, 'retry', `${CHANNEL}-${e.envelope.ts}.json`)
    const writeRetry = (state: string, e: ReturnType<typeof entry>, nextAt: number, retries = 1) => {
      mkdirSync(join(state, 'retry'), {recursive: true})
      writeFileSync(retryFile(state, e), JSON.stringify({id: e.id, envelope: e.envelope, retries, next_at: nextAt}))
    }
    const makeDue = (state: string, e: ReturnType<typeof entry>) => {
      const retry = JSON.parse(readFileSync(retryFile(state, e), 'utf8')) as {retries: number}
      writeRetry(state, e, 0, retry.retries)
    }
    const markerOf = (state: string, e: ReturnType<typeof entry>) =>
      JSON.parse(readFileSync(join(state, 'handled', `${CHANNEL}-${e.envelope.ts}`), 'utf8')) as {state: string}
    const acks = () =>
      requests.filter((r) => r.method === 'POST').map((r) => JSON.parse(r.body) as {id: string; picked_up?: boolean})

    test('a run that hits the usage limit runs again after the reset, and only then is marked handled', async () => {
      const first = fresh()
      const entries = [first]
      const {env, state, droidState} = setup(entries, {FAKE_DROID_FAILED_RUNS: '1'})
      const before = Date.now() / 1000
      const stdout = await runOnce(env)

      expect(runsOf(state).map((run) => run.outcome)).toEqual(['usage_limit'])
      expect(stdout).toContain('retry 1/3 at')
      const retry = JSON.parse(readFileSync(retryFile(state, first), 'utf8'))
      expect(retry).toMatchObject({id: first.id, envelope: first.envelope, retries: 1})
      // "resets in 0h 0min" is now, but a retry never comes sooner than five minutes after the failure.
      expect(retry.next_at - before).toBeGreaterThanOrEqual(300)
      expect(retry.next_at - before).toBeLessThan(330)
      expect(markerOf(state, first).state).toBe('retry')
      // The failed run left the inbox with a plain ack and earns no reaction.
      expect(acks().map((body) => body.picked_up)).toEqual([undefined])
      expect(readFileSync(join(state, 'exec.log'), 'utf8')).toContain('402')

      // Not due yet: nothing runs, and a redelivery of the entry is acked without a second run.
      await runOnce(env)
      expect(droidRuns(droidState)).toBe(1)
      expect(readdirSync(join(state, 'retry'))).toHaveLength(1)

      makeDue(state, first)
      entries.length = 0
      await runOnce(env)
      expect(droidRuns(droidState)).toBe(2)
      expect(readdirSync(join(state, 'retry'))).toEqual([])
      expect(runsOf(state).map((run) => run.outcome)).toEqual(['usage_limit', 'done'])
      expect(markerOf(state, first).state).toBe('done')
      expect(acks().filter((body) => body.picked_up === true)).toEqual([{id: first.id, picked_up: true}])
      // Only the retry is told an earlier attempt may already have answered.
      const prompts = readFileSync(join(droidState, 'prompts.jsonl'), 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as string)
      expect(prompts.map((prompt) => prompt.includes('This is a retry'))).toEqual([false, true])
    })

    test('the retry waits for the reset the 402 names, plus a minute', async () => {
      const first = fresh()
      const {env, state} = setup([first], {
        FAKE_DROID_FAILED_RUNS: '1',
        FAKE_DROID_ERROR: LIMIT_ERROR.replace('resets in 0h 0min', 'resets in 2h 13min'),
      })
      const before = Date.now() / 1000
      await runOnce(env)

      const retry = JSON.parse(readFileSync(retryFile(state, first), 'utf8'))
      expect(retry.next_at - before).toBeGreaterThanOrEqual(2 * 3600 + 13 * 60 + 60)
      expect(retry.next_at - before).toBeLessThan(2 * 3600 + 13 * 60 + 90)
    })

    test('retries are bounded: after the last one the envelope is dropped and logged', async () => {
      const first = fresh()
      const entries = [first]
      const {env, state, droidState} = setup(entries, {FAKE_DROID_FAILED_RUNS: '99', FAST_LANE_RETRY_MAX: '2'})
      await runOnce(env)
      entries.length = 0
      makeDue(state, first)
      await runOnce(env)
      makeDue(state, first)
      const stdout = await runOnce(env)

      expect(droidRuns(droidState)).toBe(3)
      expect(stdout).toContain('hit the usage limit after 2 retries; giving up')
      expect(readdirSync(join(state, 'retry'))).toEqual([])
      expect(markerOf(state, first).state).toBe('done')
      expect(runsOf(state).map((run) => run.outcome)).toEqual(['usage_limit', 'usage_limit', 'usage_limit'])
      expect(acks().filter((body) => body.picked_up === true)).toEqual([])
    })

    test('a message too old for a retry after the reset is not retried', async () => {
      const old = fresh(7 * 60 * 60)
      const {env, state} = setup([old], {FAKE_DROID_FAILED_RUNS: '1'})
      const stdout = await runOnce(env)

      expect(stdout).toContain('would be too late; giving up')
      expect(readdirSync(join(state, 'retry'))).toEqual([])
      expect(markerOf(state, old).state).toBe('done')
    })

    test('a pending retry whose message aged out is dropped without a run', async () => {
      const old = fresh(7 * 60 * 60)
      const {env, state, droidState} = setup([])
      writeRetry(state, old, 0)
      const stdout = await runOnce(env)

      expect(stdout).toContain('the message is too old')
      expect(droidRuns(droidState)).toBe(0)
      expect(existsSync(retryFile(state, old))).toBe(false)
    })

    test('any other failure is not retried and earns no reaction', async () => {
      const first = fresh()
      const {env, state} = setup([first], {
        FAKE_DROID_FAILED_RUNS: '1',
        FAKE_DROID_ERROR: 'Error during droid execution: 500 internal error',
      })
      await runOnce(env)

      expect(runsOf(state).map((run) => run.outcome)).toEqual(['failed:1'])
      expect(readdirSync(join(state, 'retry'))).toEqual([])
      expect(markerOf(state, first).state).toBe('done')
      expect(acks().map((body) => body.picked_up)).toEqual([undefined])
    })

    test('a retry file left behind by a retry that already started is dropped, never run twice', async () => {
      const first = fresh()
      const {env, state, droidState} = setup([])
      writeRetry(state, first, 0)
      mkdirSync(join(state, 'handled'), {recursive: true})
      writeFileSync(join(state, 'handled', `${CHANNEL}-${first.envelope.ts}`), JSON.stringify({pid: 1, state: 'done'}))
      const stdout = await runOnce(env)

      expect(stdout).toContain('it already ran')
      expect(droidRuns(droidState)).toBe(0)
      expect(existsSync(retryFile(state, first))).toBe(false)
    })

    test('the STOP file holds a due retry', async () => {
      const first = fresh()
      const {env, state, droidState} = setup([])
      writeRetry(state, first, 0)
      writeFileSync(join(state, 'STOP'), '')
      await runOnce(env)

      expect(droidRuns(droidState)).toBe(0)
      expect(existsSync(retryFile(state, first))).toBe(true)
      expect(requests).toHaveLength(0)
    })

    test('a due retry waits for a free slot and never holds the poll', async () => {
      const first = fresh()
      const {env, state, droidState} = setup([], {FAST_LANE_SLOTS: '1'})
      // The only slot is held by a live survivor of a previous runner.
      const survivor = join(state, 'active', '1764092399000:C000TESTFASTLANE:1764092399.000100')
      mkdirSync(survivor, {recursive: true})
      writeFileSync(join(survivor, 'run.json'), runFile(process.pid, 1))
      writeRetry(state, first, 0)
      await runOnce(env)

      expect(droidRuns(droidState)).toBe(0)
      expect(existsSync(retryFile(state, first))).toBe(true)
      expect(requests.filter((r) => r.method === 'GET')).toHaveLength(1)
    })

    test('a failed picked-up ack is sent again on the next loop', async () => {
      const first = fresh()
      const entries = [first]
      const {env, state, failPickedUpAcks} = setup(entries)
      failPickedUpAcks(1)
      await runOnce(env)
      expect(readdirSync(join(state, 'done-acks'))).toEqual([first.id])

      entries.length = 0
      await runOnce(env)
      expect(readdirSync(join(state, 'done-acks'))).toEqual([])
      expect(acks().map((body) => body.picked_up)).toEqual([undefined, true, true])
    })

    test('a retry leaves one of two slots free for new messages', async () => {
      const first = fresh(60)
      const next = fresh()
      const {env, state, droidState} = setup([next])
      // One slot is held by a live survivor of a previous runner; the other stays for the new message.
      const survivor = join(state, 'active', '1764092399000:C000TESTFASTLANE:1764092399.000100')
      mkdirSync(survivor, {recursive: true})
      writeFileSync(join(survivor, 'run.json'), runFile(process.pid, 1))
      writeRetry(state, first, 0)
      await runOnce(env)

      expect(droidRuns(droidState)).toBe(1)
      const seen = readFileSync(join(droidState, 'envelopes.jsonl'), 'utf8').trim().split('\n')
      expect(seen.map((line) => JSON.parse(line).ts)).toEqual([next.envelope.ts])
      expect(existsSync(retryFile(state, first))).toBe(true)
    })

    test('an adopted run that exits at the usage limit is retried', async () => {
      const adopted = fresh(30)
      const {env, state} = setup([fresh()], {FAKE_DROID_SLEEP: '1.5'})
      // A survivor of the previous runner whose output names the 402; it exits while this runner's own run lasts.
      const survivor = Bun.spawn(['sleep', '0.5'])
      const slot = join(state, 'active', adopted.id)
      mkdirSync(slot, {recursive: true})
      writeFileSync(
        join(slot, 'run.json'),
        JSON.stringify({
          pid: survivor.pid,
          stamp: execSync(`ps -o lstart= -p ${survivor.pid}`).toString().trim(),
          started_at: Date.now() / 1000 - 2,
          wait_s: 1,
          envelope: adopted.envelope,
          retries: 0,
        }),
      )
      writeFileSync(join(slot, 'out.log'), LIMIT_ERROR)
      const stdout = await runOnce(env)

      expect(stdout).toContain(`adopted run ${adopted.id}`)
      expect(runsOf(state).find((run) => (run as {id?: string}).id === adopted.id)?.outcome).toBe('usage_limit')
      expect(JSON.parse(readFileSync(retryFile(state, adopted), 'utf8'))).toMatchObject({id: adopted.id, retries: 1})
      expect(markerOf(state, adopted).state).toBe('retry')
      expect(acks().filter((body) => body.id === adopted.id)).toEqual([])
    })

    test('a run that died at the usage limit while the runner was down is retried at startup', async () => {
      const lost = fresh(30)
      const {env, state, droidState} = setup([])
      const slot = join(state, 'active', lost.id)
      mkdirSync(slot, {recursive: true})
      writeFileSync(
        join(slot, 'run.json'),
        JSON.stringify({
          ...JSON.parse(runFile(process.pid, 1, 'bogus-stamp-from-before-the-reboot')),
          envelope: lost.envelope,
          retries: 0,
        }),
      )
      writeFileSync(join(slot, 'out.log'), LIMIT_ERROR)
      mkdirSync(join(state, 'handled'), {recursive: true})
      writeFileSync(
        join(state, 'handled', `${CHANNEL}-${lost.envelope.ts}`),
        JSON.stringify({pid: 1, state: 'started'}),
      )
      const stdout = await runOnce(env)

      expect(stdout).toContain('recorded as lost')
      expect(droidRuns(droidState)).toBe(0)
      expect(JSON.parse(readFileSync(retryFile(state, lost), 'utf8'))).toMatchObject({id: lost.id, retries: 1})
      expect(markerOf(state, lost).state).toBe('retry')
      expect(readFileSync(join(state, 'exec.log'), 'utf8')).toContain('402')
      expect(readdirSync(join(state, 'active'))).toEqual([])
    })

    test('a run that died at the usage limit counts its reset from the failure, not the restart', async () => {
      const downS = 2.5 * 60 * 60
      const lost = fresh(downS + 30)
      const {env, state} = setup([])
      const slot = join(state, 'active', lost.id)
      mkdirSync(slot, {recursive: true})
      writeFileSync(
        join(slot, 'run.json'),
        JSON.stringify({
          ...JSON.parse(runFile(process.pid, 1, 'bogus-stamp-from-before-the-reboot')),
          envelope: lost.envelope,
          retries: 0,
        }),
      )
      writeFileSync(join(slot, 'out.log'), LIMIT_ERROR.replace('resets in 0h 0min', 'resets in 4h 0min'))
      // The run failed 2.5 hours ago; the runner was down since.
      const failedAt = Date.now() / 1000 - downS
      utimesSync(join(slot, 'out.log'), failedAt, failedAt)
      await runOnce(env)

      const retry = JSON.parse(readFileSync(retryFile(state, lost), 'utf8')) as {next_at: number; retries: number}
      expect(retry.retries).toBe(1)
      expect(Math.abs(retry.next_at - (failedAt + 4 * 3600 + 60))).toBeLessThan(5)
      expect(markerOf(state, lost).state).toBe('retry')
    })

    test('a dead run the previous runner already settled is never retried from its output', async () => {
      const settled = fresh(30)
      const {env, state, droidState} = setup([])
      // A run that printed the 402 and then timed out: reap wrote "done" and crashed before freeing the slot.
      const slot = join(state, 'active', settled.id)
      mkdirSync(slot, {recursive: true})
      writeFileSync(
        join(slot, 'run.json'),
        JSON.stringify({
          ...JSON.parse(runFile(process.pid, 1, 'bogus-stamp-from-before-the-reboot')),
          envelope: settled.envelope,
          retries: 0,
        }),
      )
      writeFileSync(join(slot, 'out.log'), LIMIT_ERROR)
      mkdirSync(join(state, 'handled'), {recursive: true})
      writeFileSync(
        join(state, 'handled', `${CHANNEL}-${settled.envelope.ts}`),
        JSON.stringify({pid: 1, state: 'done'}),
      )
      const stdout = await runOnce(env)

      expect(stdout).toContain('recorded as lost')
      expect(readdirSync(join(state, 'retry'))).toEqual([])
      expect(markerOf(state, settled).state).toBe('done')
      expect(droidRuns(droidState)).toBe(0)
      expect(readdirSync(join(state, 'active'))).toEqual([])
    })

    test('a dead run from before run files kept the envelope is not retried, and its redelivery runs', async () => {
      const lost = fresh(30)
      const {env, state} = setup([])
      const slot = join(state, 'active', lost.id)
      mkdirSync(slot, {recursive: true})
      writeFileSync(join(slot, 'run.json'), runFile(process.pid, 1, 'bogus-stamp-from-before-the-reboot'))
      writeFileSync(join(slot, 'out.log'), LIMIT_ERROR)
      mkdirSync(join(state, 'handled'), {recursive: true})
      writeFileSync(
        join(state, 'handled', `${CHANNEL}-${lost.envelope.ts}`),
        JSON.stringify({pid: 1, state: 'started'}),
      )
      const stdout = await runOnce(env)

      expect(stdout).toContain('its envelope is unknown; not retried')
      expect(readdirSync(join(state, 'retry'))).toEqual([])
      expect(existsSync(join(state, 'handled', `${CHANNEL}-${lost.envelope.ts}`))).toBe(false)
    })

    test('a picked-up ack that Tundish rejects with a 4xx is dropped, never resent', async () => {
      const first = fresh()
      const entries = [first]
      const {env, state, failPickedUpAcks} = setup(entries)
      failPickedUpAcks(1, 404)
      const stdout = await runOnce(env)

      expect(stdout).toContain('Tundish answered 404')
      expect(readdirSync(join(state, 'done-acks'))).toEqual([])
      entries.length = 0
      await runOnce(env)
      expect(acks().map((body) => body.picked_up)).toEqual([undefined, true])
    })

    test('a picked-up ack older than the instant-ack note is dropped, never sent', async () => {
      const first = fresh(9 * 60 * 60)
      const {env, state} = setup([])
      mkdirSync(join(state, 'done-acks'), {recursive: true})
      const pending = join(state, 'done-acks', first.id)
      // The file is new; the age that counts is the message's (Tundish drops its note 8 hours after it).
      writeFileSync(pending, '')
      const stdout = await runOnce(env)

      expect(stdout).toContain('too old to react')
      expect(acks()).toEqual([])
      expect(existsSync(pending)).toBe(false)
    })

    test('usage_limit_delay reads the reset from the 402 and never goes under five minutes', async () => {
      const script = [
        'import importlib.util, json',
        `spec = importlib.util.spec_from_file_location('flr', ${JSON.stringify(RUNNER)})`,
        'm = importlib.util.module_from_spec(spec)',
        'spec.loader.exec_module(m)',
        `cases = ${JSON.stringify([
          [LIMIT_ERROR, 0],
          [LIMIT_ERROR.replace('0h 0min', '0h 30min'), 0],
          [LIMIT_ERROR.replace('0h 0min', '4h 59min'), 2],
          [LIMIT_ERROR.replace('0h 0min', '45min'), 0],
          [LIMIT_ERROR.replace('0h 0min', '2h'), 0],
          ["Error during droid execution: 402 You've reached your usage limit.", 0],
          ["Error during droid execution: 402 You've reached your usage limit.", 1],
          ["Error during droid execution: 402 You've reached your usage limit.", 2],
          ['Error during droid execution: 500 internal error', 0],
          ['resets in 1h 0min, but no 402', 0],
        ])}`,
        'print(json.dumps([m.usage_limit_delay(c, r) for c, r in cases]))',
      ].join('\n')
      const proc = Bun.spawn(['/usr/bin/python3', '-c', script], {
        env: {...process.env, FAST_LANE_TIMEOUT_CMD: ''},
        stdout: 'pipe',
        stderr: 'pipe',
      })
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ])
      expect(stderr).toBe('')
      expect(exitCode).toBe(0)
      expect(JSON.parse(stdout)).toEqual([
        300,
        1860,
        4 * 3600 + 59 * 60 + 60,
        45 * 60 + 60,
        2 * 3600 + 60,
        // No readable reset: the wait grows with each retry.
        300,
        1200,
        4800,
        null,
        null,
      ])
    })
  })
  describe('least privilege: the droid answers, the runner forwards', () => {
    const lines = (path: string) =>
      existsSync(path)
        ? readFileSync(path, 'utf8')
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line))
        : []
    const outcomes = (state: string) => lines(join(state, 'runs.jsonl')).map((run) => run.outcome)
    const pickedUp = () =>
      requests.filter((r) => r.method === 'POST').filter((r) => (JSON.parse(r.body) as {picked_up?: boolean}).picked_up)

    test('a clean run is forwarded with what the droid posted, and only then reacts', async () => {
      const first = recent(0)
      const {env, state, droidState} = setup([first])
      await runOnce(env)

      expect(lines(join(droidState, 'forwards.jsonl'))).toEqual([
        {ts: first.envelope.ts, reply_ts: '1796000000.000200', summary: 'answered'},
      ])
      // Every tool the listing names except the read-only ones and the connector path is removed.
      const argv = lines(join(droidState, 'argv.jsonl'))[0] as string[]
      expect(argv.slice(argv.indexOf('--remove-tools'), argv.indexOf('--remove-tools') + 2)).toEqual([
        '--remove-tools',
        'FetchUrl,Execute',
      ])
      expect(outcomes(state)).toEqual(['done'])
      expect(pickedUp()).toHaveLength(1)
      // The envelope, the guard settings and the guard's post marker are all gone.
      expect(readdirSync(env.FAST_LANE_TMP_DIR as string)).toEqual([])
      expect(readFileSync(join(state, 'exec.log'), 'utf8')).toContain('root 200')
      // Every tool call goes through the guard, bound to this message's channel and thread.
      const [settings] = lines(join(droidState, 'settings.jsonl'))
      expect(settings.hooks.hooksDisabled).toBe(false)
      const [group] = settings.hooks.PreToolUse
      expect(group.matcher).toBe('*')
      expect(group.hooks[0].onFailure).toBe('block')
      expect(group.hooks[0].command).toContain(`--guard ${CHANNEL} ${first.envelope.thread_ts} `)
      // The settings and the post marker live in an owner-only directory with an unpredictable name.
      const [runDir] = lines(join(droidState, 'settings-dir.jsonl'))
      expect(runDir.name).toMatch(/^fastlane-run-/)
      expect(runDir.mode).toBe(0o700)
      expect(group.hooks[0].command).toContain(`${runDir.name}/posted`)
    })

    test('the guard allows the state files, this thread and one reply in it, and denies everything else', async () => {
      const ws = mkdtempSync(join(tmpdir(), 'fast-lane-ws-'))
      const envelope = join(ws, 'fastlane-1.json')
      const posted = join(ws, 'posted')
      const T = '1796000000.000100'
      const post = (input: Record<string, unknown>) => ({
        tool_name: 'slack__post_message',
        tool_input: {input: {channel: CHANNEL, thread_ts: T, text: 'hi', reply_broadcast: null, ...input}},
      })
      const cases: [string, unknown][] = [
        ['allow', {tool_name: 'Read', tool_input: {file_path: join(ws, 'root-state.json')}}],
        [
          'allow',
          {
            tool_name: 'Read',
            tool_input: {file_path: join(ws, '..', ws.split('/').pop() as string, 'other-state.json')},
          },
        ],
        ['allow', {tool_name: 'Read', tool_input: {file_path: envelope}}],
        ['allow', {tool_name: 'Grep', tool_input: {pattern: 'x', path: join(ws, 'forge-state.json')}}],
        ['deny', {tool_name: 'Read', tool_input: {file_path: join(ws, 'bridge.json')}}],
        ['deny', {tool_name: 'Grep', tool_input: {pattern: 'token'}}],
        ['deny', {tool_name: 'LS', tool_input: {directory_path: ws}}],
        ['allow', {tool_name: 'ToolSearch', tool_input: {query: 'select:slack__post_message'}}],
        ['allow', {tool_name: 'Script', tool_input: {script: 'text(1)'}}],
        ['allow', {tool_name: 'slack__get_conversation_replies', tool_input: {input: {channel: CHANNEL, ts: T}}}],
        ['deny', {tool_name: 'slack__get_conversation_replies', tool_input: {input: {channel: CHANNEL, ts: '1.2'}}}],
        ['deny', {tool_name: 'slack__get_conversation_history', tool_input: {input: {channel: CHANNEL}}}],
        ['deny', post({channel: 'C0OTHER'})],
        ['deny', post({thread_ts: null})],
        ['deny', post({reply_broadcast: true})],
        ['allow', post({})],
        ['deny', post({})],
        ['deny', {tool_name: 'slack__delete_message', tool_input: {channel: CHANNEL, ts: T}}],
        ['deny', {tool_name: 'cloudflare__deploy_worker', tool_input: {}}],
        ['deny', {tool_name: 'Execute', tool_input: {command: 'true'}}],
        ['deny', {tool_name: 'Read', tool_input: 'not an object'}],
        ['deny', 'not a call'],
      ]
      const decisions = JSON.parse(
        await pyEval(
          [
            `m.WORKSTREAM_DIR = m.Path(${JSON.stringify(ws)})`,
            `calls = json.loads(${JSON.stringify(JSON.stringify(cases.map(([, call]) => call)))})`,
            `print(json.dumps([m.guard_decision(c, ${JSON.stringify(CHANNEL)}, "${T}", ${JSON.stringify(envelope)}, ${JSON.stringify(posted)}) for c in calls]))`,
          ].join('\n'),
        ),
      ) as (string | null)[]
      expect(decisions.map((reason): string => (reason === null ? 'allow' : 'deny'))).toEqual(
        cases.map(([want]) => want),
      )
      expect(decisions[decisions.length - 6]).toContain('already posted')
    })

    test('the --guard hook command prints a PreToolUse decision', async () => {
      const decide = async (call: string) => {
        const proc = Bun.spawn(
          [
            '/usr/bin/python3',
            RUNNER,
            '--guard',
            CHANNEL,
            '1.1',
            join(tmpdir(), 'fastlane-x.json'),
            join(tmpdir(), 'fastlane-x-posted'),
          ],
          {
            env: {...process.env, FAST_LANE_TIMEOUT_CMD: ''},
            stdin: new TextEncoder().encode(call),
            stdout: 'pipe',
          },
        )
        const [stdout, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited])
        expect(exitCode).toBe(0)
        return JSON.parse(stdout).hookSpecificOutput
      }
      expect(await decide(JSON.stringify({tool_name: 'Script', tool_input: {script: ''}}))).toEqual({
        hookEventName: 'PreToolUse',
        permissionDecision: 'allow',
      })
      const denied = await decide(JSON.stringify({tool_name: 'Execute', tool_input: {command: 'id'}}))
      expect(denied.permissionDecision).toBe('deny')
      expect(denied.permissionDecisionReason).toContain('Execute is not available')
      expect((await decide('not json')).permissionDecision).toBe('deny')
    })

    test('a run without a valid result line is forwarded as "nothing posted"', async () => {
      const first = recent(0)
      const {env, state, droidState} = setup([first], {
        FAKE_DROID_RESULT: 'FAST_LANE_RESULT {"reply_ts": "$(touch /tmp/x)", "summary": "injected"}',
      })
      await runOnce(env)

      const [forward] = lines(join(droidState, 'forwards.jsonl'))
      expect(forward.reply_ts).toBe('-')
      expect(forward.summary).toContain('reported no result')
      expect(outcomes(state)).toEqual(['done'])
    })

    test('a failed forward is reported and earns no reaction and no retry', async () => {
      const first = recent(0)
      const {env, state, droidState} = setup([first], {FAKE_FORWARD_STATUS: '500'})
      await runOnce(env)

      expect(outcomes(state)).toEqual(['forward_failed'])
      const [report] = lines(join(droidState, 'reports.jsonl')) as string[][]
      expect(report).toContain('fast-lane-forward')
      expect(report).toContain('forward to root failed')
      expect(pickedUp()).toEqual([])
      expect(readdirSync(join(state, 'retry'))).toEqual([])
      expect(readdirSync(env.FAST_LANE_TMP_DIR as string)).toEqual([])
    })

    test('a tool listing that cannot be read never starts the droid', async () => {
      const first = recent(0)
      const {env, state, droidState} = setup([first], {FAKE_LIST_TOOLS_RC: '1'})
      await runOnce(env)

      expect(existsSync(join(droidState, 'counter.json'))).toBe(false)
      expect(existsSync(join(droidState, 'forwards.jsonl'))).toBe(false)
      expect(outcomes(state)).toEqual(['failed:1'])
      expect(readFileSync(join(state, 'exec.log'), 'utf8')).toContain('could not list the droid tools')
      expect(pickedUp()).toEqual([])
    })

    test('a run at the usage limit forwards nothing; its successful retry forwards once', async () => {
      const first = recent(0)
      const entries = [first]
      const {env, state, droidState} = setup(entries, {FAKE_DROID_FAILED_RUNS: '1'})
      await runOnce(env)
      expect(outcomes(state)).toEqual(['usage_limit'])
      expect(existsSync(join(droidState, 'forwards.jsonl'))).toBe(false)

      const retryPath = join(state, 'retry', `${CHANNEL}-${first.envelope.ts}.json`)
      writeFileSync(retryPath, JSON.stringify({...JSON.parse(readFileSync(retryPath, 'utf8')), next_at: 0}))
      entries.length = 0
      await runOnce(env)
      expect(outcomes(state)).toEqual(['usage_limit', 'done'])
      expect(lines(join(droidState, 'forwards.jsonl'))).toHaveLength(1)
      expect(pickedUp()).toHaveLength(1)
    })

    test('parse_result trusts only a Slack ts or "-", takes the last valid line, and bounds the summary', async () => {
      const cases = [
        'FAST_LANE_RESULT {"reply_ts": "1796000000.000200", "summary": "ok"}',
        'FAST_LANE_RESULT {"reply_ts": "-", "summary": "left alone"}',
        'FAST_LANE_RESULT {"reply_ts": "1.2", "summary": "first"}\nFAST_LANE_RESULT {"reply_ts": "--help", "summary": "x"}',
        `FAST_LANE_RESULT {"reply_ts": "-", "summary": "${'a '.repeat(400)}"}`,
        'FAST_LANE_RESULT {"reply_ts": 5, "summary": "number"}',
        'no result at all',
      ]
      const parsed = JSON.parse(
        await pyEval(`print(json.dumps([m.parse_result(c) for c in ${JSON.stringify(cases)}]))`),
      ) as [string, string][]
      expect(parsed[0]).toEqual(['1796000000.000200', 'ok'])
      expect(parsed[1]).toEqual(['-', 'left alone'])
      expect(parsed[2]).toEqual(['1.2', 'first'])
      expect(parsed[3]?.[1]).toHaveLength(500)
      expect(parsed[4]?.[0]).toBe('-')
      expect(parsed[5]?.[0]).toBe('-')
    })
  })
})
