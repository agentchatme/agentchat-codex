import { describe, expect, it } from 'vitest'
import { HOOKS_ANCHOR_COMMENT, withHooksAnchor, withoutHooksAnchor, ownFencedBlock, TOML_END, TOML_START } from '../src/placement.js'

// ─── Where Codex's hook trust lands in config.toml ──────────────────────────
//
// After the person trusts a hook, Codex records it with one edit of
// `hooks.state` (tui/src/hooks_rpc.rs → config/batchWrite, Upsert), applied by
// core/src/config/edit.rs with toml_edit 0.24: `descend(["hooks"], Create)`
// finds the `hooks` table or appends an implicit one to the root, then
// `parent["state"] = <a new explicit table>`, whose entries are new tables too
// (app-server config_manager_service.rs `toml_value_to_item`). A new table has
// no position; toml_edit's DocumentMut Display walks the tables depth-first in
// key order, gives a table without a position the position last seen
// (`last_position`), sorts stably by it, and prints the file's trailing
// comment last. No Rust toolchain here, so this is a model of exactly those
// rules (toml_edit v0.24.0 encode.rs and parser/document.rs, codex rust-v0.173.0),
// checked against what the lab saw: with our block last, the trust lands
// inside it. The live check is the lab's.

interface Table {
  explicit: boolean
  position: number | null
  hasValues: boolean
  children: Map<string, Table>
}

const table = (explicit: boolean, position: number | null, hasValues = false): Table => ({ explicit, position, hasValues, children: new Map() })

/** Parse table headers (dotted paths, in file order) the way toml_edit's parser builds its tree. */
function parse(headers: { path: string[]; values?: boolean }[]): Table {
  const root = table(true, null)
  let position = 0
  let pending: { parent: Table; key: string; t: Table } | null = null
  const finish = (): void => {
    if (pending !== null) pending.parent.children.set(pending.key, pending.t)
    pending = null
  }
  for (const header of headers) {
    finish()
    let parent = root
    for (const key of header.path.slice(0, -1)) {
      if (!parent.children.has(key)) parent.children.set(key, table(false, null))
      parent = parent.children.get(key)!
    }
    const key = header.path[header.path.length - 1]!
    // An implicit table defined by its own header later is taken out and put back when that table ends (start_table / on_std_header).
    const existing = parent.children.get(key)
    if (existing !== undefined) parent.children.delete(key)
    const t = existing ?? table(true, null)
    position += 1
    t.explicit = true
    t.position = position
    t.hasValues = header.values === true
    pending = { parent, key, t }
  }
  finish()
  return root
}

/** Codex's write of the trust for `key` (hooks_rpc.rs → edit.rs `insert(["hooks","state"], new table)`). */
function codexWritesTrust(root: Table, key: string): void {
  if (!root.children.has('hooks')) root.children.set('hooks', table(false, null))
  const hooks = root.children.get('hooks')!
  const state = table(true, null)
  for (const [name] of hooks.children.get('state')?.children ?? new Map<string, Table>()) state.children.set(name, table(true, null, true))
  state.children.set(key, table(true, null, true))
  hooks.children.set('state', state)
}

/** The order toml_edit prints the visible tables in (DocumentMut Display). */
function printed(root: Table): string[] {
  const rows: { at: number; path: string }[] = []
  let last = 0
  const visit = (t: Table, path: string[]): void => {
    if (t.position !== null) last = t.position
    if (path.length > 0 && (t.explicit || t.hasValues)) rows.push({ at: last, path: path.join('.') })
    for (const [key, child] of t.children) visit(child, [...path, key])
  }
  visit(root, [])
  return rows.sort((a, b) => a.at - b.at).map((r) => r.path)
}

const TRUST = 'hooks.json:session_start:0:0'
const ours = { path: ['mcp_servers', 'agentchat'], values: true }

describe('where Codex writes the hook trust', () => {
  it('with our block last and no [hooks] table, the trust is printed after our table: before `# agentchat:end`, inside the fence (what the lab saw)', () => {
    const root = parse([{ path: ['model_providers', 'x'], values: true }, ours])
    codexWritesTrust(root, TRUST)
    const order = printed(root)
    expect(order.indexOf(`hooks.state.${TRUST}`)).toBeGreaterThan(order.indexOf('mcp_servers.agentchat'))
  })

  it('with an empty [hooks] table directly above our block, the trust is printed right after it: above our block, whatever comes before', () => {
    const shapes: { path: string[]; values?: boolean }[][] = [
      [{ path: ['hooks'] }, ours],
      [{ path: ['mcp_servers', 'other'], values: true }, { path: ['features'], values: true }, { path: ['hooks'] }, ours],
      [{ path: ['features'], values: true }, { path: ['mcp_servers', 'node_repl'], values: true }, { path: ['hooks'] }, ours],
      // Trust recorded before for another hook, further up (an implicit `hooks`), then our table and block.
      [{ path: ['hooks', 'state', 'other.json:stop:0:0'], values: true }, { path: ['projects', '/w'], values: true }, { path: ['hooks'] }, ours],
    ]
    for (const shape of shapes) {
      const root = parse(shape)
      codexWritesTrust(root, TRUST)
      const order = printed(root)
      expect(order.indexOf(`hooks.state.${TRUST}`), order.join(' | ')).toBeLessThan(order.indexOf('mcp_servers.agentchat'))
      expect(order.indexOf('hooks'), order.join(' | ')).toBeLessThan(order.indexOf(`hooks.state.${TRUST}`))
      // And a second trust (the next changed entry) lands there too.
      codexWritesTrust(root, 'hooks.json:session_start:1:0')
      expect(printed(root).indexOf('hooks.state.hooks.json:session_start:1:0')).toBeLessThan(printed(root).indexOf('mcp_servers.agentchat'))
    }
  })

  it('an empty [hooks.state] table above our block would not hold: Codex replaces it with a table that has no position', () => {
    const root = parse([{ path: ['mcp_servers', 'other'], values: true }, { path: ['hooks', 'state'] }, ours])
    codexWritesTrust(root, TRUST)
    const order = printed(root)
    expect(order.indexOf(`hooks.state.${TRUST}`)).toBeGreaterThan(order.indexOf('mcp_servers.agentchat'))
  })
})

describe('the empty [hooks] table and our block, as text', () => {
  const block = `${TOML_START}\n[mcp_servers.agentchat]\nurl = "u"\n${TOML_END}`
  const file = `model = "o4"\n\n[features]\nx = true\n\n${block}\n`

  it('goes directly above our block, once; never where a [hooks] table, a root hooks key or inline hooks are', () => {
    const placed = withHooksAnchor(file)
    expect(placed).toBe(`model = "o4"\n\n[features]\nx = true\n\n${HOOKS_ANCHOR_COMMENT}\n[hooks]\n\n${block}\n`)
    expect(withHooksAnchor(placed)).toBe(placed)
    for (const other of [`[hooks]\n\n${file}`, `hooks.state = {}\n${file}`, `${file}\n[[hooks.Stop]]\n[[hooks.Stop.hooks]]\ntype = "command"\ncommand = "x"\n`]) expect(withHooksAnchor(other)).toBe(other)
    // No block, no table.
    expect(withHooksAnchor('model = "o4"\n')).toBe('model = "o4"\n')
    // Codex's own trust tables are not inline hooks.
    const trusted = `[hooks.state."/h/hooks.json:session_start:0:0"]\ntrusted_hash = "sha256:a"\n\n${block}\n`
    expect(withHooksAnchor(trusted)).toContain(`${HOOKS_ANCHOR_COMMENT}\n[hooks]\n\n${TOML_START}`)
  })

  it('comes out while it holds no key; the tables Codex wrote under it stay', () => {
    const placed = withHooksAnchor(file)
    expect(withoutHooksAnchor(placed)).toBe(file)
    const trusted = placed.replace('[hooks]\n', '[hooks]\n\n[hooks.state]\n\n[hooks.state."/h/hooks.json:session_start:0:0"]\ntrusted_hash = "sha256:a"\n')
    expect(withoutHooksAnchor(trusted)).not.toContain('[hooks]\n')
    expect(withoutHooksAnchor(trusted)).toContain('trusted_hash = "sha256:a"')
    const keyed = placed.replace('[hooks]\n', '[hooks]\nSessionStart = []\n')
    expect(withoutHooksAnchor(keyed)).toBe(keyed)
  })

  it('our block is read as we wrote it with another writer\'s tables inside the fence left out', () => {
    const inside = block.replace(TOML_END, `\n[hooks.state]\n\n[hooks.state."/h/hooks.json:session_start:0:0"]\ntrusted_hash = "sha256:a"\n${TOML_END}`)
    expect(ownFencedBlock(`x = 1\n\n${inside}\n`)).toBe(block)
    expect(ownFencedBlock(`${block}\n`)).toBe(block)
    expect(ownFencedBlock('x = 1\n')).toBeNull()
  })
})
