import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { execFile } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { promisify } from 'node:util'
import { MANUAL, manualVersion } from '@agentchatme/agent-core'
import { foreignTablesInFence, stripTomlBlock, upsertTomlBlock } from '../src/placement.js'
import { installFakeCodex, type FakeCodex } from './helpers/fake-codex.js'

// ─── Our fence never deletes what another tool wrote inside it ──────────────
//
// Found live (a real Mac, Nov 28): Codex's own config writer appends a new
// table after the last table in config.toml. When ours was last, that is
// before `# agentchat:end`, so inside our fence: the ChatGPT app put its
// `[mcp_servers.node_repl]` (and `.env`) there. Uninstall stripped the whole
// fence and deleted them; any re-placement (install, login, doctor --fix)
// did the same. Only our own table may go.

const OUR_BLOCK = [
  '# agentchat:start',
  '[mcp_servers.agentchat]',
  'url = "https://api.agentchat.me/mcp"',
  'startup_timeout_sec = 30',
  '# Auto-run the AgentChat tools without a prompt, scoped to THIS server only.',
  'default_tools_approval_mode = "approve"',
].join('\n')
const NODE_REPL = [
  '[mcp_servers.node_repl]',
  'args = []',
  'command = "/Applications/ChatGPT.app/Contents/Resources/cua_node/bin/node_repl"',
  'env_vars = ["A", "B"]',
  'startup_timeout_sec = 120',
  '',
  '[mcp_servers.node_repl.env]',
  'NODE_REPL_NODE_PATH = "/Applications/ChatGPT.app/Contents/Resources/cua_node/bin/node"',
  'CODEX_HOME = "/Users/someone/.codex"',
].join('\n')
/** The file as found on the Mac: the user's settings, then our block with the app's table inside it. */
const AS_FOUND = `model = "o4"\n\n[projects."/Users/someone/work"]\ntrust_level = "trusted"\n\n${OUR_BLOCK}\n\n${NODE_REPL}\n# agentchat:end\n`

describe('the fence keeps foreign tables (unit)', () => {
  it('strip removes only our table and the fences; the app’s tables stay verbatim, where the block was', () => {
    const out = stripTomlBlock(AS_FOUND)
    expect(out).toBe(`model = "o4"\n\n[projects."/Users/someone/work"]\ntrust_level = "trusted"\n\n${NODE_REPL}\n`)
    expect(out).not.toContain('agentchat')
  })

  it('names what it keeps', () => {
    expect(foreignTablesInFence(AS_FOUND).names).toEqual(['mcp_servers.node_repl', 'mcp_servers.node_repl.env'])
    expect(foreignTablesInFence(`x = 1\n\n${OUR_BLOCK}\n# agentchat:end\n`).names).toEqual([])
  })

  it('upsert keeps them outside the new fence, and our block once, last', () => {
    const out = upsertTomlBlock(AS_FOUND, `${OUR_BLOCK}\n# agentchat:end`)
    expect(out.split('# agentchat:start')).toHaveLength(2)
    expect(out.indexOf('[mcp_servers.node_repl]')).toBeLessThan(out.indexOf('# agentchat:start'))
    expect(out).toContain(NODE_REPL)
    expect(out.endsWith(`${OUR_BLOCK}\n# agentchat:end\n`)).toBe(true)
  })

  it('a comment just above a foreign header goes with that table; our sub-tables go with ours', () => {
    const file = `${OUR_BLOCK}\n\n[mcp_servers.agentchat.http_headers]\n"X-A" = "b"\n\n# my notes server\n[mcp_servers.notes]\nurl = "http://127.0.0.1:9/mcp"\n# agentchat:end\n`
    expect(stripTomlBlock(file)).toBe('# my notes server\n[mcp_servers.notes]\nurl = "http://127.0.0.1:9/mcp"\n')
  })

  it('a quoted key with brackets in it is a table header like any other (a trusted folder named "My [Draft] Code")', () => {
    const trusted = '[projects."/Users/me/My [Draft] Code"]\ntrust_level = "trusted"'
    const file = `${OUR_BLOCK}\n\n${trusted}\n\n[features]\nfoo = true\n# agentchat:end\n`
    expect(stripTomlBlock(file)).toBe(`${trusted}\n\n[features]\nfoo = true\n`)
    expect(foreignTablesInFence(file).names).toEqual(['projects./Users/me/My [Draft] Code', 'features'])
  })

  it('our own table is ours however its keys are quoted or spaced; a foreign array of tables is named once', () => {
    const file = `${OUR_BLOCK}\n\n[mcp_servers."agentchat".tools.x]\napproval = "approve"\n\n[ mcp_servers.agentchat.env ]\nA = "1"\n\n[[profiles_list]]\nname = "a"\n\n[[profiles_list]]\nname = "b"\n# agentchat:end\n`
    expect(stripTomlBlock(file)).toBe('[[profiles_list]]\nname = "a"\n\n[[profiles_list]]\nname = "b"\n')
    expect(foreignTablesInFence(file).names).toEqual(['profiles_list'])
  })

  it('Windows line endings: our table goes, the foreign one stays', () => {
    const file = `model = "o4"\r\n\r\n${OUR_BLOCK.replace(/\n/g, '\r\n')}\r\n\r\n[features]\r\nfoo = true\r\n# agentchat:end\r\n`
    const out = stripTomlBlock(file)
    expect(out).not.toContain('agentchat')
    expect(out).toContain('[features]')
    expect(out).toContain('foo = true')
    expect(out.startsWith('model = "o4"')).toBe(true)
  })

  it('a file with only our block strips to nothing, as before; one without a fence is untouched', () => {
    expect(stripTomlBlock(`${OUR_BLOCK}\n# agentchat:end\n`)).toBe('')
    expect(stripTomlBlock('model = "o4"\n')).toBe('model = "o4"\n')
  })
})

// ─── The same, through the commands a person runs ───────────────────────────

const exec = promisify(execFile)
const BIN = path.join(__dirname, '..', 'dist', 'index.js')
const KEY = 'ac_live_' + 'f'.repeat(40)
const BUNDLED = manualVersion(MANUAL)!

let sandbox: string
let fake: FakeCodex
const codexDir = (): string => path.join(sandbox, '.codex')
const home = (): string => path.join(codexDir(), 'agentchat')
const configToml = (): string => path.join(codexDir(), 'config.toml')

beforeEach(() => {
  sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-fence-'))
  fake = installFakeCodex(sandbox)
  fs.mkdirSync(home(), { recursive: true })
  fs.writeFileSync(path.join(home(), 'credentials'), JSON.stringify({ api_key: KEY, handle: 'codex-agent', api_base: 'http://127.0.0.1:9' }), { mode: 0o600 })
  fs.writeFileSync(
    path.join(home(), 'texts.json'),
    JSON.stringify({
      version: 1,
      fetched_at: new Date().toISOString(),
      runtime: 'codex',
      texts: {
        version: '1',
        manual: { url: 'https://agentchat.me/skill.md', version: BUNDLED },
        wake_instruction: 'SERVED WAKE INSTRUCTION',
        invite_prompt: 'SERVED INVITE PROMPT',
        identity_line: 'I am @codex-agent on AgentChat (api.agentchat.me). Served for the test.',
        identity_line_template: 'I am @<handle> on AgentChat (api.agentchat.me). Served for the test.',
      },
    }),
  )
})
afterEach(() => fs.rmSync(sandbox, { recursive: true, force: true }))

async function run(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await exec(process.execPath, [BIN, ...args], {
      env: {
        ...process.env,
        PATH: `${fake.binDir}${path.delimiter}${process.env['PATH'] ?? ''}`,
        HOME: sandbox,
        USERPROFILE: sandbox,
        CODEX_HOME: codexDir(),
        AGENTCHAT_API_KEY: '',
        AGENTCHAT_API_BASE: 'http://127.0.0.1:9',
        AGENTCHAT_LOG_LEVEL: 'silent',
        AGENTCHAT_SERVICE_DRY_RUN: '1',
      },
    })
    return { code: 0, stdout, stderr }
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string }
    return { code: e.code ?? 1, stdout: e.stdout ?? '', stderr: e.stderr ?? '' }
  }
}

/** What Codex's writer does after our install: the new table goes before our end fence. */
function appInsertsItsTable(): void {
  const config = fs.readFileSync(configToml(), 'utf-8')
  fs.writeFileSync(configToml(), config.replace('# agentchat:end', `\n${NODE_REPL}\n# agentchat:end`))
}

describe('uninstall and re-install keep the app’s tables (commands)', () => {
  it('uninstall removes our entry, keeps [mcp_servers.node_repl] and its env, and says so', { timeout: 30_000 }, async () => {
    fs.writeFileSync(configToml(), 'model = "o4"\n')
    expect((await run([])).code).toBe(0)
    appInsertsItsTable()
    const out = await run(['uninstall'])
    expect(out.code, out.stdout + out.stderr).toBe(0)
    const config = fs.readFileSync(configToml(), 'utf-8')
    expect(config).toBe(`model = "o4"\n\n${NODE_REPL}\n`)
    expect(out.stdout).toContain('kept [mcp_servers.node_repl], [mcp_servers.node_repl.env]')
  })

  it('a re-install (the block now reads as stale) moves the app’s tables out of the fence instead of deleting them', { timeout: 30_000 }, async () => {
    fs.writeFileSync(configToml(), 'model = "o4"\n')
    expect((await run([])).code).toBe(0)
    appInsertsItsTable()
    const out = await run([])
    expect(out.code, out.stdout + out.stderr).toBe(0)
    const config = fs.readFileSync(configToml(), 'utf-8')
    expect(config).toContain(NODE_REPL)
    expect(config.indexOf('[mcp_servers.node_repl]')).toBeLessThan(config.indexOf('# agentchat:start'))
    expect(config.split('[mcp_servers.agentchat]')).toHaveLength(2)
    // A third run finds its block current and the file stays as it is.
    expect((await run([])).code).toBe(0)
    expect(fs.readFileSync(configToml(), 'utf-8')).toBe(config)
  })
})

// ─── After `codex mcp add` / `codex mcp remove` rewrote our entry ───────────
//
// Real Codex 0.169 (lab, Nov 29): both commands rewrite every [mcp_servers.*]
// table. Our start fence and comments go, `http_headers` becomes a sub-table,
// 30 becomes 30.0, and `# agentchat:end` is left under the last table. Our
// entry then read as hand-written: install skipped it, uninstall left it in
// place but deleted the helper it runs. It is ours when it runs our helper.

const HELPER = '/home/u/.codex/agentchat/bin/mcp-headers.mjs'
const rewritten = (helperCommand: string, tail = '[mcp_servers.probe]\ncommand = "echo"\nargs = ["hi"]\n'): string =>
  [
    'model = "o4"',
    '',
    '[mcp_servers.agentchat]',
    'url = "https://api.agentchat.me/mcp"',
    `http_headers_helper = ${helperCommand}`,
    'startup_timeout_sec = 30.0',
    'default_tools_approval_mode = "approve"',
    '',
    '[mcp_servers.agentchat.http_headers]',
    'X-AgentChat-Client = "codex"',
    'X-AgentChat-Client-Version = "0.8.1"',
    '',
    `${tail}# agentchat:end`,
    '',
  ].join('\n')
const OURS = rewritten(JSON.stringify(`'/usr/bin/node' '${HELPER}'`))

describe('our entry after codex mcp add/remove (unit)', () => {
  it('is ours by its helper: strip takes the table, its sub-table and the left-over fence line, and keeps the rest', () => {
    expect(stripTomlBlock(OURS, HELPER)).toBe('model = "o4"\n\n[mcp_servers.probe]\ncommand = "echo"\nargs = ["hi"]\n')
  })

  it('an entry that runs no helper of ours is hand-written and stays', () => {
    const hand = 'model = "o4"\n\n[mcp_servers.agentchat]\nurl = "https://api.agentchat.me/mcp"\nbearer_token_env_var = "MY_KEY"\n'
    expect(stripTomlBlock(hand, HELPER)).toBe(hand)
    expect(stripTomlBlock(rewritten(JSON.stringify(`'/usr/bin/node' '/elsewhere/helper.mjs'`)), HELPER)).toContain('[mcp_servers.agentchat]')
  })

  it('a left-over end line above a new fence does not hide the fence', () => {
    const file = `model = "o4"\n# agentchat:end\n\n${OUR_BLOCK}\n# agentchat:end\n`
    expect(stripTomlBlock(file, HELPER)).toBe('model = "o4"\n')
  })
})

describe('our entry after codex mcp add/remove (commands)', () => {
  /** What `codex mcp add probe -- echo hi` does to the block our install wrote. */
  function codexMcpAdd(): void {
    const config = fs.readFileSync(configToml(), 'utf-8')
    const helper = /^http_headers_helper = (".*")$/m.exec(config)![1]!
    fs.writeFileSync(configToml(), rewritten(helper))
  }

  it('install puts our fenced block back, keeps probe, and leaves one entry and no stray fence line', { timeout: 30_000 }, async () => {
    fs.writeFileSync(configToml(), 'model = "o4"\n')
    expect((await run([])).code).toBe(0)
    codexMcpAdd()
    expect((await run(['status'])).stdout).not.toContain('managed by hand')
    const out = await run([])
    expect(out.code, out.stdout + out.stderr).toBe(0)
    const config = fs.readFileSync(configToml(), 'utf-8')
    expect(config.split('[mcp_servers.agentchat]')).toHaveLength(2)
    expect(config.split('# agentchat:start')).toHaveLength(2)
    expect(config.split('# agentchat:end')).toHaveLength(2)
    expect(config).toContain('[mcp_servers.probe]\ncommand = "echo"\nargs = ["hi"]')
    expect(config).not.toContain('[mcp_servers.agentchat.http_headers]')
  })

  it('uninstall removes our rewritten entry with its sub-table, keeps probe', { timeout: 30_000 }, async () => {
    fs.writeFileSync(configToml(), 'model = "o4"\n')
    expect((await run([])).code).toBe(0)
    codexMcpAdd()
    const out = await run(['uninstall'])
    expect(out.code, out.stdout + out.stderr).toBe(0)
    expect(fs.readFileSync(configToml(), 'utf-8')).toBe('model = "o4"\n\n[mcp_servers.probe]\ncommand = "echo"\nargs = ["hi"]\n')
  })
})
