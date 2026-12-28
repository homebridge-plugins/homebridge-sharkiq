import * as hap from '@homebridge/hap-nodejs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { SharkIqVacuum } from './sharkiq-js/sharkiq.js'

// What the search for vacuums gives, once it is over
const { search } = vi.hoisted(() => ({
  search: {
    result: Promise.resolve([] as any[]),
    listComplete: true,
  },
}))

vi.mock('./login.js', () => ({
  Login: class {
    async checkLogin() {}
  },
}))

vi.mock('./sharkiq-js/ayla_api.js', () => ({
  get_ayla_api: () => ({
    sign_in: async () => {},
    get_devices: () => search.result,
    get listComplete() {
      return search.listComplete
    },
  }),
}))

vi.mock('./sharkiq-js/skegox_api.js', () => ({
  SkegoxApi: class {
    listComplete = true
    async init() {
      return 0
    }
  },
}))

const { SharkIQPlatform } = await import('./platform.js')

const { Characteristic } = hap
const { SERVICE_COMMUNICATION_FAILURE, SUCCESS } = hap.HAPStatus

/** A HAP accessory with the `context` that Homebridge adds to it. */
class PluginAccessory extends hap.Accessory {
  context: any = {}
}

const log: any = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  success: vi.fn(),
}

/** A vacuum that is read without a problem */
function vacuum(dsn: string): SharkIqVacuum {
  const device = new SharkIqVacuum({} as any, {
    dsn,
    key: '',
    oem_model: 'RV',
    product_name: dsn,
  }, log)
  vi.spyOn(device, 'update').mockResolvedValue(0)
  vi.spyOn(device, 'set_property_value').mockResolvedValue()
  return device
}

/** Starts the plugin, with every sensor on so that all of them are checked */
async function start(cached: PluginAccessory[] = []) {
  const listeners: Record<string, () => void> = {}
  const registered: PluginAccessory[] = []
  const removed: PluginAccessory[] = []
  const api: any = {
    hap,
    platformAccessory: PluginAccessory,
    on: (event: string, listener: () => void) => {
      listeners[event] = listener
    },
    user: {
      storagePath: () => '/tmp',
    },
    registerPlatformAccessories: (_plugin: string, _platform: string, accessories: PluginAccessory[]) => registered.push(...accessories),
    unregisterPlatformAccessories: (_plugin: string, _platform: string, accessories: PluginAccessory[]) => removed.push(...accessories),
  }
  const config: any = {
    platform: 'SharkIQ',
    errorSensor: true,
    waterTankSensor: true,
    mopPlateSensor: true,
  }
  const platform = new SharkIQPlatform(log, config, api)
  cached.forEach(accessory => platform.configureAccessory(accessory as any))
  listeners.didFinishLaunching()
  await vi.advanceTimersByTimeAsync(10)
  return { registered, removed }
}

const commandTypes = [Characteristic.Active, Characteristic.On, Characteristic.RotationSpeed]
const stateTypes = [
  ...commandTypes,
  Characteristic.BatteryLevel,
  Characteristic.ChargingState,
  Characteristic.ContactSensorState,
  Characteristic.StatusLowBattery,
]

/** What HomeKit gets back when it reads every state, or uses every command */
async function answers(accessory: PluginAccessory, request: 'read' | 'command') {
  const types = request === 'read'
    ? stateTypes
    : commandTypes
  const found = accessory.services.flatMap(service => types
    .filter(type => service.testCharacteristic(type))
    .map(type => service.getCharacteristic(type)))
  // The vacuum, paused, docked, 3 for the battery, and the 3 optional sensors
  expect(found).toHaveLength(request === 'read'
    ? 10
    : 3)
  return new Set(await Promise.all(found.map(characteristic => (request === 'read'
    ? characteristic.handleGetRequest()
    : characteristic.handleSetRequest(characteristic.value as any)
  ).then(() => SUCCESS, (status: number) => status))))
}

describe('a restored accessory', () => {
  let saved: PluginAccessory

  beforeEach(async () => {
    vi.useFakeTimers()
    // What an earlier run left in the cache of Homebridge
    search.listComplete = true
    search.result = Promise.resolve([
      vacuum('SHARK1'),
    ])
    const { registered } = await start()
    saved = hap.Accessory.deserialize(hap.Accessory.serialize(registered[0])) as PluginAccessory
    saved.context = {}
  })

  afterEach(() => {
    vi.clearAllTimers()
    vi.useRealTimers()
  })

  it('refuses commands until its vacuum is found, and then takes them all', async () => {
    let found!: (devices: any[]) => void
    search.result = new Promise(resolve => found = resolve)
    await start([saved])

    // The last known state is still fine to show while the search runs
    expect(await answers(saved, 'read')).toEqual(new Set([SUCCESS]))
    expect(await answers(saved, 'command')).toEqual(new Set([SERVICE_COMMUNICATION_FAILURE]))

    found([
      vacuum('SHARK1'),
    ])
    await vi.advanceTimersByTimeAsync(10)
    expect(await answers(saved, 'read')).toEqual(new Set([SUCCESS]))
    expect(await answers(saved, 'command')).toEqual(new Set([SUCCESS]))
  })

  it.each([
    [
      'the vacuum could not be read',
      () => Promise.resolve([
        vacuum('SHARK2'),
      ]),
    ],
    [
      'no vacuum could be read',
      () => Promise.resolve([]),
    ],
    [
      'the search failed',
      () => Promise.reject(new Error('no internet')),
    ],
  ])('stays, and shows no response, when %s', async (_name, result) => {
    search.listComplete = false
    search.result = result()
    const { removed } = await start([saved])

    expect(removed).toEqual([])
    expect(await answers(saved, 'read')).toEqual(new Set([SERVICE_COMMUNICATION_FAILURE]))
    expect(await answers(saved, 'command')).toEqual(new Set([SERVICE_COMMUNICATION_FAILURE]))
  })
})
