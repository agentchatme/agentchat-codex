import * as fs from 'node:fs'
import * as path from 'node:path'
import {
  alwaysOnOptedOut,
  agentLockDir,
  alwaysOnState,
  createIdentityCommands,
  DEFAULT_API_BASE,
  describeRunProfileOrigin,
  describeServiceSwitches,
  describeSwitchOrigin,
  switchReading,
  fetchServedTexts,
  foldersLeft,
  hostedMcpUrl,
  integrationDisabledBy,
  INTEGRATION_ENV,
  integrationStatusAge,
  isRunProfile,
  hostIdentityOf,
  newerRelease,
  probeHostedMcp,
  readAlwaysOnInstalledVersion,
  readCredentials,
  readIntegrationStatus,
  recordOfferDeclined,
  renderAnchorBlock,
  renderDeclinedBlock,
  removeEmptyFolders,
  resolveRunProfile,
  RUN_CWD_ENV,
  RUN_PROFILE_ENV,
  sameFolder,
  SWITCH_CHANGE_HINT,
  workdirExposesHome,
  writeOfferAt,
  type DoctorCheck,
  type DoctorContext,
  type DoctorOpts,
  type HostProfile,
  type IntegrationUnservable,
  type ListenerEnsure,
  type PlacementReport,
  type RunProfile,
  type ServedManual,
  type ServiceSwitches,
  type StatusContext,
} from '@agentchatme/agent-core'
import { deniedAncestorOf } from '@agentchatme/agent-core/presets'
import { CLIENT, identityHome, anchorFile, anchorLoadNote, codexHome, formerRunWorkdirsFor, invocation, LABEL, resolveRunWorkdir } from './host.js'
import { checkPlacement, hostedToolsProblem, placeAll, placementMark, placementProblemOf, skillPresent, unplaceIdentity, type PlacementIdentity } from './placement.js'
import { CodexRunner, codexIsLoggedIn, deskOf, inspectCodexRuntime, profileNote, profileSummary } from './runner.js'
import { keptSwitches, listenerServiceCurrent, ensureListenerService, type EnsureResult } from './service.js'
import { VERSION } from './version.js'
import { homeIdentity } from './home-identity.js'

// ─── This agent, described once ─────────────────────────────────────────────
//
// register / login / recover / status / logout / doctor are a contract with the
// AgentChat server, so the flows live in @agentchatme/agent-core and this file
// only says which agent they act on and how to PLACE for it: every time the key
// changes, `.env` gets the new key, the MCP block is refreshed, the manual is
// brought to the version the served texts announce and the identity line
// rewritten.

/** What the served texts say for the identity block: the line for this agent and the template an unmarked block is recognised by. */
export interface ServedIdentityTexts {
  readonly identityLine: string | null
  readonly identityLineTemplate: string | null
}

const NO_IDENTITY_TEXTS: ServedIdentityTexts = { identityLine: null, identityLineTemplate: null }

export function currentPlacementIdentity(texts: ServedIdentityTexts = NO_IDENTITY_TEXTS): PlacementIdentity | null {
  const identity = homeIdentity(identityHome())
  if (identity === null || identity.handle === null) return null
  return { handle: identity.handle, apiKey: identity.apiKey, apiBase: identity.apiBase, identityLine: texts.identityLine, identityLineTemplate: texts.identityLineTemplate }
}

/**
 * The identity plus what the served texts say for it — the identity line and
 * the manual they announce — fetched now, else from the identity-home cache,
 * else null. Without an identity nothing is fetched (the texts need a key):
 * the manual is then unannounced, so an existing skill is kept as it is.
 */
export async function currentServedPlacement(): Promise<{ identity: PlacementIdentity | null; manual: ServedManual | null }> {
  const identity = currentPlacementIdentity()
  if (identity === null) return { identity: null, manual: null }
  const loaded = await fetchServedTexts({ home: identityHome(), apiKey: identity.apiKey, apiBase: identity.apiBase, client: CLIENT })
  return {
    identity: { ...identity, identityLine: loaded?.texts.identity_line ?? null, identityLineTemplate: loaded?.texts.identity_line_template ?? null },
    manual: loaded?.texts.manual ?? null,
  }
}

const profile: HostProfile = {
  label: LABEL,
  id: 'codex',
  client: CLIENT,
  home: identityHome,
  anchorFile,
  // Codex reads a non-empty AGENTS.override.md instead: its block is what status, doctor and the daemon judge; never written.
  anchorLoadNote,
  invocation,
  renderAnchor: renderAnchorBlock,
  isWired: skillPresent,
  // agent-core fetches the served texts (cache fallback) once and hands over
  // the identity line and the manual they announce. Placing needs no
  // template: the block is found by its fences and replaced in place.
  place: async (handle, apiKey, identityLine, manual) => {
    const identity = homeIdentity(identityHome())
    const steps = await placeAll({ handle, apiKey, apiBase: identity?.apiBase ?? 'https://api.agentchat.me', identityLine, identityLineTemplate: null }, manual)
    // With the hosted tools not in place, the setup verdict says so and no listener is registered over it.
    return { lines: steps.map((s) => `  ${s.status === 'failed' ? 'FAILED' : s.name}: ${s.detail}`), problem: placementProblemOf(steps) }
  },
  // The listener service, after every key change and on `doctor --fix`: never over the person's opt-out, never a downgrade.
  ensureListener: () => listenerEnsureOf(ensureListenerService()),
  // The runtime this integration serves and its version (X-AgentChat-Platform `host`), from its own `--version`.
  host: async () => hostIdentityOf('codex', (await inspectCodexRuntime(codexHome())).detail),
  // agent-core resolves the identity BEFORE it clears the credential: only a
  // key that came from the credential file is this agent's to take out of .env.
  unplace: (identity) => unplaceIdentity(identity?.source === 'file' ? identity.apiKey : null).map((s) => `  ${s.name}: ${s.detail}`),
  // Only while it is installed (the skill, what `isWired` asks): after `uninstall`
  // there is nothing left to remove, and the hint would say there is.
  logoutHints: () => (skillPresent() ? [`To remove the integration too, run \`${invocation()} uninstall\`.`] : []),
  extraDoctorChecks: async (ctx: DoctorContext): Promise<DoctorCheck[]> => {
    const runtime = await runtimeChecks()
    return [
      ...runtime,
      ...(await placementChecks(ctx.fix === true, ctx, ctx.manual)),
      serviceCheck(ctx.fix === true),
      workdirCheck(ctx.fix === true),
      profileCheck(),
      switchesCheck(),
      // The runner's own gate needs a working, signed-in Codex first (and a working root: an agent); the checks above say when it is not.
      ...(runtime.every((c) => c.verdict === 'PASS') && runSettings().workdir !== null ? [await preflightCheck()] : []),
      integrationCheck(),
      ...[leaseCheck()].filter((c): c is DoctorCheck => c !== null),
      // Last of the checks, so the shared doctor's setup verdict is the last line and its exit code the command's.
      await hostedMcpReachCheck(),
    ]
  },
  // The shared status already fetched the served texts once; the placement
  // checks reuse the identity line, its template and the announced manual
  // rather than fetching `/v1/texts` again.
  extraStatus: async (ctx: StatusContext): Promise<PlacementReport> => {
    const identity = currentPlacementIdentity(ctx)
    const lines = ['Placement:', ...checkPlacement(identity, ctx.manual).map((c) => `  ${placementMark(c)} ${c.name}: ${c.detail}`)]
    // What a peer-started run may do, and where that comes from (set here, saved, the installed service's, or the default).
    const workdir = workdirCheck(false)
    lines.push(`  ${workdir.verdict === 'PASS' ? '✓' : '✗'} runs start in: ${workdir.detail}`)
    const settings = runSettings()
    lines.push(`  ${settled(settings) ? '✓' : '✗'} reply runs: ${settings.profile}${profileNote(settings.profile)} (${profileOrigin(settings)})`)
    const others = settings.switches.readings.filter((r) => r.name !== RUN_PROFILE_ENV && r.value !== null).map(describeSwitchOrigin)
    if (others.length > 0) lines.push(`  switches kept for the service: ${others.join('; ')}`)
    if (identity) {
      const reach = await hostedMcpReachCheck()
      lines.push(`  ${reach.verdict === 'PASS' ? '✓' : '✗'} hosted MCP: ${reach.detail}`)
    }
    // What keeps runs from having this agent's tools: the setup verdict's `tools_missing`.
    return { lines, problem: hostedToolsProblem(identity) }
  },
}

function concise(value: string): string {
  return value.replace(/\s+/g, ' ').trim().slice(0, 180)
}

async function runtimeChecks(): Promise<DoctorCheck[]> {
  const runtime = await inspectCodexRuntime(codexHome())
  if (!runtime.ok) {
    return [
      { name: 'codex-cli', verdict: 'FAIL', detail: runtime.detail },
      { name: 'codex-auth', verdict: 'FAIL', detail: 'cannot check until the Codex CLI works' },
    ]
  }
  const auth = await codexIsLoggedIn(codexHome())
  return [
    { name: 'codex-cli', verdict: 'PASS', detail: concise(runtime.detail) },
    { name: 'codex-auth', verdict: auth.ok ? 'PASS' : 'FAIL', detail: auth.ok ? 'Codex is signed in; headless runs can start' : concise(auth.detail) },
  ]
}

async function placementChecks(fix: boolean, texts: ServedIdentityTexts, manual: ServedManual | null): Promise<DoctorCheck[]> {
  const identity = currentPlacementIdentity(texts)
  // doctor --fix: another agent's identity block is refused, not replaced.
  if (fix) await placeAll(identity, manual, 'repair')
  return checkPlacement(identity, manual)
    .filter((c) => c.name !== 'identity') // the shared doctor already reports the identity line
    .map((c) => ({
      name: c.name === 'mcp' ? 'hosted-mcp' : c.name,
      verdict: c.verdict ?? (c.ok ? 'PASS' : c.name === 'legacy' ? 'WARN' : identity ? 'FAIL' : 'WARN'),
      detail: c.ok ? c.detail : `${c.detail} — run \`${invocation()}${fix ? '' : ' doctor --fix'}\``,
    }))
}

/** One MCP `initialize` with the key: can this agent's tools be reached from here? */
export async function hostedMcpReachCheck(): Promise<DoctorCheck> {
  const identity = currentPlacementIdentity()
  if (identity === null) return { name: 'hosted-mcp-reach', verdict: 'WARN', detail: 'no identity — nothing to probe with' }
  const probe = await probeHostedMcp({ apiKey: identity.apiKey, apiBase: identity.apiBase, client: CLIENT, clientName: '@agentchatme/codex doctor', clientVersion: VERSION })
  return probe.ok
    ? { name: 'hosted-mcp-reach', verdict: 'PASS', detail: `initialize ok${probe.serverName ? ` (${probe.serverName}${probe.serverVersion ? ` ${probe.serverVersion}` : ''})` : ''}` }
    : { name: 'hosted-mcp-reach', verdict: 'FAIL', detail: probe.error ?? `HTTP ${probe.status ?? '?'}` }
}

/**
 * The listener service as it is. `doctor --fix` has already registered it
 * (agent-core's shared doctor calls `ensureListener`), so this only reads.
 */
function serviceCheck(fix: boolean): DoctorCheck {
  const home = identityHome()
  if (alwaysOnOptedOut(home)) return { name: 'service', verdict: 'PASS', detail: 'disabled by the user (`daemon install` re-enables)' }
  if (!listenerServiceCurrent()) {
    if (fix) return { name: 'service', verdict: 'FAIL', detail: `still missing or stale after the repair — run \`${invocation()} daemon install\`` }
    return { name: 'service', verdict: 'WARN', detail: `service, durable daemon bundle or version marker is missing/stale — run \`${invocation()} doctor --fix\`` }
  }
  const state = alwaysOnState(home)
  const installed = readAlwaysOnInstalledVersion(home)
  const which = installed !== null && newerRelease(installed, VERSION) ? `registered by a newer release (${installed}), left as it is` : `service definition and daemon bundle match ${VERSION}`
  return { name: 'service', verdict: state === 'down' ? 'FAIL' : 'PASS', detail: `${state}; ${which}` }
}

/**
 * The profile and working root runs use. The kept switches say what the
 * service is written with (agent-core: set in this shell, else saved, else
 * what the installed service carried, else the default); the working root is
 * the agent's desk unless `AGENTCHAT_RUN_CWD` names another (none while no
 * agent is signed in). The daemon's own status file says what it runs now,
 * and is what is shown once it has written one. `differs` names what the next
 * install, login, register, recover, `daemon install` or `doctor --fix` would
 * change: a value this shell sets, or a kept value the daemon does not run yet.
 */
function runSettings(): { profile: RunProfile; workdir: string | null; handle: string | null; differs: string | null; switches: ServiceSwitches } {
  const switches = keptSwitches()
  const handle = homeIdentity(identityHome())?.handle ?? null
  let workdir: string | null = null
  try {
    workdir = resolveRunWorkdir(identityHome(), handle, switches.env).workdir
  } catch {
    // A handle that names no folder: no desk.
    workdir = null
  }
  const kept = { profile: resolveRunProfile(switches.env), workdir }
  const status = readIntegrationStatus(identityHome())
  if (status === null || !isRunProfile(status.profile)) return { ...kept, handle, differs: null, switches }
  const recorded = { profile: status.profile, workdir: status.workdir ?? kept.workdir }
  const changes = [
    recorded.profile !== kept.profile ? `profile ${kept.profile}` : null,
    recorded.workdir !== null && kept.workdir !== null && path.resolve(recorded.workdir) !== kept.workdir ? `working root ${kept.workdir}` : null,
  ].filter((c): c is string => c !== null)
  return { ...recorded, handle, differs: changes.length > 0 ? changes.join(' and ') : null, switches }
}

/** ` (the daemon's; … the next registration would set …)` when the daemon does not run the kept settings. */
function settingsNote(settings: ReturnType<typeof runSettings>): string {
  return settings.differs !== null ? ` (the daemon's, from its status; the next install, login, register, recover, \`daemon install\` or \`doctor --fix\` would set ${settings.differs})` : ''
}

/**
 * Whether the profile shown is what is kept and written: the daemon runs it,
 * the switches file reads, and no value set in this shell is waiting for the
 * next registration.
 */
function settled(settings: ReturnType<typeof runSettings>): boolean {
  return settings.differs === null && settings.switches.unreadable === null && switchReading(settings.switches, RUN_PROFILE_ENV).source !== 'set_here'
}

/**
 * Where the profile shown comes from: the kept switch (`AGENTCHAT_RUN_PROFILE=answer,
 * saved 2026-12-02`), or, when the daemon runs something else, that and what
 * is kept, which the next registration writes.
 */
function profileOrigin(settings: ReturnType<typeof runSettings>): string {
  const origin = describeRunProfileOrigin(settings.switches)
  return settings.differs === null ? origin : `the daemon's, from its status; kept: ${origin}; the next install, login, register, recover, \`daemon install\` or \`doctor --fix\` would set ${settings.differs}`
}

/** The runner the daemon builds, for the settings it runs with (`runSettings`), its hosted server's URL pinned as the daemon pins it; null while there is no working root (no agent). */
function daemonRunner(settings: ReturnType<typeof runSettings> = runSettings()): CodexRunner | null {
  if (settings.workdir === null) return null
  const apiBase = homeIdentity(identityHome())?.apiBase ?? DEFAULT_API_BASE
  const handle = settings.handle
  return new CodexRunner({ codexHome: codexHome(), identityHome: identityHome(), workdir: settings.workdir, profile: settings.profile, pinMcpUrl: hostedMcpUrl(apiBase), ...(handle !== null ? { handle } : {}) })
}

/** Where runs start, in words: `~/agentchat-agents/<handle>, this agent's own folder`, or the folder AGENTCHAT_RUN_CWD names. */
function workdirWords(settings: ReturnType<typeof runSettings>): string {
  const runner = daemonRunner(settings)
  if (runner === null) return "this agent's own folder (~/agentchat-agents/<handle>), made when it signs in"
  const dir = runner.workdir()
  const desk = deskOf(settings.handle)?.dir
  return desk !== undefined && sameFolder(dir, desk) ? `${dir}, this agent's own folder` : dir
}

/**
 * The run's working root: by default the agent's desk,
 * `~/agentchat-agents/<handle>`, outside `$CODEX_HOME` and the identity home.
 * One that is the home folder or contains it is no run's: runs work in the
 * desk instead. One that contains `$CODEX_HOME` holds the key (`.env`,
 * `agentchat/credentials`), which an answer run's `apply_patch` could then
 * read. The working roots releases before 0.9.0 used by default are removed
 * when empty (here on `--fix`, and by the daemon); one with anything left in
 * it is named.
 */
export function workdirCheck(fix: boolean = false): DoctorCheck {
  const settings = runSettings()
  const workdir = settings.workdir
  const note = settingsNote(settings)
  const desk = deskOf(settings.handle)?.dir ?? '~/agentchat-agents/<handle>'
  if (workdir === null) return { name: 'run-workdir', verdict: 'PASS', detail: workdirWords(settings) }
  const repair = `point AGENTCHAT_RUN_CWD at a folder of its own (or set it to ${desk}, this agent's own folder), then \`${invocation()} daemon install\``
  if (workdirExposesHome(workdir)) {
    return {
      name: 'run-workdir',
      verdict: 'WARN',
      detail: `${workdir}${note} is your home folder or contains it — runs start in ${desk}, this agent's own folder, instead; ${repair}`,
    }
  }
  if (deniedAncestorOf(codexHome(), [workdir]) !== null) {
    const what = path.resolve(workdir) === codexHome() ? 'is $CODEX_HOME' : `contains ${codexHome()}`
    return { name: 'run-workdir', verdict: 'WARN', detail: `${workdir}${note} ${what}, where the key is (.env, agentchat/credentials): a run working there can read it — ${repair}` }
  }
  const former = formerRunWorkdirsFor(identityHome())
  const removed = fix ? removeEmptyFolders(former, workdir) : []
  const left = foldersLeft(former, workdir)
  // A kept AGENTCHAT_RUN_CWD that names a former default is read as no choice, and the next registration drops it: said, so the kept switch does not mislead.
  const dropped = (settings.switches.dropped ?? []).find((d) => d.name === RUN_CWD_ENV)
  const notes = [
    ...(dropped !== undefined ? [`the kept ${RUN_CWD_ENV}=${dropped.value} names a former default, so it is read as no choice (\`${invocation()} doctor --fix\` or the next install drops it)`] : []),
    ...(removed.length > 0 ? [`removed the empty former default ${removed.join(', ')}`] : []),
    // Not broken: a folder runs no longer use, with what an earlier run left in it.
    ...left.map((dir) => {
      let empty = false
      try {
        empty = fs.readdirSync(dir).length === 0
      } catch {
        /* unreadable: said as not empty */
      }
      return empty ? `the former default ${dir} is empty and no longer used (\`${invocation()} doctor --fix\` removes it)` : `the former default ${dir} is no longer used and still holds files: move what you want to keep, then delete it`
    }),
  ]
  return { name: 'run-workdir', verdict: 'PASS', detail: `${workdirWords(settings)}${note}${notes.length > 0 ? `; ${notes.join('; ')}` : ''}` }
}

/**
 * What a run started by a peer's message may do, in plain words, and where it
 * starts. A WARN only for what is not right: a kept value the daemon does not
 * run yet. `own`: Codex's sandboxes never restrict reads, so a run's shell can
 * read the key file (said, as a fact). `answer`: the AgentChat tools and
 * nothing else; `$CODEX_HOME/AGENTS.md` is still in its context.
 */
export function profileCheck(): DoctorCheck {
  const settings = runSettings()
  const origin = profileOrigin(settings)
  const verdict = settled(settings) ? 'PASS' : 'WARN'
  const where = workdirWords(settings)
  if (settings.profile === 'answer') {
    const root = daemonRunner(settings)?.workdir() ?? 'its working root'
    return {
      name: 'run-profile',
      verdict,
      detail: `answer: the AgentChat tools only — no shell, no web, no file tool (apply_patch reads ${root} alone and writes nothing), no other MCP server, no project AGENTS.md; ${anchorFile()} is still in its context (${origin})`,
    }
  }
  const readsKey = settings.profile === 'own' ? `; Codex's sandboxes never restrict reads, so a run's shell can read ${path.join(identityHome(), 'credentials')}` : ''
  return { name: 'run-profile', verdict, detail: `${settings.profile}: ${profileSummary(settings.profile)} (runs start in ${where}${readsKey}; ${origin})` }
}

/**
 * The switches kept for the service (`service-switches.json`): each one that
 * has a value and where it came from, and how one changes. WARN when the file
 * cannot be read (the run profile is then `answer`).
 */
export function switchesCheck(): DoctorCheck {
  const switches = keptSwitches()
  const lines = describeServiceSwitches(switches)
  if (switches.unreadable !== null) return { name: 'switches', verdict: 'WARN', detail: `${lines.join('; ')} — ${SWITCH_CHANGE_HINT}` }
  return { name: 'switches', verdict: 'PASS', detail: `${lines.length > 0 ? lines.join('; ') : 'none set: each switch is at its default'} (${switches.file}) — ${SWITCH_CHANGE_HINT}` }
}

/**
 * The runner's own preflight: the gate the daemon applies before it holds the
 * socket, in its exact words. For an answer run that includes the listing of
 * Codex's MCP servers (`codex mcp list --json` with the answer flags, from the
 * run's working root): a server no `-c` key can switch off (a `.` in its name)
 * stops answer runs. Like the daemon, it creates the working root when there
 * is none.
 */
export async function preflightCheck(): Promise<DoctorCheck> {
  const runner = daemonRunner()
  if (runner === null) return { name: 'run-preflight', verdict: 'PASS', detail: 'not checked: no agent is signed in here, so runs have no working root yet' }
  const pre = await runner.preflight()
  return pre.ok
    ? { name: 'run-preflight', verdict: 'PASS', detail: 'the daemon can start a run (the runner\'s preflight passes)' }
    : { name: 'run-preflight', verdict: 'FAIL', detail: `no run starts: ${pre.detail ?? 'the runner\'s preflight failed'}` }
}

function integrationCheck(): DoctorCheck {
  const home = identityHome()
  if (readCredentials(home) === null) return { name: 'integration', verdict: 'PASS', detail: 'no identity — the daemon idles by design' }
  const status = readIntegrationStatus(home)
  if (status === null) return { name: 'integration', verdict: 'WARN', detail: 'no status written yet — the daemon has not run, or is still starting' }
  // Every daemon rewrites its status while it runs — one standing by or waiting to serve again too — so an old file is a daemon that is down.
  const age = integrationStatusAge(status) ?? Number.POSITIVE_INFINITY
  if (age > 3 * 60_000) return { name: 'integration', verdict: 'FAIL', detail: `status last written ${Math.round(age / 60_000)} min ago — the daemon is not running` }
  if (status.socket === 'off') return { name: 'integration', verdict: 'PASS', detail: `${integrationDisabledBy(keptSwitches().env) ?? INTEGRATION_ENV}=off — resident, holding no socket` }
  // A home that cannot serve gave the agent up (no socket, no run): what it said and what clears it,
  // as the shared `runs` check above says it in full.
  const gaveUp = status.unservable ?? null
  if (gaveUp !== null) return { name: 'integration', verdict: 'FAIL', detail: gaveUpLine(gaveUp) }
  // One agent, one listener: another daemon (the CLI listener, say) serves this agent from its own home.
  const standby = status.standby ?? null
  if (standby !== null) {
    return {
      name: 'integration',
      verdict: 'WARN',
      detail: `standing by — ${standby.home ?? 'another identity home'}${standby.pid !== null ? ` (pid ${standby.pid})` : ''} serves this agent; this daemon holds no socket and starts no run while it does, and takes over when it stops`,
    }
  }
  if (status.socket === 'ready') {
    const texts = status.texts?.source ?? 'none'
    // The daemon's own recheck after runs that did not get done (the `runs` check above is its FAIL).
    const failing = status.runs_failing ?? null
    if (failing !== null) {
      return { name: 'integration', verdict: 'WARN', detail: `socket ready, but runs are failing: ${failing.reason} (since ${failing.since}, ${failing.runs_missed} run(s) missed)` }
    }
    return {
      name: 'integration',
      verdict: texts === 'none' ? 'WARN' : 'PASS',
      detail: `socket ready (acks on receipt), ${status.wakes} wake(s), ${status.runs_started} run(s) (${status.runs_ok} ok), texts ${texts === 'server' ? 'served' : texts === 'cache' ? 'from cache' : 'NOT fetched yet'}, profile ${status.profile}${profileNote(status.profile)}`,
    }
  }
  // Not serving for another reason, in the daemon's own words (not connecting yet, say).
  return { name: 'integration', verdict: 'WARN', detail: `socket ${status.socket}${status.last_error ? ` — ${status.last_error}` : ''}` }
}

/**
 * Why this home gave its agent up and what clears it (the engine's
 * `unservable`): a refused key until a sign-in the server accepts; runs failing
 * (given up only to a healthy listener that was waiting) until a runtime check
 * passes. Either way it takes the agent back whenever no other listener holds it.
 */
export function gaveUpLine(gaveUp: IntegrationUnservable): string {
  return gaveUp.reason === 'key_refused'
    ? `this home gave the agent up: the server refuses its key (${gaveUp.detail}); signing in again here (\`${invocation()} login\` or \`recover\`) clears this at once — or log out here if another home serves the agent; it looks again at ${gaveUp.retry_at}`
    : `this home gave the agent up to another listener that was waiting: ${gaveUp.detail} (since ${gaveUp.since}); a runtime check that passes clears this (next at ${gaveUp.retry_at}, every 60 s), and it takes the agent back whenever no other listener holds it`
}

/** Lock renewals that failed (the engine's `lease_errors`): a lock that cannot be renewed for 45 s is given up. Null when none did. */
function leaseCheck(): DoctorCheck | null {
  const errors = readIntegrationStatus(identityHome())?.lease_errors ?? null
  if (errors === null || errors.count === 0) return null
  return {
    name: 'locks',
    verdict: 'WARN',
    detail: `${errors.count} lock renewal(s) failed${errors.last ? ` (last: ${errors.last})` : ''}; a lock that cannot be renewed for 45 s is given up — check that ${identityHome()} and ${agentLockDir()} are there and writable`,
  }
}

/** What `ensureListenerService` did, as the engine's setup flow reads it. */
export function listenerEnsureOf(result: EnsureResult): ListenerEnsure {
  return { outcome: result.outcome, detail: result.outcome === 'opted_out' ? null : (result.detail ?? null), ...(result.notes !== undefined ? { notes: result.notes } : {}) }
}

const commands = createIdentityCommands(profile)

/** Persist a declined setup offer so the always-loaded AGENTS.md does not nag. */
export function runNotNow(): number {
  const home = identityHome()
  recordOfferDeclined(home)
  try {
    // Never over a block that is not the offer: a block the user wrote stays.
    const written = writeOfferAt(anchorFile(), renderDeclinedBlock({ invoke: invocation(), label: LABEL }))
    if (written.action === 'kept') console.log(`Recorded; ${written.detail}`)
  } catch (err) {
    console.error(`Recorded, but could not update ${path.basename(anchorFile())}: ${String(err)}`)
    return 1
  }
  console.log([`Noted — ${LABEL} will not ask about AgentChat again.`, `Changed your mind? ${invocation()} register --email <email> --handle <handle>`].join('\n'))
  return 0
}

/** `status` prints the shared lines, then this host's placement checks and the hosted-MCP probe (`extraStatus`, one texts fetch for both). */
export const { runRegister, runLogin, runRecover, runLogout, runStatus, confirmSetup, reportSetup } = commands

/** `doctor`: the shared checks, this host's (the hosted-tools probe last among them), then the setup verdict. */
export const runDoctor = (opts: DoctorOpts = {}): Promise<number> => commands.runDoctor(opts)

export type { RegisterOpts, DoctorOpts } from '@agentchatme/agent-core'
