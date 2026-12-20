// Theme preference handling in src/theme.js (the pure parts; the popover and
// title-bar button need a DOM and are checked by hand).
import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { PREFERENCES, normalizePreference, resolveTheme } from '../src/theme.js'

describe('theme preferences', () => {
  test('offers system, light, dark and the four named palettes', () => {
    assert.deepEqual(PREFERENCES, ['system', 'light', 'dark', 'nordic', 'synthwave', 'sage', 'classic'])
  })

  test('unknown or missing preferences fall back to system', () => {
    assert.equal(normalizePreference('neon'), 'system')
    assert.equal(normalizePreference(undefined), 'system')
    assert.equal(normalizePreference('sage'), 'sage')
  })

  test('system follows the window theme', () => {
    assert.equal(resolveTheme('system', true), 'dark')
    assert.equal(resolveTheme('system', false), 'light')
    assert.equal(resolveTheme(undefined, true), 'dark')
  })

  test('light and dark stay as chosen', () => {
    assert.equal(resolveTheme('light', true), 'light')
    assert.equal(resolveTheme('dark', false), 'dark')
  })

  test('named palettes are applied as is, whatever the OS theme', () => {
    for (const name of ['nordic', 'synthwave', 'sage', 'classic']) {
      assert.equal(resolveTheme(name, true), name)
      assert.equal(resolveTheme(name, false), name)
    }
  })
})
