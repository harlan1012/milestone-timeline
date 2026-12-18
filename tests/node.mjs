// Run the worker tests against Node's real filesystem and SQLite on each host.
// The Orca test adapter exports the same test and assert primitives.
import { registerHooks } from 'node:module'
import { readdirSync } from 'node:fs'

const testing = 'export { test } from "node:test"; export { default as assert } from "node:assert/strict"'
const root = new URL('../src/', import.meta.url)
registerHooks({
  resolve(id, ctx, next) {
    if (id === 'orca/testing') {
      return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(testing) }
    }
    if (/^\.\/[a-z]+$/.test(id)) return next(new URL(id + '.ts', root).href, ctx)
    return next(id, ctx)
  }
})
for (const name of readdirSync(import.meta.dirname).filter(n => n.endsWith('.test.ts')).sort()) {
  await import(new URL(name, import.meta.url))
}
