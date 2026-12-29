import { describe, expect, it, vi } from 'vitest'

import { SharkIqVacuum } from './sharkiq-js/sharkiq.js'
import { SharkIQMatterPlatform } from './SharkIQMatterPlatform.js'

/** The Matter handlers the platform builds for a vacuum, without starting the platform */
function handlersFor(vacuum: any): any {
  const platform: any = Object.create(SharkIQMatterPlatform.prototype)
  platform.log = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }
  platform._refreshMatterStateAfterCommand = vi.fn()
  return platform._buildMatterHandlers({}, 'uuid', vacuum)
}

describe('the matter identify handler', () => {
  it('plays the sound to locate the vacuum', async () => {
    const vacuum = {
      _name: 'Shark',
      find_device: vi.fn().mockResolvedValue(undefined),
    }

    await handlersFor(vacuum).identify.identify({ identifyTime: 10 })

    expect(vacuum.find_device).toHaveBeenCalledTimes(1)
  })

  it('does not play the sound again when the identify is stopped', async () => {
    // Homebridge sends a time of 0 when a controller stops the identify, or
    // when it ends early
    const vacuum = {
      _name: 'Shark',
      find_device: vi.fn().mockResolvedValue(undefined),
    }

    await handlersFor(vacuum).identify.identify({ identifyTime: 0 })

    expect(vacuum.find_device).not.toHaveBeenCalled()
  })
})

/** What one poll pushes to Matter for a vacuum that reports these properties */
async function polledState(properties: Record<string, unknown>, config: Record<string, unknown> = {}): Promise<Record<string, any>> {
  const vacuum = new SharkIqVacuum({} as any, {
    dsn: 'DSN1',
    key: '',
    oem_model: '',
    product_name: 'Shark',
  }, {
    debug: vi.fn(),
  } as any)
  vacuum.update = vi.fn().mockResolvedValue(0)
  Object.assign(vacuum.property_values, properties)

  const platform: any = Object.create(SharkIQMatterPlatform.prototype)
  platform.config = config
  platform.log = {
    debug: vi.fn(),
    warn: vi.fn(),
  }
  platform.matterRefreshers = new Map()
  platform.matterPollTimers = new Map()

  const state: Record<string, any> = {}
  platform._startVacuumPolling({
    updateAccessoryState: async (_uuid: string, cluster: string, attributes: object) => {
      state[cluster] = {
        ...state[cluster],
        ...attributes,
      }
    },
  }, 'uuid', vacuum)
  platform.matterPollTimers.forEach((timer: any) => clearInterval(timer))
  await platform.matterRefreshers.get('uuid')()
  return state
}

describe('the docked state in matter', () => {
  it('is docked for a vacuum that reports true, as for one that reports 1', async () => {
    for (const DockedStatus of [1, true]) {
      const state = await polledState({ DockedStatus, Operating_Mode: 3 })
      expect(state.rvcOperationalState.operationalState).toBe(66)
    }
  })

  it('is not docked for a vacuum that reports false, 0 or nothing', async () => {
    for (const DockedStatus of [0, false, undefined]) {
      const state = await polledState({ DockedStatus, Operating_Mode: 2 })
      expect(state.rvcOperationalState.operationalState).toBe(1)
    }
  })

  it('is the other way round when the setting says so', async () => {
    const docked = await polledState({ DockedStatus: true, Operating_Mode: 2 }, { invertDockedStatus: true })
    expect(docked.rvcOperationalState.operationalState).toBe(1)
    const away = await polledState({ DockedStatus: false, Operating_Mode: 3 }, { invertDockedStatus: true })
    expect(away.rvcOperationalState.operationalState).toBe(66)
  })
})

describe('the matter accessory of a vacuum', () => {
  it('lets the suction level be changed during a clean', () => {
    const platform: any = Object.create(SharkIQMatterPlatform.prototype)
    const registerPlatformAccessories = vi.fn()
    Object.assign(platform, {
      accessories: [],
      matterAccessories: new Map(),
      alreadySetUp: new Set(),
      config: {},
      log: {
        info: vi.fn(),
      },
      vacuumDevices: [
        {
          _dsn: 'DSN1',
          _name: 'Shark',
          battery: () => ({ percent: 80 }),
          power_mode: () => 0,
        },
      ],
      api: {
        hap: {
          uuid: {
            generate: (s: string) => `uuid-${s}`,
          },
        },
        isMatterAvailable: () => true,
        isMatterEnabled: () => true,
        matter: { registerPlatformAccessories },
      },
      _startVacuumPolling: vi.fn(),
    })

    platform.discoverDevices()

    const [accessory] = registerPlatformAccessories.mock.calls[0][2]
    expect(accessory.features.rvcCleanMode.directModeChange).toBe(true)
    // Homebridge warns when the feature is declared with nothing behind it
    expect(accessory.handlers.rvcCleanMode.changeToMode).toBeTypeOf('function')
  })
})
