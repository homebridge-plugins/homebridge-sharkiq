import { Buffer } from 'node:buffer'

import * as hap from '@homebridge/hap-nodejs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { SharkIQPlatform } from './platform.js'
import { SharkIQMatterPlatform } from './SharkIQMatterPlatform.js'

/** What the files with the logins hold */
const saved = vi.hoisted(() => ({
  ayla: undefined as any,
  auth0: undefined as any,
}))

vi.mock('./config.js', () => {
  const read = (data: any) => data
    ? Promise.resolve(data)
    : Promise.reject(new Error('no such file'))
  return {
    getAuthData: () => read(saved.ayla),
    setAuthData: async (_file: string, data: any) => {
      saved.ayla = data
    },
    getAuth0Data: () => read(saved.auth0),
    setAuth0Data: async (_file: string, data: any) => {
      saved.auth0 = data
    },
    getOAuthData: async () => ({ code_verify: 'verify' }),
    removeFile: async () => {},
    generateURL: vi.fn(async () => 'https://login'),
  }
})

const SECOND = 1000
const HOUR = 60 * 60 * SECOND

const log: any = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  success: vi.fn(),
}

/** A HAP accessory with the `context` that Homebridge adds to it. */
class PluginAccessory extends hap.Accessory {
  context: any = {}
}

/** The requests to each part of the cloud. Each value is a status, or 'down' for no connection. */
let cloud: Record<'aylaLogin' | 'ayla' | 'auth0' | 'newApi', number | 'down'>
/** The vacuums on the account, by DSN, and whether each can be read */
let aylaVacuums: Record<string, boolean>
let newApiVacuums: Record<string, boolean>
/** What a vacuum reports to the newer API, next to its operating mode */
let newApiState: Record<string, unknown>
let requests: string[]

const idToken = `x.${Buffer.from(JSON.stringify({ sub: 'auth0|user' })).toString('base64url')}.x`
function login(expiresIn: number) {
  return {
    access_token: 'access',
    refresh_token: 'refresh',
    id_token: idToken,
    expiration: new Date(Date.now() + expiresIn),
  }
}

async function answer(url: string): Promise<Response> {
  const { host, pathname } = new URL(url)
  const part = host.startsWith('user-')
    ? 'aylaLogin'
    : host.startsWith('ads-')
      ? 'ayla'
      : host.startsWith('login')
        ? 'auth0'
        : 'newApi'
  requests.push(`${part} ${pathname}`)
  const status = cloud[part]
  if (status === 'down') {
    throw new TypeError('fetch failed', {
      cause: new Error('getaddrinfo ENOTFOUND'),
    })
  }
  const reply = (body: unknown, code = 200) => new Response(JSON.stringify(body), { status: code })
  if (status !== 200) {
    return reply({ error: 'x' }, status)
  }
  const last = pathname.split('/').at(-1)!
  switch (part) {
    case 'aylaLogin':
    case 'auth0':
      return reply({
        ...login(HOUR),
        expires_in: 1000 * HOUR,
      })
    case 'ayla': {
      if (last === 'devices.json') {
        return reply(Object.keys(aylaVacuums).map(dsn => ({
          device: {
            dsn,
            key: 1,
            oem_model: 'RV',
            product_name: dsn,
          },
        })))
      }
      const dsn = pathname.split('/').at(-2)!
      return aylaVacuums[dsn]
        ? reply([
            {
              property: { name: 'GET_Operating_Mode', value: 3 },
            },
          ])
        : reply({ error: 'x' }, 500)
    }
    case 'newApi':
      if (last === 'householdsEndUser') {
        return reply({
          households: ['home'],
        })
      }
      if (pathname.includes('/users/')) {
        return reply(Object.keys(newApiVacuums).map(deviceId => ({ deviceId })))
      }
      return newApiVacuums[last]
        ? reply({
            registry: { Battery_Serial_Num: `${last}-x`, Product_Name: last },
            telemetry: { Operating_Mode: 3, ...newApiState },
          })
        : reply({ error: 'x' }, 500)
  }
}

const searches = () => requests.filter(request => request.endsWith('/devices.json')).length
const asked = (part: string) => requests.filter(request => request.startsWith(`${part} `)).length
const told = (level: 'error' | 'warn' | 'info', text: string) => log[level].mock.calls.filter(([line]: any[]) => String(line).includes(text)).length

/** Homebridge, with what the plugin added to it and removed from it */
function homebridge(config: Record<string, unknown> = {}, Platform: typeof SharkIQPlatform = SharkIQPlatform) {
  const listeners: Record<string, () => void> = {}
  const calls: [string, string[]][] = []
  const record = (what: string) => (...args: any[]) => {
    const names = args.at(-1).map((accessory: any) => accessory.displayName)
    if (names.length > 0) {
      calls.push([
        what,
        names,
      ])
    }
  }
  const added: any[] = []
  const api: any = {
    hap,
    platformAccessory: PluginAccessory,
    on: (event: string, listener: () => void) => {
      listeners[event] = listener
    },
    user: {
      storagePath: () => '/tmp',
    },
    registerPlatformAccessories: (...args: any[]) => {
      added.push(...args.at(-1))
      record('add')(...args)
    },
    unregisterPlatformAccessories: record('remove'),
    publishExternalAccessories: record('publish'),
    isMatterAvailable: () => true,
    isMatterEnabled: () => true,
    matter: {
      registerPlatformAccessories: vi.fn(record('matter add')),
      unregisterPlatformAccessories: record('matter remove'),
      publishExternalAccessories: record('matter publish'),
      updateAccessoryState: async () => {},
    },
  }
  const platform: any = new Platform(log, { platform: 'SharkIQ', ...config } as any, api)
  return {
    platform,
    api,
    calls,
    added,
    start: async () => {
      listeners.didFinishLaunching()
      await vi.advanceTimersByTimeAsync(10)
    },
    shutdown: () => listeners.shutdown(),
  }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.clearAllMocks()
  vi.stubGlobal('fetch', vi.fn(answer))
  requests = []
  cloud = {
    aylaLogin: 200,
    ayla: 200,
    auth0: 200,
    newApi: 200,
  }
  aylaVacuums = { AA: true, BB: true }
  newApiVacuums = {}
  newApiState = {}
  saved.ayla = login(1000 * HOUR)
  saved.auth0 = login(1000 * HOUR)
})

afterEach(() => {
  vi.clearAllTimers()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

function down() {
  return Object.assign(cloud, {
    aylaLogin: 'down',
    ayla: 'down',
    auth0: 'down',
    newApi: 'down',
  })
}
function up() {
  return Object.assign(cloud, {
    aylaLogin: 200,
    ayla: 200,
    auth0: 200,
    newApi: 200,
  })
}

/**
 * The search for vacuums ran once, at the start. After a power cut, when the
 * internet comes back later than Homebridge, no vacuum worked until somebody
 * restarted Homebridge.
 */
describe('looking for the vacuums', () => {
  it('looks once when all goes well', async () => {
    const { calls, start } = homebridge()
    await start()
    await vi.advanceTimersByTimeAsync(3 * HOUR)

    expect(calls).toEqual([
      [
        'add',
        ['AA', 'BB'],
      ],
    ])
    expect(searches()).toBe(1)
  })

  it.each([
    ['cannot be reached', 'down'],
    ['has a problem', 503],
    ['wants fewer requests', 429],
  ] as const)('looks again when the cloud %s', async (_name, status) => {
    cloud.ayla = status
    const { calls, start } = homebridge()
    await start()
    expect(calls).toEqual([])

    up()
    await vi.advanceTimersByTimeAsync(30 * SECOND)
    expect(calls).toEqual([
      [
        'add',
        ['AA', 'BB'],
      ],
    ])
  })

  it('waits longer each time, up to five minutes', async () => {
    down()
    const { start } = homebridge()
    await start()

    const waits: number[] = []
    for (let tries = 1; tries <= 6; tries++) {
      let waited = 0
      while (searches() === tries) {
        await vi.advanceTimersByTimeAsync(10 * SECOND)
        waited += 10
      }
      waits.push(waited)
    }
    expect(waits).toEqual([30, 60, 120, 240, 300, 300])
  })

  it('starts with short waits again once a vacuum works, and then waits up to an hour', async () => {
    down()
    const { platform, start } = homebridge()
    await start()
    await vi.advanceTimersByTimeAsync(5 * HOUR)

    up()
    aylaVacuums.BB = false
    while (platform.vacuumDevices.length === 0) {
      await vi.advanceTimersByTimeAsync(SECOND)
    }
    let before = searches()
    await vi.advanceTimersByTimeAsync(30 * SECOND)
    expect(searches()).toBe(before + 1)

    await vi.advanceTimersByTimeAsync(5 * HOUR)
    before = searches()
    await vi.advanceTimersByTimeAsync(10 * HOUR)
    expect(searches()).toBe(before + 10)
  })

  it('stops at the shutdown, during a wait', async () => {
    down()
    const { calls, start, shutdown } = homebridge()
    await start()
    shutdown()
    up()
    await vi.advanceTimersByTimeAsync(HOUR)

    expect(searches()).toBe(1)
    expect(calls).toEqual([])
  })

  it.each([
    'up',
    'down',
  ])('stops at the shutdown, during a search that ends with the cloud %s', async (state) => {
    let goOn!: () => void
    const wait = new Promise<void>(resolve => goOn = resolve)
    vi.stubGlobal('fetch', async (url: string) => {
      await wait
      return answer(url)
    })
    if (state === 'down') {
      down()
    }
    const { calls, start, shutdown } = homebridge()
    await start()
    shutdown()
    goOn()
    await vi.advanceTimersByTimeAsync(HOUR)

    expect(searches()).toBe(1)
    expect(calls).toEqual([])
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('a login that is refused', () => {
  const says = 'The SharkNinja login does not work, so the plugin does not try again by itself'

  it.each([
    400,
    401,
    403,
  ])('is not tried again after a status %i, and the log says what to do', async (status) => {
    saved.ayla = login(-HOUR)
    cloud.ayla = 401
    cloud.aylaLogin = status
    const { start } = homebridge()
    await start()
    await vi.advanceTimersByTimeAsync(24 * HOUR)

    expect(asked('aylaLogin')).toBe(1)
    expect(searches()).toBe(1)
    expect(told('error', says)).toBe(1)
  })

  it('is not tried again when a new token is refused as well', async () => {
    cloud.ayla = 401
    const { start } = homebridge()
    await start()
    await vi.advanceTimersByTimeAsync(24 * HOUR)

    expect(asked('aylaLogin')).toBe(1)
    expect(told('error', says)).toBe(1)
  })

  it('is no reason to stop when the login could not be reached', async () => {
    saved.ayla = login(-HOUR)
    cloud.ayla = 401
    cloud.aylaLogin = 'down'
    const { calls, start } = homebridge()
    await start()
    expect(told('error', says)).toBe(0)

    up()
    await vi.advanceTimersByTimeAsync(30 * SECOND)
    expect(calls).toEqual([
      [
        'add',
        ['AA', 'BB'],
      ],
    ])
  })

  it('is not tried again on the newer API, while the older one is', async () => {
    saved.auth0 = login(-HOUR)
    cloud.auth0 = 403
    aylaVacuums.BB = false
    const { start } = homebridge()
    await start()
    await vi.advanceTimersByTimeAsync(24 * HOUR)

    expect(searches()).toBeGreaterThan(5)
    expect(asked('auth0')).toBe(1)
  })

  it('makes one login link when nobody signed in yet, as a new one ends the last one', async () => {
    const { generateURL } = await import('./config.js')
    saved.ayla = undefined
    const { start } = homebridge()
    await start()
    await vi.advanceTimersByTimeAsync(24 * HOUR)

    expect(generateURL).toHaveBeenCalledTimes(1)
    expect(told('error', says)).toBe(1)
  })

  describe('with a login code in the settings', () => {
    beforeEach(() => {
      saved.ayla = undefined
    })

    it('sends a refused code once', async () => {
      cloud.auth0 = 403
      const { start } = homebridge({ oAuthCode: 'code' })
      await start()
      await vi.advanceTimersByTimeAsync(24 * HOUR)

      expect(asked('auth0')).toBe(1)
      expect(told('error', says)).toBe(1)
    })

    it('does not send the code again when it is used, but the next step failed', async () => {
      cloud.aylaLogin = 'down'
      const { start } = homebridge({ oAuthCode: 'code' })
      await start()
      await vi.advanceTimersByTimeAsync(24 * HOUR)

      expect(asked('auth0')).toBe(1)
      expect(told('error', says)).toBe(1)
    })

    it('sends the code later when the cloud could not be reached', async () => {
      down()
      const { calls, start } = homebridge({ oAuthCode: 'code' })
      await start()
      expect(told('warn', 'Please clear the OAuth code')).toBe(0)

      up()
      await vi.advanceTimersByTimeAsync(30 * SECOND)
      expect(calls).toEqual([
        [
          'add',
          ['AA', 'BB'],
        ],
      ])
    })
  })
})

/** Each vacuum that is set up keeps one timer, to read its state */
describe.each([
  ['HomeKit', SharkIQPlatform, ''],
  ['Matter', SharkIQMatterPlatform, 'matter '],
] as const)('a vacuum in %s', (_name, Platform, prefix) => {
  it('is set up once when only a part of the first search worked', async () => {
    aylaVacuums.BB = false
    const { calls, start } = homebridge({}, Platform)
    await start()
    expect(calls).toEqual([
      [
        `${prefix}add`,
        ['AA'],
      ],
    ])

    // Another search that does not find it
    await vi.advanceTimersByTimeAsync(30 * SECOND)
    aylaVacuums.BB = true
    await vi.advanceTimersByTimeAsync(3 * HOUR)

    expect(calls).toEqual([
      [
        `${prefix}add`,
        ['AA'],
      ],
      [
        `${prefix}add`,
        ['BB'],
      ],
    ])
    expect(vi.getTimerCount()).toBe(2)
  })

  it('is published once as an external accessory', async () => {
    aylaVacuums.BB = false
    const { calls, start } = homebridge({ externalAccessory: true }, Platform)
    await start()
    await vi.advanceTimersByTimeAsync(30 * SECOND)
    aylaVacuums.BB = true
    await vi.advanceTimersByTimeAsync(3 * HOUR)

    expect(calls).toEqual([
      [
        `${prefix}publish`,
        ['AA'],
      ],
      [
        `${prefix}publish`,
        ['BB'],
      ],
    ])
    expect(vi.getTimerCount()).toBe(2)
  })

  it('is set up once when the two APIs come back one after the other', async () => {
    // The newer API gives a DSN in capitals
    aylaVacuums = { aa: true }
    newApiVacuums = { AA: true }
    cloud.ayla = 'down'
    const { calls, platform, start } = homebridge({}, Platform)
    await start()
    expect(calls).toEqual([
      [
        `${prefix}add`,
        ['AA'],
      ],
    ])
    const [vacuum] = platform.vacuumDevices
    expect(vacuum.newApiOnly).toBe(true)

    up()
    await vi.advanceTimersByTimeAsync(3 * HOUR)

    expect(calls).toHaveLength(1)
    expect(platform.vacuumDevices).toEqual([vacuum])
    // From now on it can use the older API too
    expect(vacuum.newApiOnly).toBe(false)
    expect(vi.getTimerCount()).toBe(1)
  })

  it('gets its commands through the newer API once that is back', async () => {
    aylaVacuums = { AA: true }
    newApiVacuums = { AA: true }
    cloud.newApi = 503
    const { calls, platform, start } = homebridge({}, Platform)
    await start()
    const [vacuum] = platform.vacuumDevices
    expect(vacuum.skegox).toBeFalsy()

    up()
    await vi.advanceTimersByTimeAsync(30 * SECOND)
    expect(vacuum.skegox.available('AA')).toBe(true)
    expect(calls).toHaveLength(1)
  })

  it.each([
    ['new', {}],
    [
      'external',
      { externalAccessory: true },
    ],
  ])('is not read any more after the shutdown, when it is %s', async (_kind, config) => {
    const { start, shutdown } = homebridge(config, Platform)
    await start()
    // HAP has a timer of its own for a second
    await vi.advanceTimersByTimeAsync(2 * SECOND)
    expect(vi.getTimerCount()).toBe(2)
    shutdown()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('is not read again when the shutdown comes during a read', async () => {
    const { start, shutdown } = homebridge({}, Platform)
    await start()
    await vi.advanceTimersByTimeAsync(2 * SECOND)
    let goOn!: () => void
    const wait = new Promise<void>(resolve => goOn = resolve)
    const read = vi.fn(async (url: string) => {
      await wait
      return answer(url)
    })
    vi.stubGlobal('fetch', read)
    await vi.advanceTimersToNextTimerAsync()
    expect(read).toHaveBeenCalled()
    shutdown()
    goOn()
    await vi.advanceTimersByTimeAsync(10)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('shares one saved login between the searches', async () => {
    aylaVacuums.BB = false
    const { platform, start } = homebridge({}, Platform)
    await start()
    aylaVacuums.BB = true
    await vi.advanceTimersByTimeAsync(30 * SECOND)

    const [first, second] = platform.vacuumDevices
    expect(second.ayla_api).toBe(first.ayla_api)
  })
})

describe('a vacuum restored from the cache', () => {
  function restored(name: string) {
    const accessory = new PluginAccessory(name, hap.uuid.generate(name))
    accessory.addService(hap.Service.Fanv2, 'Vacuum', 'vacuum')
    return accessory
  }

  it('keeps its homekit accessory, and works again after a later search', async () => {
    down()
    const { calls, platform, start } = homebridge()
    const accessories = [
      restored('AA'),
      restored('BB'),
    ]
    accessories.forEach(accessory => platform.configureAccessory(accessory))
    const command = () => accessories[0].getService('Vacuum')!
      .getCharacteristic(hap.Characteristic.Active)
      .handleSetRequest(0)
      .then(() => 'done', () => 'no response')
    await start()
    expect(await command()).toBe('no response')

    // One of them first, and the other one later
    up()
    aylaVacuums.BB = false
    await vi.advanceTimersByTimeAsync(30 * SECOND)
    expect(await command()).toBe('done')
    aylaVacuums.BB = true
    await vi.advanceTimersByTimeAsync(3 * HOUR)

    expect(calls).toEqual([])
    expect(platform.accessories).toEqual(accessories)
    expect(accessories.every(accessory => (accessory as any).control)).toBe(true)
    expect(vi.getTimerCount()).toBe(2)
  })

  it('keeps its matter accessory while a later search can find it', async () => {
    aylaVacuums = { AA: true, BB: false }
    const { calls, platform, start } = homebridge({}, SharkIQMatterPlatform)
    for (const displayName of ['AA', 'BB', 'Gone']) {
      platform.configureMatterAccessory({
        UUID: hap.uuid.generate(displayName),
        displayName,
        context: {},
      })
    }
    await start()
    expect(calls).toEqual([])

    aylaVacuums.BB = true
    await vi.advanceTimersByTimeAsync(3 * HOUR)

    // Only the one which is not on the account, now that all of it could be read
    expect(calls).toEqual([
      [
        'matter remove',
        ['Gone'],
      ],
    ])
    expect(vi.getTimerCount()).toBe(2)
  })
})

it('sets a vacuum up once in homekit when matter does not take it', async () => {
  aylaVacuums.BB = false
  const { api, calls, start } = homebridge({}, SharkIQMatterPlatform)
  api.matter.registerPlatformAccessories.mockImplementation(() => {
    throw new Error('no')
  })
  await start()
  aylaVacuums.BB = true
  await vi.advanceTimersByTimeAsync(3 * HOUR)

  expect(calls).toEqual([
    [
      'add',
      ['AA'],
    ],
    [
      'add',
      ['BB'],
    ],
  ])
  expect(vi.getTimerCount()).toBe(2)
})

it('does not try again after a problem that is not about the cloud', async () => {
  aylaVacuums.BB = false
  const { api, start } = homebridge()
  api.registerPlatformAccessories = () => {
    throw new Error('no')
  }
  await start()
  await vi.advanceTimersByTimeAsync(3 * HOUR)

  expect(searches()).toBe(1)
  expect(told('error', 'Could not set up the vacuums')).toBe(1)
})

describe('a vacuum that both APIs have', () => {
  it('starts in matter with the rooms of the newer one (#115)', async () => {
    aylaVacuums = { AA: true }
    newApiVacuums = { AA: true }
    newApiState = { Robot_Room_List: 'MAP1:Kitchen' }
    const { added, api, start } = homebridge({}, SharkIQMatterPlatform)
    api.matter.registerPlatformAccessories.mockImplementation((...args: any[]) => {
      // As it is at this moment, since the first poll can still change it
      added.push(...structuredClone(args.at(-1).map(({ clusters }: any) => clusters)))
    })
    await start()

    expect(added[0].serviceArea?.supportedAreas[0].areaInfo.locationInfo.locationName).toBe('Kitchen')
    expect(told('warn', 'Restart Homebridge')).toBe(0)
  })
})
