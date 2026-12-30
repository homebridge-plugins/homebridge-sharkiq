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
  platform.matterRooms = new Map()
  platform.roomsNeedRestart = new Set()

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
      matterRooms: new Map(),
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

/**
 * A vacuum that is set up in Matter with these rooms. `state` is what Matter
 * holds, and `poll` reads the vacuum once.
 */
async function vacuumInMatter(roomList: string | undefined) {
  const log = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }
  const vacuum = new SharkIqVacuum({} as any, {
    dsn: 'DSN1',
    key: '',
    oem_model: '',
    product_name: 'Shark',
  }, log as any)
  vacuum.update = vi.fn().mockResolvedValue(0)
  vacuum.clean_rooms = vi.fn().mockResolvedValue(undefined)
  const properties: Record<string, unknown> = vacuum.property_values
  Object.assign(properties, { DockedStatus: 1, Operating_Mode: 3, Robot_Room_List: roomList })

  let accessory: any
  const matter = {
    registerPlatformAccessories: vi.fn((_plugin: string, _platform: string, [registered]: any[]) => {
      accessory = registered
    }),
    getAccessoryState: vi.fn(async (_uuid: string, cluster: string) => accessory.clusters[cluster]),
    updateAccessoryState: vi.fn(async (_uuid: string, cluster: string, attributes: object) => {
      Object.assign(accessory.clusters[cluster], attributes)
    }),
  }
  const platform: any = Object.create(SharkIQMatterPlatform.prototype)
  Object.assign(platform, {
    accessories: [],
    matterAccessories: new Map(),
    matterRefreshers: new Map(),
    matterPollTimers: new Map(),
    matterRooms: new Map(),
    roomsNeedRestart: new Set(),
    alreadySetUp: new Set(),
    config: {},
    log,
    vacuumDevices: [vacuum],
    api: {
      hap: {
        uuid: {
          generate: (s: string) => s,
        },
      },
      isMatterAvailable: () => true,
      isMatterEnabled: () => true,
      matter,
    },
    _refreshMatterStateAfterCommand: vi.fn(),
  })
  platform.discoverDevices()
  platform.matterPollTimers.forEach((timer: any) => clearInterval(timer))

  const poll = (): Promise<void> => platform.matterRefreshers.get('DSN1')()
  await poll()
  return {
    log,
    matter,
    poll,
    properties,
    vacuum,
    handlers: accessory.handlers,
    state: accessory.clusters,
    rooms: () => accessory.clusters.serviceArea?.supportedAreas
      .map((area: any) => `${area.areaId} ${area.areaInfo.locationInfo.locationName}`),
  }
}

describe('rooms that change while homebridge runs (#115)', () => {
  it('gives matter the new rooms, without a restart', async () => {
    const { poll, properties, rooms } = await vacuumInMatter('MAP1:AZ_1')
    expect(rooms()).toEqual(['1 AZ_1'])

    properties.Robot_Room_List = 'MAP1:Kitchen:Hallway'
    await poll()

    expect(rooms()).toEqual(['2 Kitchen', '3 Hallway'])
  })

  it('writes nothing while the rooms stay the same, in any order', async () => {
    const { matter, poll, properties } = await vacuumInMatter('MAP1:Kitchen:Hallway')
    properties.Robot_Room_List = 'MAP1:Hallway:Kitchen'
    await poll()

    expect(matter.updateAccessoryState.mock.calls.filter(([, cluster]) => cluster === 'serviceArea')).toEqual([])
  })

  it('asks for the room list at every poll, as the older api only gives what is asked for', async () => {
    const { vacuum } = await vacuumInMatter('MAP1:Kitchen')
    expect(vi.mocked(vacuum.update).mock.lastCall?.[0]).toContain('Robot_Room_List')
  })

  it('keeps the selected rooms that are still there, and takes out the others', async () => {
    const { poll, properties, state } = await vacuumInMatter('MAP1:Kitchen:Hallway')
    state.serviceArea.selectedAreas = [1, 2]

    properties.Robot_Room_List = 'MAP1:Lounge:Hallway'
    await poll()

    expect(state.serviceArea.selectedAreas).toEqual([2])
  })

  it('waits until a clean is over, also while it is paused', async () => {
    const { poll, properties, rooms } = await vacuumInMatter('MAP1:Kitchen')
    properties.Robot_Room_List = 'MAP1:Hallway'
    properties.DockedStatus = 0
    for (const mode of [2, 0]) {
      properties.Operating_Mode = mode
      await poll()
      expect(rooms()).toEqual(['1 Kitchen'])
    }

    properties.Operating_Mode = 3
    await poll()
    expect(rooms()).toEqual(['2 Hallway'])
  })

  it('keeps the rooms when the vacuum reports none for a while', async () => {
    const { poll, properties, rooms } = await vacuumInMatter('MAP1:Kitchen')
    for (const list of ['', 'MAP1', 'MAP1:']) {
      properties.Robot_Room_List = list
      await poll()
      expect(rooms()).toEqual(['1 Kitchen'])
    }
  })

  it('tries again at the next poll when matter does not run the accessory yet', async () => {
    const { matter, poll, properties, rooms } = await vacuumInMatter('MAP1:Kitchen')
    properties.Robot_Room_List = 'MAP1:Hallway'
    matter.getAccessoryState.mockResolvedValueOnce(undefined)
    await poll()
    expect(rooms()).toEqual(['1 Kitchen'])

    await poll()
    expect(rooms()).toEqual(['2 Hallway'])
  })

  it('cleans the room that was selected, also when the order in the app changed', async () => {
    const { handlers, poll, properties, vacuum } = await vacuumInMatter('MAP1:Kitchen:Hallway')
    await handlers.serviceArea.selectAreas({
      newAreas: [1],
    })
    properties.Robot_Room_List = 'MAP1:Study:Hallway:Kitchen'
    await poll()
    await handlers.rvcRunMode.changeToMode({ newMode: 1 })

    expect(vacuum.clean_rooms).toHaveBeenCalledWith(['Kitchen'])
  })

  it('says so when the selected room is gone and the whole house is cleaned', async () => {
    const { handlers, log, properties, vacuum } = await vacuumInMatter('MAP1:Kitchen:Hallway')
    await handlers.serviceArea.selectAreas({
      newAreas: [1],
    })
    properties.Robot_Room_List = 'MAP1:Hallway'
    await handlers.rvcRunMode.changeToMode({ newMode: 1 })

    expect(vacuum.clean_rooms).toHaveBeenCalledWith([])
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('no longer on this vacuum'))
  })

  it('asks once for a restart when the vacuum had no rooms at startup', async () => {
    const { log, poll, properties, rooms } = await vacuumInMatter(undefined)
    expect(log.warn).not.toHaveBeenCalled()

    properties.Robot_Room_List = 'MAP1:Kitchen:Hallway'
    await poll()
    await poll()

    expect(rooms()).toBeUndefined()
    expect(log.warn).toHaveBeenCalledTimes(1)
    expect(log.warn).toHaveBeenCalledWith(expect.stringMatching(/Kitchen, Hallway.*Restart Homebridge/))
  })

  it('asks for no restart when the vacuum has a map without rooms', async () => {
    const { log, poll, properties } = await vacuumInMatter(undefined)
    properties.Robot_Room_List = 'MAP1:'
    await poll()

    expect(log.warn).not.toHaveBeenCalled()
  })
})
