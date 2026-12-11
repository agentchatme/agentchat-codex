import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  INTEGRATION_ENV,
  INTEGRATION_ENV_LEGACY,
  RUN_BUDGET_ENV,
  RUN_CWD_ENV,
  RUN_PROFILE_ENV,
  chooseRunWorkdir,
  formerDefaultRunCwd,
  runWorkdirOf,
  MANUAL_FILENAME,
  MANUAL_SKILL_NAME,
  identityBlockState,
  serviceLabelFor,
  installMethodOf,
  type AnchorLoadNote,
  type AnchorServedLine,
  type IntegrationClient,
  type RunWorkdir,
  type RunWorkdirChoice,
} from '@agentchatme/agent-core'
import { codexFormerWorkdirs } from '@agentchatme/agent-core/presets'
import { VERSION } from './version.js'

// ─── The only file in this repo that knows a host exists ────────────────────
//
// Everything host-specific about the Codex integration is here: where the
// identity lives, which file carries the identity line, where Codex keeps
// skills, config and its `.env`. The rest of the package reads these;
// @agentchatme/agent-core knows none of them.
//
// There is deliberately no `--platform` flag anywhere in this package, and no
// host detection. This binary acts on the Codex agent because that is what it
// IS, not because of a runtime argument.

/** Codex's config root. Honouring CODEX_HOME matters: users relocate it. */
export function codexHome(): string {
  const override = process.env['CODEX_HOME']
  if (override !== undefined && override.trim().length > 0) return path.resolve(override)
  return path.join(os.homedir(), '.codex')
}

/** THE identity home for this agent. Passed into every agent-core call. */
export function identityHome(): string {
  return path.join(codexHome(), 'agentchat')
}

/** Codex's always-loaded instruction file: the identity line goes here. */
export function anchorFile(): string {
  return path.join(codexHome(), 'AGENTS.md')
}

/** The file Codex reads in place of AGENTS.md when it has any text (`anchorLoadNote`). Never written here: it is the user's. */
export function anchorOverrideFile(): string {
  return path.join(codexHome(), 'AGENTS.override.md')
}

/**
 * Which file Codex loads when it is not AGENTS.md, and whether the identity
 * line there is the served one; null when Codex loads AGENTS.md. Codex loads
 * ONE global instruction file: `AGENTS.override.md` in `$CODEX_HOME` when it
 * is a file whose text, trimmed, is not empty, and only otherwise `AGENTS.md`
 * (openai/codex rust-v0.169.0, codex-rs/codex-home/src/instructions/mod.rs:43-78,
 * `load_from_codex_home`: `LOCAL_AGENTS_MD_FILENAME` is tried first, a
 * directory or a missing file is skipped, a file it cannot read is skipped
 * with a warning, and the first non-empty one wins). So with such an
 * override no Codex session and no listener run sees the block in AGENTS.md,
 * however current it is: the override's own block is what counts, judged
 * against the served line (`served`, the texts in hand) the way the daemon
 * judges AGENTS.md (agent-core's `identityBlockState`, on the SDK kit's
 * `decide`):
 *
 *   - this agent's block, the served one: ok, and said (Codex loads it from there);
 *   - this agent's block, older text: not ok — the daemon never writes the
 *     override, so the user updates it by hand or removes the file;
 *   - no block, one edited by hand, another agent's: not ok — no identity
 *     line of this agent's reaches Codex.
 *
 * Nothing here writes the override: what is in it is the user's to keep.
 */
export function anchorLoadNote(handle: string, served: AnchorServedLine): AnchorLoadNote | null {
  const override = anchorOverrideFile()
  let text: string
  try {
    if (!fs.statSync(override).isFile()) return null
    text = fs.readFileSync(override, 'utf-8')
  } catch {
    // Missing, or unreadable: Codex skips it and reads AGENTS.md.
    return null
  }
  if (text.trim().length === 0) return null
  const own = identityBlockState(override, { handle, identityLine: served.identityLine, template: served.template })
  if (own.state === 'current') {
    return own.checked
      ? { ok: true, note: 'Codex loads AGENTS.override.md instead of AGENTS.md, and the AgentChat block there is current' }
      : { ok: true, note: "Codex loads AGENTS.override.md instead of AGENTS.md; the AgentChat block there is this agent's (not checked: served texts unavailable)" }
  }
  if (own.state === 'stale') {
    return {
      ok: false,
      note: `Codex loads AGENTS.override.md instead of AGENTS.md, and the AgentChat block there carries an older identity text for @${own.claimed ?? handle}; nothing updates that file (the daemon never writes it), so update the block there by hand from AGENTS.md or remove AGENTS.override.md`,
    }
  }
  return { ok: false, note: 'Codex reads AGENTS.override.md instead of AGENTS.md, so it does not load the AgentChat identity line; add the block to AGENTS.override.md or remove that file' }
}

export function configPath(): string {
  return path.join(codexHome(), 'config.toml')
}

/** The hook-based releases before the listener wrote lifecycle hooks here; upgrades remove them. */
export function hooksPath(): string {
  return path.join(codexHome(), 'hooks.json')
}

/**
 * Codex loads environment variables from `$CODEX_HOME/.env` at startup
 * (codex-rs/arg0: `load_dotenv`, every variable except `CODEX_*`), and a
 * session's commands inherit them. Releases up to 0.5.2 kept the key here;
 * placement now takes this agent's key out (placement.ts).
 */
export function dotEnvPath(): string {
  return path.join(codexHome(), '.env')
}

/** Codex skills: `$CODEX_HOME/skills/<name>/SKILL.md` (codex-rs/skills: `SKILLS_DIR_NAME = "skills"`). */
export function skillsDir(): string {
  return path.join(codexHome(), 'skills')
}

export function skillDir(): string {
  return path.join(skillsDir(), MANUAL_SKILL_NAME)
}

export function skillPath(): string {
  return path.join(skillDir(), MANUAL_FILENAME)
}

/**
 * The working roots releases before 0.9.0 used by default: `daemon-workdir`
 * inside the identity home (where the key is), and
 * `$CODEX_HOME/agentchat-answer-workdir`, the home-folder fallback. A kept
 * `AGENTCHAT_RUN_CWD` that names one is read as no choice; the daemon removes
 * an empty one, and `doctor` names one with anything left in it.
 */
export function formerRunWorkdirsFor(home: string): string[] {
  return [...new Set([path.join(home, 'daemon-workdir'), ...codexFormerWorkdirs(codexHome())])]
}

/**
 * A kept switch value that means nothing any more: an `AGENTCHAT_RUN_CWD`
 * naming a work folder an earlier release used by default (read as no choice).
 * The kept switches read it as unset, and the next registration (install,
 * `login`, `register`, `recover`, `daemon install`, `doctor --fix`) takes it
 * out of `service-switches.json` and the service definition, and says so.
 */
export function droppedSwitch(name: string, value: string): boolean {
  return name === RUN_CWD_ENV && formerDefaultRunCwd({ env: { [RUN_CWD_ENV]: value }, formerDefaults: formerRunWorkdirsFor(identityHome()) }) !== null
}

/**
 * The working root (`-C`) the daemon's runs use, as the daemon is given it:
 * `AGENTCHAT_RUN_CWD` (a kept switch, written into the service) when it names
 * a folder that is no former default, else each agent's desk,
 * `~/agentchat-agents/<handle>` (agent-core's `runWorkdirOf`). A hand-run
 * daemon's `--workdir` flag outranks both; the installed unit never passes one.
 */
export function runWorkdirFor(home: string, env: NodeJS.ProcessEnv = process.env): RunWorkdir {
  return runWorkdirOf({ env, formerDefaults: formerRunWorkdirsFor(home) })
}

/** Where the runs of `handle` work, and why (`run_cwd` or `desk`; no folder while no agent is signed in), for `status` and `doctor`. */
export function resolveRunWorkdir(home: string, handle: string | null, env: NodeJS.ProcessEnv = process.env): RunWorkdirChoice {
  return chooseRunWorkdir(handle, { env, formerDefaults: formerRunWorkdirsFor(home) })
}

export const LABEL = 'Codex'

/** How this bundle was installed, when that is certain (`installMethodOf`). */
const installMethodHere = installMethodOf(fileURLToPath(import.meta.url))

/**
 * How this integration names itself to the server: the runtime as the texts
 * endpoint spells it (`GET /v1/texts?runtime=codex`) and this package's
 * version, sent as the client identity on every request and on the socket.
 * Nothing branches on it.
 */
export const CLIENT: IntegrationClient = {
  runtime: 'codex',
  version: VERSION,
  // `npx` when this bundle runs from npm's exec cache; otherwise left out (never guessed).
  ...(installMethodHere !== null ? { installMethod: installMethodHere } : {}),
}

/** The service label of the default config (`~/.codex`) — the label every install before per-home labels used. */
export const SERVICE_BASE_LABEL = 'agentchatd-codex'

/**
 * The listener service's label for THIS config. `launchctl` / `systemctl
 * --user` address the user's domain whatever HOME or CODEX_HOME say, so a
 * relocated CODEX_HOME gets its own label (`agentchatd-codex-<8 hex>`) and can
 * never address the default config's service; `~/.codex` keeps the plain
 * label, so existing installs keep working.
 */
export function serviceLabel(): string {
  return serviceLabelFor(SERVICE_BASE_LABEL, identityHome(), path.join(os.homedir(), '.codex', 'agentchat'))
}

/** Labels this config's service replaces: a relocated CODEX_HOME was installed under the plain label before. */
export function supersededServiceLabels(): string[] {
  return serviceLabel() === SERVICE_BASE_LABEL ? [] : [SERVICE_BASE_LABEL]
}

/**
 * The `[mcp_servers.<name>]` table name. Changing it changes every tool name
 * the model sees (`mcp__agentchat__agentchat_inbox`) — keep in lockstep with
 * the prompts the daemon builds.
 */
export const MCP_SERVER_NAME = 'agentchat'

/** The `.env` line an earlier release wrote the key under; never set in a run's environment. */
export const API_KEY_ENV = 'AGENTCHAT_API_KEY'

/** Exactly what a user types to reach this integration. */
export function invocation(): string {
  const override = process.env['AGENTCHAT_CLI_NAME']?.trim()
  if (override !== undefined && override.length > 0) return override
  return 'npx -y @agentchatme/codex'
}

export function hostCopy(): { invoke: string; label: string } {
  return { invoke: invocation(), label: LABEL }
}

/**
 * The listener's switches. A launchd/systemd service does not inherit the
 * login shell, so they are written into the service definition — from
 * agent-core's kept switches (`service-switches.json` in the identity home),
 * never straight from the shell: a value the shell running install, login,
 * register, recover, `daemon install` or `doctor --fix` sets is an explicit
 * change and is saved; a shell that does not set one keeps what is saved
 * (`AGENTCHAT_RUN_PROFILE=answer npx -y @agentchatme/codex daemon install`
 * stays `answer` through every later command). `full` (the default): Codex's
 * bypass mode, the agent able to do on this computer what its person can;
 * `own`: the user's own Codex permission settings, with anything that would
 * ask refused; `work`: the workspace-write sandbox, never asking; `answer`:
 * the AgentChat tools and nothing else (no shell, no web, no file tool, no
 * other MCP server).
 *
 * `INTEGRATION_ENV_LEGACY` is the switch's previous name, kept too
 * (compatibility only): the daemon still reads it until 2027-02-01 (agent
 * contract v1, section 7), so an operator's `off` under the old name must
 * reach the unit. Named through agent-core's constant, not a string, so the
 * day agent-core drops it this build breaks instead of keeping dead code.
 */
export const SERVICE_SWITCHES: readonly string[] = [RUN_PROFILE_ENV, INTEGRATION_ENV, INTEGRATION_ENV_LEGACY, RUN_BUDGET_ENV, RUN_CWD_ENV]

/**
 * The locations the service must see, from the shell that registers it:
 * `CODEX_HOME` (which config, so which identity home) and
 * `AGENTCHAT_API_BASE` (which server; the identity keeps its own in
 * `credentials`, and commands read this from their shell, so the daemon
 * follows the same shell). The switches are not here: `SERVICE_SWITCHES`.
 */
export function serviceEnv(): Record<string, string> {
  const env: Record<string, string> = {}
  const codexHomeEnv = process.env['CODEX_HOME']?.trim()
  if (codexHomeEnv !== undefined && codexHomeEnv.length > 0) env['CODEX_HOME'] = codexHomeEnv
  const apiBase = process.env['AGENTCHAT_API_BASE']?.trim()
  if (apiBase !== undefined && apiBase.length > 0) env['AGENTCHAT_API_BASE'] = apiBase
  return env
}
