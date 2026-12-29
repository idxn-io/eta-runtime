# Eta

Eta is an event-driven LLM agent runtime. It was previously named **µOrchestrator** (`uorchestrator`). Config lived under `~/.uorchestrator`; the current runtime uses `~/.eta` and `eta.json`.

This repository is the runtime. A local agent process (for example Helix) boots Eta, loads a JSON or JavaScript config, and talks to users through channel plugins.

## What it does

- Routes inference across Anthropic and OpenAI-compatible providers
- Keeps each conversation in an isolated session with JSONL persistence and compaction
- Runs a tool loop (files, shell, web, memory, scheduler, and more)
- Accepts messages from Telegram, a local browser UI, IRC (shortwave), and an optional mesh of Eta instances
- Supervises the runtime with an optional watchdog process

## Architecture

Components talk through a typed event bus. Providers, sessions, tools, and channels stay isolated from each other and are wired together at boot from config.

The mesh is an optional hub-and-spoke channel for connecting more than one Eta instance over a private network. Bind the hub to a private interface, not a public address.

## Requirements

- Node.js 20 or newer
- npm
- API keys for the providers you enable

## Install

```bash
git clone https://github.com/idxn-io/eta-runtime.git
cd eta-runtime
npm ci
npm run build
```

## Configure

Copy the example config and edit it:

```bash
cp eta.example.json eta.json
```

Required JSON fields: `id`, `model`, `contextWindow`, `workspaceDir`, `sessionsDir`, `providers`, `channels`.

Notes for the JSON loader in `src/main.ts`:

- `workspaceDir` and `sessionsDir` must be absolute paths. `~` is not expanded.
- API keys and bot tokens are read as literal strings. Environment-variable interpolation is not applied to `eta.json`.
- Keep real secrets out of git. `eta.json` is gitignored.

A JavaScript entry point (`eta.js`) can call `boot()` with an `EtaConfig` object and read keys from the environment. That file is operator-owned and is not shipped in this repo.

Minimal example (browser channel only):

```json
{
  "id": "my-agent",
  "name": "My Agent",
  "model": "sonnet",
  "contextWindow": 131072,
  "workspaceDir": "/home/you/.eta/workspace",
  "sessionsDir": "/home/you/.eta/sessions",
  "providers": [
    {
      "id": "anthropic",
      "type": "anthropic",
      "apiKey": "ANTHROPIC_API_KEY_HERE",
      "defaultModel": "claude-sonnet-4-5"
    }
  ],
  "aliases": {
    "sonnet": "claude-sonnet-4-5"
  },
  "channels": [
    {
      "type": "browser",
      "enabled": true,
      "token": "change-me-in-production",
      "port": 3737
    }
  ]
}
```

Create the workspace and put persona files there (`SOUL.md`, `AGENTS.md`, and so on) if you list them in `persona.contextFiles`.

## Run

```bash
node dist/main.js ./eta.json
```

If you omit the path, the process looks for `./eta.json`.

Open the browser channel at `http://127.0.0.1:3737` when that channel is enabled.

## systemd

`eta.service` and `src/watchdog/watchdog.service` are templates. Edit `User`, `WorkingDirectory`, `ExecStart`, and `ReadWritePaths` for your machine, then:

```bash
sudo cp eta.service /etc/systemd/system/eta.service
sudo systemctl daemon-reload
sudo systemctl enable --now eta.service
```

Default data directories resolve from `$HOME/.eta` when `HOME` is set, otherwise from the current user's home directory.

## Tests

```bash
npm test
```

The NVIDIA NIM integration tests in `src/__tests__/integration.test.ts` run only when `NIM_API_KEY` is set.

## Layout

```
src/main.ts           CLI entry
src/runtime/          boot, agent loop, config types
src/core/             event bus
src/providers/        model router and adapters
src/sessions/         session store and compaction
src/tools/            tool registry and core tools
src/channels/         Telegram, browser, shortwave, mesh
src/scheduler/        cron jobs and heartbeats
src/watchdog/         process supervisor
eta.example.json      sanitized starter config
eta.service           systemd unit template
```

Public boot API:

```ts
import { boot } from './dist/runtime/boot.js';

const { shutdown } = await boot('./eta.json');
```

`boot()` also accepts an `EtaConfig` object. Types are exported from `src/runtime/index.ts`.

## License

MIT. See [LICENSE](LICENSE).
