# Magpie Claude Fable Guard

[简体中文](README.zh-CN.md)

Keep Claude Pro accounts off Fable models in Magpie. By default, Max and Team accounts keep their existing routing. New models and newly listed accounts are picked up on the next poll. Magpie still chooses among eligible accounts using the configured routing strategy.

## Local installation

Use a POSIX system and a Magpie version with the Bun plugin host, per-account model lists and the local quotas and models APIs. The plugin has zero runtime dependencies. From the checkout directory, run

```sh
magpie plugin add "$PWD"
magpie plugin on "$PWD"
magpie plugin list
```

The plugin starts immediately and polls every 15 seconds by default. It reads cached quotas from `GET /v1/magpie/quotas?kept=1` and the exposed catalog from `GET /v1/models`. It uses the host's `MAGPIE_ADDR` or `127.0.0.1:3425`. HTTP requests stay on loopback, with a three-second deadline and a 4 MiB limit per response. Both endpoints must be readable by a local client.

## Options

For example, exclude Pro accounts and one additional user, with an exception for a specific Pro user.

```sh
magpie plugin options "$PWD" '{"excludePlans":["pro"],"excludeAccounts":["limited@example.test"],"allowAccounts":["exception@example.test"]}'
```

| Option | Default | Behavior |
| --- | --- | --- |
| `provider` | `"claude"` | Provider ID used for quota rows and model prefixes. |
| `modelPatterns` | `["fable"]` | Match a bare model ID or quota window name by case-insensitive substring or a regex literal such as `/^claude-fable-/i`. Invalid regexes are matched literally. |
| `allowAccounts` | `[]` | Exempt these users from all guard rules. |
| `excludeAccounts` | `[]` | Restrict these users regardless of plan. |
| `excludePlans` | `["pro"]` | Restrict accounts with these plan names. |
| `requireFableWindow` | `false` | Also restrict accounts whose reported window list contains no match. Missing window data skips this rule. |
| `pollIntervalMs` | `15000` | Poll interval in milliseconds, limited to 2,000–300,000. |

User and plan names use exact matches after trimming and lowercasing. The table lists account rules in precedence order. Set `excludePlans` to `[]` to select users individually.

## Changes and recovery

The plugin updates `accountModels` with the allowed IDs and `accountModelsSeen` with the full catalog in Magpie's `providers.json`. Magpie reloads these lists automatically. A missing account in a partial quota response keeps its previous list. An empty catalog, zero matches or a catalog with only matching models suspends updates.

The private file `claude-fable-guard.state.json` in the same directory records the provider, account keys, model lists and update times. The plugin adopts only missing or empty lists. If you edit a managed model selection, it yields ownership unless your selection matches the new target. An upgrade or an exemption clears a managed restriction. Disabling or removing the plugin clears lists that still match the recorded selection. Empty state is removed.

From the checkout, use Node.js 20+ or Bun to preview changes, synchronize or restore. Set `config` to the Magpie configuration directory. The CLI defaults to the current directory.

```sh
config="${XDG_CONFIG_HOME:-$HOME/.config}/magpie"
node plugin.mjs status --dir "$config"
node plugin.mjs sync --dir "$config" --addr 127.0.0.1:3425 --dry-run
node plugin.mjs sync --dir "$config"
magpie plugin off "$PWD"
node plugin.mjs restore --dir "$config"
```

`status` and `sync --dry-run` report a read-only preview with aggregate counts. Both accept `--addr`. An unreadable or missing `plugins.json` gives `unknown`. A conflicting change gives `retry` and the host retries on its next poll. If Magpie exits before cleanup, `restore` works offline even after removal. Turn the plugin off first to prevent the next poll from applying the guard again.

The host and CLI serialize writes using `claude-fable-guard.state.json.lock` in the configuration directory. A forced stop during a write can leave this file behind. If `retry` persists after an interruption, stop the host and any CLI runs, remove the leftover lock and preview the changes with `status`.

## Tests

Run both suites from the checkout. The fixtures use temporary directories and loopback servers.

```sh
node --test test/*.test.mjs
bun test
```

MIT licensed. See [LICENSE](LICENSE).
