import { describe, expect, it, vi } from 'vitest'

import { SharkIQAccessory } from './platformAccessory.js'

/** The docked reading HomeKit is given, without building the accessory */
function dockedReading(isDocked: boolean, invertDockedStatus: boolean): Promise<boolean> {
  const accessory: any = Object.create(SharkIQAccessory.prototype)
  accessory.log = {
    debug: vi.fn(),
  }
  accessory.invertDockedStatus = invertDockedStatus
  accessory.device = {
    update: vi.fn().mockResolvedValue(0),
    is_docked: () => isDocked,
  }
  return accessory.retrieveDockedStatus()
}

describe('the docked sensor in homekit', () => {
  it('follows the vacuum', async () => {
    expect(await dockedReading(true, false)).toBe(true)
    expect(await dockedReading(false, false)).toBe(false)
  })

  it('is the other way round when the setting says so', async () => {
    expect(await dockedReading(true, true)).toBe(false)
    expect(await dockedReading(false, true)).toBe(true)
  })
})
