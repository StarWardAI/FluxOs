import { describe, expect, it } from 'vitest'
import { BUNDLED_PLUGINS, getBundledPlugins } from './bundledPlugins'

describe('bundled plugins', () => {
  it('ships an empty bundled plugin registry by default', () => {
    expect(BUNDLED_PLUGINS).toEqual([])
    expect(getBundledPlugins()).toEqual([])
  })
})
