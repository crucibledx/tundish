# Fast-lane runner

The worker half of the fast lane (see `specs/0001-slack-bridge.md`, "Fast-lane inbox") writes every routed
envelope to a KV inbox. This runner polls that inbox from the Crucible Mac mini and hands Nazar's messages to a
local `droid exec`, which answers a status question in the Slack thread within about a minute. The runner then
forwards the message to the workstream's relay itself, with the answer's ts and summary the droid reports. The runner
acks each entry once its run is live, which removes it from the inbox. When the run is answered and forwarded it acks
the entry again with `picked_up: true`, and Tundish then adds a
`white_check_mark` reaction to its instant ack ("Got it, routed to …"): the reaction means the fast lane handled the
message, so a failed run never shows it, and Tundish reacts at most once. Messages from anyone else are acked without
`picked_up` and left to the workstream pollers.

A run that fails because the Droid account hit its usage limit (`droid exec` prints a `402 … usage limit (resets in
Xh Ymin)` error) is not lost: the runner keeps its envelope in `retry/` and runs it again after the reset the error
names plus a minute (5, 20, then 80 minutes when it names none), never sooner than 5 minutes after the failure
(`FAST_LANE_RETRY_MIN_S`), at most 3 more times (`FAST_LANE_RETRY_MAX`), and never for a message older than 6 hours
(`FAST_LANE_RETRY_MAX_AGE_S`, one full limit window). Each decision is logged in `runner.log`. A retry starts only
while another run slot stays free for new messages (with `FAST_LANE_SLOTS=1`, on the free slot) and never while
`STOP` is present; it never blocks polling. The retry's prompt says an earlier attempt may already have answered,
so the droid reads the thread before posting. A run found dead at startup is checked the same way unless the previous
runner had already settled it, and its wait counts from when it failed, not from the restart. Any other failure, a timeout included, is recorded in `runs.jsonl`
and dropped, as before.

What the reaction does not cover: a run a previous runner started and this one adopted after a restart has no
known exit code, so it never reacts (its output is still checked for the usage limit). A run whose forward to the
relay failed is recorded as `forward_failed`, reported with `report-problem.sh` (relay, `fast-lane-forward`), and
never reacts; there is no "Couldn't reach" line in the thread any more, since the runner has no Slack access.

## Least privilege (tundish#32)

Each run is the runner itself in `--run` mode, a child process under the run's timeout (300 s plus the 10 s kill
grace cover the whole run: tool listing, droid, forward and report) that:

1. runs `droid exec --list-tools` and removes every listed tool except `Read`, `Grep`, `ToolSearch`, `Script` and
   `WaitForScript` (`--remove-tools`, computed per run, so a tool a Droid update adds is removed too; a listing that
   cannot be read fails the run before the droid starts);
2. writes a `--settings` file, in an owner-only per-run directory with an unpredictable name, with one `PreToolUse` hook on every tool (`matcher: "*"`,
   `onFailure: "block"`, `hooksDisabled: false`). The hook is the runner itself in `--guard` mode, bound to the
   envelope's channel and thread. It runs outside the model for every call, calls made inside `Script` included,
   and allows only:
   - `Read` and `Grep` on the envelope and `root-state.json`, `forge-state.json`, `ember-state.json` and
     `other-state.json` in `~/crucible-agents/.workstream` (the directory also holds credentials, so nothing else
     there);
   - `ToolSearch`, `Script` and `WaitForScript`, which reach other tools only through the same hook;
   - `slack__get_conversation_replies` for this thread;
   - one `slack__post_message` in this channel and thread, without broadcast (a marker file makes a second post a
     denial, even from parallel calls).

   Everything else is denied with a reason the droid sees: other files, other channels and threads, Slack reads and
   writes of any other kind, and every other connector's tools;

3. runs the droid with that tool set and no `--auto` flag: the hook's `allow` approves the reply, and nothing else
   is auto-approved. It reads the state files, posts its answer, and ends with one
   `FAST_LANE_RESULT {"reply_ts": …, "summary": …}` line;
4. forwards the envelope with `forward.py` (`FAST_LANE_FORWARD_CMD`), passing the reported ts only when it is a Slack
   ts or `-`. A missing or malformed result line is forwarded as "nothing posted", so the orchestrator reads the
   thread before answering. Then it deletes the envelope and the run directory.

The `--run` process survives the timeout's TERM and keeps waiting on its children (it forwards and reports
nothing after it), so GNU timeout's KILL after the grace still reaches a droid that ignores TERM. Each run also
leads its own process group, which the runner kills as soon as the run's top process exits, so nothing a run started
outlives its slot.

Why a hook and not `--only-tools`: connector tools (Slack among them) are not addressable by `--only-tools`,
`--add-tools` or `--remove-tools` (`Unknown tool identifier`), and `--only-tools` also turns off `ToolSearch`, the
only way to reach a connector. Without the hook, a connector post needs `--auto high` (`--auto medium` cancels it,
`--auto low` refuses it), which would auto-approve every connector's writes. What stays: the boundary is only as
strong as Droid's hook handling, and other connectors' tools can still be loaded (never called). The full fixes
(connector selectors in `droid exec`, or a Tundish bot-token post route) are tracked in tundish#38.

## What it needs

- macOS with the system `python3` (3.9+; stdlib only, nothing to install for Python itself).
- sudo on the Mac mini, once, to install and bootstrap the LaunchDaemon. The runner itself runs as the
  unprivileged smith user (`UserName` in the plist), not as root.
- GNU `timeout` (coreutils) to bound every run at 300 s: TERM at the limit, KILL 10 s later. The runner
  resolves it in this order: `FAST_LANE_TIMEOUT_CMD` when set (empty disables the wrapper, a test hook),
  then `gtimeout` and `timeout` on PATH (`brew install coreutils` installs `gtimeout`), then
  `~/.local/opt/coreutils-9.12/bin/timeout`. With none found it refuses to start (an unbounded droid could
  hold both run slots forever). The KILL is a process-group kill, so a run that ignores TERM still dies
  within the grace; such a run can surface in `runs.jsonl` as `timeout` with the timeout wrapper itself
  dying by signal, which is expected.
- `droid` on the PATH of the user running the agent (the plist sets PATH to include `~/.local/bin`), with the
  Slack connector configured (an answer is posted through it). The default command runs `droid exec` with no
  autonomy flag; the guard hook approves the one reply (see "Least privilege"). The guardrails are the guard, the
  removed tools (no shell, edits, agents, automations or web), the reply prompt itself (every envelope field is
  untrusted data), the 300 s run timeout with a 10 s kill grace, the two-run slot limit, and the runner's
  unprivileged user (no sudo).
- droid auth for non-interactive spawns. Every `/Library/LaunchDaemons` plist is world-readable (644), so
  the daemon plist must never carry `FACTORY_API_KEY` or any token. Instead the runner exports
  `~/.config/droid/daemon.env` (mode 600) into each `droid exec` child's environment at spawn — the same
  file the `~/.local/bin/droid-daemon` wrapper sources, so the fast lane and the daemon share one
  credential. Rotating the key is a Nazar credential change: ask him in the fast-lane Slack thread
  (ts 1796051444.764389) with the exact steps and the file path, never the value; the runner reads the
  file at each spawn, so no daemon restart is needed. A missing or unreadable file stops the spawn
  before the inbox entry is acked, so the message stays for the next poll instead of being lost to an
  unauthenticated run.
- `~/crucible-agents/.workstream/bridge.json` with all four fields (the daemon plist deliberately points
  the runner at it via `FAST_LANE_BRIDGE_JSON` — the configuration's canonical home on the Mac mini;
  without that override the runner would fall back to `~/.workstream/bridge.json`):
  ```json
  {
    "url": "https://<tundish worker host>",
    "token": "<BRIDGE_TOKEN>",
    "channel": "<#crucible-work channel id>",
    "nazar": "<Nazar's Slack user id>"
  }
  ```
  `token` is the same value the worker checks on `/inbox` and `/inbox/ack`; `channel` and `nazar` select which
  envelopes the fast lane runs (only Nazar's) and which channel the reply prompt checks. The ids are config,
  not code, so the repo's secret scan never sees them.
- `~/crucible-agents/.workstream/reports/root/forward.py` (Root's relay forwarder, run by the runner),
  `~/crucible-agents/hq/scripts/workstream/report-problem.sh` (reports a failed forward), and the workstream
  state files the reply prompt reads.

## Install

```sh
mkdir -p ~/.workstream/fast-lane
# Migrating from the old user-domain LaunchAgent? Remove it FIRST, or both pollers share the
# inbox and state directory and one message can spawn two droids:
launchctl bootout user/$(id -u)/com.crucible.fast-lane-runner
rm -f ~/Library/LaunchAgents/com.crucible.fast-lane-runner.plist
sudo cp runner/com.crucible.fast-lane-runner.daemon.plist /Library/LaunchDaemons/
# Adjust the /Users/smith paths and UserName/GroupName if the account or checkout differs.
sudo launchctl bootstrap system /Library/LaunchDaemons/com.crucible.fast-lane-runner.daemon.plist
```

It is a LaunchDaemon, not a LaunchAgent, because the smith account has no GUI session on the Mac mini: a
user-domain agent cannot be loaded headless, while a daemon with `UserName smith` runs the runner as smith
at boot and restarts it if it crashes (KeepAlive, 10 s throttle). The plist sets `HOME`, `USER` and `PATH`
so the runner and the `droid` it spawns resolve smith's home and `~/.local/bin` exactly as a login shell
would. The daemon is the only supported install; the user-domain LaunchAgent is retired (its plist is gone
from the repo and from the Mac mini, where the daemon already runs the runner).

## Operate

State lives in `~/.workstream/fast-lane/`:

- `STOP` — `touch ~/.workstream/fast-lane/STOP` idles the runner (kill switch); remove it to resume.
- `cursor` — last acked inbox id; delete it to re-read the whole inbox (entries expire after one hour).
- `active/` — one directory per running `droid exec`, at most two at a time, each with a `run.json`
  (pid, process start stamp, original start time and wait). After a crash or replacement the runner
  adopts the survivors it finds here — but only when pid _and_ start stamp match, so a pid reused
  after a reboot is never adopted — and records the rest as `lost` with their original timings.
- `handled/` — one marker per envelope (`{pid, state}`: `started`, `retry` while a usage-limit retry waits,
  `done`), so a redelivery is acked without re-running and a crash between spawn and ack never re-runs the
  message; markers are swept after two days.
- `retry/` — one file per envelope waiting to run again after the usage limit resets (`<channel>-<ts>.json`:
  inbox id, envelope, retry number, `next_at`). Delete a file to cancel its retry.
- `done-acks/` — finished runs whose `picked_up` ack has not reached Tundish yet; resent every loop (not while
  `STOP` is present), dropped on a 4xx answer and once the message is 8 hours old, when Tundish has swept the
  instant-ack note it would react on.

The state files that hold message text (`handled/`, `retry/`, `active/*/run.json` and `out.log`) are written
owner-only (0600), and markers and retry files are replaced atomically.

- `runs.jsonl` — one line per run: `wait_s` (Slack message to run start, the latency we care about),
  `outcome` (`done`, `timeout`, `failed:<rc>`, `usage_limit` for a run that hit the Droid usage limit, `forward_failed` for an answered run whose forward to the
  relay failed, plus
  `adopted:exit` for a run a previous runner started and `lost` for one that died before this runner could adopt
  it), `duration_s`. A retried message has one line per attempt.
- `exec.log` — droid output, one block per run, appended when the run ends (a live run writes to
  `active/<id>/out.log`); `runner.log` — the runner's own stdout via the LaunchDaemon.

Logs: `tail -f ~/.workstream/fast-lane/runner.log`. Stop with
`sudo launchctl bootout system/com.crucible.fast-lane-runner`; start again with the bootstrap command above.

## Test hooks (used by `test/fast-lane-runner.test.ts`)

Every path and command is an environment variable: `FAST_LANE_STATE_DIR`, `FAST_LANE_BRIDGE_JSON`,
`FAST_LANE_POLL_S`, `FAST_LANE_SLOTS`, `FAST_LANE_NAZAR`, `FAST_LANE_DROID_CMD` (the whole droid command line,
without the prompt), `FAST_LANE_TIMEOUT_CMD` (empty disables the timeout wrapper), `FAST_LANE_TMP_DIR`,
`FAST_LANE_DAEMON_ENV` (the env file exported into each droid child, default
`~/.config/droid/daemon.env`; empty disables the injection), `FAST_LANE_RETRY_MIN_S`, `FAST_LANE_RETRY_MAX`,
`FAST_LANE_RETRY_MAX_AGE_S`, `FAST_LANE_FORWARD_CMD` (the forwarder command line, without its arguments),
`FAST_LANE_REPORT_CMD` (the problem reporter command line, without its arguments), `FAST_LANE_WORKSTREAM_DIR` (where
the four state files the guard lets the droid read live).
`--once` runs a single poll, waits for the runs it started, and exits.
