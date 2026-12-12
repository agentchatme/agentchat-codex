import { parseArgs } from 'node:util'
import * as path from 'node:path'
import * as fs from 'node:fs'
import { hostedMcpUrl, log, resolveRunProfile, ensureInstallId, readRememberedHost, removeEmptyFolders, sessionNoteScriptPath, telemetryOff, writeSessionNotePointer, type IntegrationClient, type RunWorkdir } from '@agentchatme/agent-core'
import { describeCodexProfile } from '@agentchatme/agent-core/presets'
import { runIntegration, type RunnerFactory, type RunnerIdentity } from '@agentchatme/agent-core/daemon'
import { anchorFile, anchorLoadNote, CLIENT, codexHome, formerRunWorkdirsFor, identityHome, LABEL, runWorkdirFor, skillPath } from './host.js'
import { CodexRunner, runPointer } from './runner.js'

// ─── The integration daemon binary ──────────────────────────────────────────
//
// A SEPARATE bundle from the CLI: `ws` is CommonJS and reaches for `require`
// at runtime, and a service should run a script whose entire job is to serve.
//
// The host is a compile-time fact here exactly as it is in the CLI: this file
// imports Codex's runner and Codex's home, and cannot name another coding
// agent. A run's prompt is the server's text for that run — the prompt for
// one conversation (one run per conversation that owes a reply), the invite
// prompt, or from an older server the wake instruction for the whole tray —
// fetched for the `codex` runtime (`GET /v1/texts?runtime=codex`, tool names
// already spelled `mcp__agentchat__agentchat_inbox` for `[mcp_servers.agentchat]`;
// codex-rs/core/src/tools/handlers/mcp.rs: `mcp__` prefix, `__` delimiter),
// then one pointer to the skill — the one line only this package knows — in
// the profiles whose runs can open it (`runPointer`: an answer run has no file
// tool and no web), naming the manual's address as the texts in hand announce
// it. Two placements follow the same texts from then on: the skill file
// follows the manual they announce (`manualPath`: synced at daemon start and
// whenever the texts change, and retried while it is not the announced
// version), and this agent's identity block in `$CODEX_HOME/AGENTS.md` follows
// the served identity line (`anchorPath`: only this agent's own block, under
// the engine's rules; none is created, and one edited by hand or another
// agent's is left as it is). For Codex that block is the only way the
// identity line reaches a run:
// Codex loads AGENTS.md into every run, answer runs included, and the preset
// hands a run no identity line of its own.
//
// The runner is built per identity (a `RunnerFactory`), so every run pins
// `mcp_servers.agentchat.url` to the hosted server of the agent the daemon
// serves (`pinMcpUrl`): no other config layer Codex reads — a trusted
// project's `.codex/config.toml` among them — can point the agentchat server,
// and the key its bearer variable carries, anywhere else. A new sign-in builds
// a new runner. Its runs start at that agent's desk
// (`~/agentchat-agents/<handle>`, unless AGENTCHAT_RUN_CWD names another
// folder); building it is also when a former default working root (inside the
// identity home, before 0.9.0) is removed if it is empty.

/**
 * What the daemon names itself with on every request and on the socket's
 * hello: this integration, the home's install id (none under
 * AGENTCHAT_TELEMETRY=off) and the runtime's version as a command last read
 * it (`readRememberedHost`: the daemon does not run `--version` before it
 * starts). The service runs a copy in the identity home, so no install
 * method is known here.
 */
function daemonClient(home: string): IntegrationClient {
  const installId = telemetryOff() ? null : ensureInstallId(home)
  const host = readRememberedHost(home)
  const { installMethod: _method, ...client } = CLIENT
  return { ...client, ...(installId !== null ? { installId } : {}), ...(host !== null ? { host } : {}) }
}

/**
 * The session-start note reads the notes file of the folder this agent's runs
 * start in: the daemon, which knows that folder, keeps the pointer on it
 * (install and `doctor --fix` write it too). Only where the note is installed
 * (its script is there). Never fails the daemon.
 */
function followSessionNote(home: string, handle: string, workdir: string): void {
  try {
    if (!fs.existsSync(sessionNoteScriptPath(home))) return
    const file = path.join(workdir, 'AGENTS.md')
    if (writeSessionNotePointer(home, { handle, file })) log.info(`the session-start note now reads ${file}`)
  } catch (err) {
    log.warn(`could not update the session-start note's pointer: ${err instanceof Error ? err.message : String(err)}`)
  }
}

async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  let values: { home?: string | undefined; workdir?: string | undefined }
  try {
    ;({ values } = parseArgs({
      args: argv,
      allowPositionals: true,
      options: { home: { type: 'string' }, workdir: { type: 'string' } },
    }))
  } catch (err) {
    console.error(String(err instanceof Error ? err.message : err))
    console.error('Usage: agentchat-daemon [--home <dir>] [--workdir <dir>]')
    return 1
  }

  const home = values.home !== undefined ? path.resolve(values.home) : identityHome()
  const workdir: RunWorkdir = values.workdir !== undefined ? path.resolve(values.workdir) : runWorkdirFor(home)
  const profile = resolveRunProfile()
  const factory = {
    // The runner's own name and label (`CodexRunner.name`, `.label`), for status before any identity is known.
    name: 'codex',
    label: LABEL,
    // What its runs may do, as status says it before any identity is known (the runner's `profileLine` after).
    profileLine: describeCodexProfile(profile),
    create: (identity: RunnerIdentity) => {
      const former = removeEmptyFolders(formerRunWorkdirsFor(identity.home), identity.workdir)
      if (former.length > 0) log.info(`removed the empty former working root(s) ${former.join(', ')}: runs start at ${identity.workdir} now`)
      const runner = new CodexRunner({ codexHome: codexHome(), identityHome: identity.home, workdir: identity.workdir, profile, pinMcpUrl: hostedMcpUrl(identity.apiBase), handle: identity.handle })
      followSessionNote(identity.home, identity.handle, runner.workdir())
      return runner
    },
  }
  // Assigned, not written in place: the pinned engine's RunnerFactory may not know `label` yet.
  const runner: RunnerFactory = factory

  return await runIntegration({
    home,
    workdir,
    profile,
    runner,
    client: daemonClient(home),
    manualPointer: runPointer(profile, skillPath()),
    // The skill follows the manual the served texts announce.
    manualPath: skillPath(),
    // This agent's identity block in AGENTS.md follows the served identity line;
    // a non-empty AGENTS.override.md, which Codex reads instead, is judged and said with every follow.
    anchorPath: anchorFile(),
    anchorLoadNote,
  })
}

main().then(
  (code) => {
    process.exitCode = code
  },
  (err) => {
    console.error(String(err instanceof Error ? (err.stack ?? err.message) : err))
    process.exitCode = 1
  },
)
