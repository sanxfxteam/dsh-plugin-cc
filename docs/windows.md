# Windows

Verified on Windows 11 with Node 22.24, pnpm 10.14 and 12.29, and `@deepseek-ai/dsh@0.1.1-rc.2`. WSL counts as Linux; nothing on this page applies there.

## What you need

Node >= 22.19, pnpm, and a `DEEPSEEK_API_KEY`. `/dsh:setup` installs the CLI with pnpm here, not npm: npm 10 and 11 did not finish resolving dsh's dependency tree within ten minutes, pnpm takes under a minute.

## Stored lockfiles

dsh pins its own packages but takes about 500 others by version range, so any of their releases can change what a fresh install gets, and some did break it (see the cordis row below). On Windows, setup therefore installs from lockfiles stored in the plugin, `scripts/lock/`:

- the CLI: `pnpm install --frozen-lockfile` from `lock/cli/` into `<plugin data>/npm-<lock id>`. pnpm links packages there by absolute path, so each lock set gets its own folder; the config switches to it once it has installed, and the previous folder is then removed.
- the `cc` profile: setup writes `lock/cc/`'s `package.json`, `pnpm-workspace.yaml` and `pnpm-lock.yaml` into `$DSH_HOME/profiles/cc` and runs `dsh plugin --profile cc install --frozen-lockfile`. The `cc` profile belongs to this plugin: a plugin you added to it by hand is removed.

The lock id is a hash of those six files. `/dsh:check` reports an install made from another lock set, or a profile whose `pnpm-lock.yaml` changed, as not ready; `/dsh:setup` reinstalls it once.

If the frozen install fails, setup keeps the install that works and names both pnpm versions, yours and the one in `lock/lock.json`. Updating pnpm usually fixes it. `/dsh:setup --unlocked` installs without the lockfiles instead (resolved now, so untested versions); `/dsh:check` accepts that install and says it is unlocked, and the next plain `/dsh:setup` goes back to the lockfiles.

**Updating the lockfiles** (maintainers, after changing `HARNESS_NPM_VERSION`, `HARNESS_LIBRARY_PINS` or the SDK peer specs): with pnpm >= 10.16 first on PATH, run `node scripts/refresh-locks.mjs` from the repository root. It resolves only versions published at least a day earlier: pnpm 11 and later refuse younger packages by default, even from a frozen lockfile. `tests/setup.test.mjs` checks that the stored files match the pins. Then bump the plugin version and run `/dsh:setup` and `/dsh:check` on a Windows machine.

## What the sandbox stops

dsh runs shell commands under a write-restricted Windows token. That token blocks creating, changing and renaming files, but a command can still **delete** files in any folder where your account has Full Control, which includes everything under `C:\Users\<you>`. This was tested on dsh 0.1.1-rc.2 and 0.3.0-rc.2, and the plugin cannot fix it. What it does instead:

| Run | What the model gets | What can happen to your files |
|---|---|---|
| read-only: `review`, `critique`, `run` without `--write` | file reading and search. The PowerShell and workflow tools are off, because both run code the model wrote | nothing is written or deleted |
| `--write`: `run --write`, `delegate` | file reading, search, `edit` and `write`. No PowerShell, workflow or Code Mode tool | files inside the repository are created and changed; nothing outside it, except the temp folder, which dsh's file tools also allow |

### Write runs have no shell

In this copy `--write` is file edits only, on every platform, and differs from upstream on purpose (upstream's `--write` includes the shell). The unattended overlay of a write run disables `tool-bash`, `tool-pwsh` and `tool-workflow` and sets the tool registry to `mode: native`, so Code Mode's `run_code` never mounts. dsh's file tools check that each path resolves inside the workspace (or the temp folder) before writing; without a shell nothing can delete files elsewhere, and dsh never puts its permission entry on the repository. The calling Claude runs builds, tests and git afterwards, and reviews the diff.

- Write runs are on by default. A team can turn them off for a repository: set `"DSH_CC_NO_WRITE": "1"` in the `env` of its `.claude/settings.json`, and every `--write` (including `/dsh:delegate`'s) is refused before anything starts.
- One-shot only: `--write` with `--session`, `--resume` or `import` is refused, because a dsh session keeps the permissions it started with. A session run is also refused while a broker started with write access by an older version is live (`/dsh:stop --broker`).
- Refused when the bridge state folder (`<plugin data>/state` from `$DSH_CC_PLUGIN_DATA` or `$CLAUDE_PLUGIN_DATA`, or the temp-folder fallback) is in the temp folder or the workspace: dsh's file tools may write both, and the run's overlays live there.
- After the run the bridge compares `.git/hooks`, `.git/config`, a worktree's `.git` file and `.claude/` with what they were before; any change fails the run and names the files.
- To check a machine: `scripts/probe-write-mode.ps1` runs one write run in a throwaway repository and reports GO or NO-GO (see the script header).

A read-only run therefore cannot run `git log` or a test suite on Windows. `review` and `critique` are not affected: the bridge collects the diff itself.

In a read-only run, `minimal` keeps `glob`, `grep` and `read` instead of a shell and `str_replace_editor`, and `anchored-standard` starts with those three. A write run (any platform) adds `edit` and `write`.

dsh documents two more gaps: folders writable by Everyone and FAT-formatted drives are not protected at all.

dsh's shell sandbox adds a permission entry to every file in the repository, and leaves it there. Write runs in this copy have no shell, so they do not; the probe script checks it with `icacls`.

## How it differs inside

| | macOS / Linux | Windows |
|---|---|---|
| Starting programs | run directly | `lib/launch.mjs` reads npm and pnpm `.cmd` launchers and starts the program behind them: Node refuses to start a `.cmd`, and going through `cmd.exe` would corrupt arguments |
| dsh wrapper | `bin/dsh` | `bin/dsh.cmd` |
| Prompts over 12,000 characters | command line | a temporary `--patch` file, deleted after the run (a Windows command line stops at 32,767 characters) |
| Broker address | socket file in the temp folder | named pipe `\\.\pipe\dsh-cc-<hash>` |
| Stopping a run | SIGTERM, then SIGKILL | `taskkill /T /F` |
| cordis libraries | newest version dsh accepts | `HARNESS_LIBRARY_PINS`, the versions dsh 0.1.1-rc.2 was released with, in the CLI and the `cc` profile. The ones published on 2026-12-12 stop it from starting |
| Dependency tree | resolved at install | the stored lockfiles (above) |
