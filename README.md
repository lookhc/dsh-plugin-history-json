# @lookhc/dsh-history-json

English | [中文](README.zh.md)

Opt-in, per-session DeepSeek request/response JSON history logger. Every model call is intercepted and written as JSON — the complete request and the assembled answer — under the session's working directory in `his_<sessionId>/`. New sessions default **off**; use `/history-log` to toggle, with the enabled state persisted per working directory.

## Install

This package is a `dsh.bundle`, installed with `dsh plugin add`. It is **not published to npm**, so install from git or a local path:

> **Note for git installs:** pnpm ≥ 10 blocks `prepare` build scripts by default, so `dsh plugin add git+...` can stall on the build step until you allow the package's build under `allowBuilds` in the profile's `pnpm-workspace.yaml` (the exact key pnpm prints when it blocks).

```sh
# from git (the repo is public; just run it)
dsh plugin add git+https://github.com/lookhc/dsh-plugin-history-json.git
# or from a local path
dsh plugin add ./dsh-plugin-history-json
```

> After install, you can toggle the plugin's `disabled` in your profile's `cordis.patch.yml` to enable/disable it **without restarting dsh** (DSH's config hot-reload watches that file). A restart is only needed once, right after the first install, to mount the plugin.

Or mount it manually in `cordis.patch.yml`:

```yaml
- id: history-json
  name: '@lookhc/dsh-history-json'
```

## Output layout

```
<working directory>/
├── his_<sessionId>/
│   ├── 000001_req.json   # first request (complete request)
│   ├── 000001_ans.json   # first answer (assembled blocks + usage + finish)
│   ├── 000002_req.json
│   ├── 000002_ans.json
│   └── ...
└── .dsh-history-log.json  # per-session toggle state
```

- The sequence number increments per session, zero-padded to 6 digits, so lexical order is chronological order.
- `_req.json`: the complete harness request (`provider` / `model` / `system` / `tools` / `temperature` / `maxTokens` / `messages` …), i.e. the exact input the DeepSeek adapter serializes to `/chat/completions`.
- `_ans.json`: the assembled answer (`blocks` text/reasoning/tool-calls, `usage`, `finish` reason; plus `replayState` raw JSON when the adapter provides it).

## Toggle

| Command | Effect |
|---|---|
| `/history-log on` | Start recording the current session |
| `/history-log off` | Stop recording the current session |
| `/history-log status` | Show current state and output directory |

- New sessions default to **off**.
- The enabled state is written to `<working directory>/.dsh-history-log.json` and restored after restart.

## Configuration

```yaml
- id: history-json
  name: '@lookhc/dsh-history-json'
  config:
    defaultEnabled: false   # initial value for new sessions; defaults to false
```

## Build

```sh
pnpm install
pnpm build      # tsc + tsdown, produces lib/index.js and lib/invariant.js
pnpm test       # vitest
```

## Known limitations

- Only model calls carrying a `sessionId` are recorded (all loop-built conversation requests carry one; a few hand-built one-shot calls may not).
- The request is captured at the harness layer rather than as DeepSeek wire bytes; the answer is reassembled from the stream, not a verbatim SSE replay.
- No retrieval/replay UI: history is only written as JSON files on disk.
