import { beforeEach, describe, expect, it, vi } from 'vitest'

// The three collaborators login() reaches for. Replaced whole, so no network
// call or token file is involved.
const { aylaDevices, aylaListComplete, skegoxDevices, skegoxFails, skegoxValues } = vi.hoisted(() => ({
  aylaDevices: { current: [] as any[] },
  aylaListComplete: { current: true },
  skegoxDevices: { current: [] as any[] },
  skegoxFails: { current: false },
  skegoxValues: { current: {} as Record<string, unknown> },
}))

vi.mock('./login.js', () => ({
  Login: class {
    async checkLogin() {}
  },
}))

vi.mock('./sharkiq-js/ayla_api.js', () => ({
  get_ayla_api: () => ({
    sign_in: async () => {},
    get_devices: async () => aylaDevices.current,
    get listComplete() {
      return aylaListComplete.current
    },
  }),
}))

vi.mock('./sharkiq-js/skegox_api.js', () => ({
  SkegoxApi: class {
    async init() {
      return skegoxDevices.current.length
    }

    listDevices() {
      return skegoxDevices.current
    }

    get listComplete() {
      return true
    }

    available(dsn: string) {
      return skegoxDevices.current.some(d => d.dsn === String(dsn).toUpperCase())
    }

    async getPropertyValues() {
      if (skegoxFails.current) {
        throw new Error('HTTP 503')
      }
      return skegoxValues.current
    }
  },
}))

const { SharkIQPlatform } = await import('./platform.js')

function makePlatform(config: Record<string, unknown> = {}) {
  const log: any = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    success: vi.fn(),
  }
  const api: any = {
    on: vi.fn(),
    hap: {
      Service: {},
      Characteristic: {},
      uuid: {
        generate: (s: string) => `uuid-${s}`,
      },
    },
    user: {
      storagePath: () => '/tmp',
    },
  }
  return {
    platform: new SharkIQPlatform(log, { platform: 'SharkIQ', ...config } as any, api),
    log,
  }
}

describe('login', () => {
  it('falls back to the newer API when the Ayla account lists no vacuums', async () => {
    aylaDevices.current = []
    skegoxDevices.current = [
      {
        dsn: 'AC000W123456789',
        deviceId: 'SND1',
        name: 'Shark',
        model: 'RV761',
        connected: true,
      },
    ]
    skegoxValues.current = { Operating_Mode: 2 }

    const { platform } = makePlatform()

    const devices = await platform.login()

    expect(devices).toHaveLength(1)
    expect(devices[0]._dsn).toBe('AC000W123456789')
  })

  it('leaves the Ayla list alone when it does have vacuums', async () => {
    // The fallback must not double up an account that works today
    aylaDevices.current = [
      {
        _dsn: 'AYLA1',
        roomCleanOptions: {},
        _apply_skegox_state: vi.fn(),
      },
    ]
    skegoxDevices.current = [
      {
        dsn: 'AYLA1',
        deviceId: 'SND1',
        name: 'Shark',
        model: 'RV761',
        connected: true,
      },
    ]
    skegoxValues.current = { Operating_Mode: 2 }

    const { platform } = makePlatform()

    const devices = await platform.login()

    expect(devices).toHaveLength(1)
    expect(devices[0]._dsn).toBe('AYLA1')
  })

  describe('with one vacuum on each of the two APIs', () => {
    const newVacuum = {
      dsn: 'NEW1',
      deviceId: 'SND2',
      name: 'New Shark',
      model: 'RV2820',
      connected: true,
    }

    beforeEach(() => {
      aylaDevices.current = [
        {
          _dsn: 'ayla1',
          roomCleanOptions: {},
          _apply_skegox_state: vi.fn(),
        },
      ]
      skegoxDevices.current = [
        { ...newVacuum, dsn: 'AYLA1', deviceId: 'SND1' },
        newVacuum,
      ]
      skegoxValues.current = { Operating_Mode: 2 }
      skegoxFails.current = false
      aylaListComplete.current = true
    })

    it('adds the vacuum the older API does not list, and no other', async () => {
      const { platform } = makePlatform()

      const devices = await platform.login()

      expect(devices.map(device => device._dsn)).toEqual(['ayla1', 'NEW1'])
      expect(devices[1].newApiOnly).toBe(true)
    })

    /** Starts with only the saved accessories, and gives back the removed ones */
    async function removedAfterLogin(): Promise<string[]> {
      const { platform } = makePlatform()
      const removed: string[] = []
      Object.assign(platform.api, {
        registerPlatformAccessories: vi.fn(),
        unregisterPlatformAccessories: (_plugin: string, _platform: string, accessories: any[]) =>
          removed.push(...accessories.map(accessory => accessory.displayName)),
      })
      platform.accessories.push(
        {
          UUID: 'a',
          displayName: 'New Shark',
          context: { newApiOnly: true },
        } as any,
        { UUID: 'b', displayName: 'Old Shark', context: {} } as any,
      )
      await platform.login()
      platform.discoverDevices()
      return removed
    }

    it('keeps the saved accessory of a newer vacuum that could not be read', async () => {
      skegoxFails.current = true

      expect(await removedAfterLogin()).toEqual(['Old Shark'])
    })

    it('keeps the saved accessory of an older vacuum that could not be read', async () => {
      aylaListComplete.current = false

      expect(await removedAfterLogin()).toEqual(['New Shark'])
    })

    it('removes the saved accessory of a newer vacuum that left the account', async () => {
      expect(await removedAfterLogin()).toEqual(['New Shark', 'Old Shark'])
    })
  })
})
