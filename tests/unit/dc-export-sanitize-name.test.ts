import { describe, expect, it } from 'vitest'
import { sanitizeName } from '../../src/main/dc-export'

describe('sanitizeName', () => {
  it('never returns a name that climbs out of the output directory', () => {
    for (const name of ['..', '.', '...', ' .. ', '../..']) {
      expect(sanitizeName(name)).not.toMatch(/^\.*$/)
      expect(sanitizeName(name)).not.toContain('/')
    }
    expect(sanitizeName('季度汇报.v2')).toBe('季度汇报.v2')
  })
})
