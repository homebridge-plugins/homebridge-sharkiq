import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { TIMEOUTS } from '../constants.js'
import { describeMap, hasRoomIds, readRoomFile, SharkIqVacuum } from './sharkiq.js'

/**
 * Some vacuums have their own ids in `Robot_Room_List`, and not the names from
 * the SharkClean app (#115). The names are in the MARD file.
 */

function room(id: string, name: string) {
  return {
    robot_room_name: id,
    user_room_name: name,
    area_type: 'to_be_cleaned',
    area_meta_data: `UserRoom:${id}`,
  }
}

/** The rooms of an RV2930, from pull request 3 of matterbridge-sharkiq. Its room list was `577D3F37:AZ_1:AZ_3`. */
const RV2930 = {
  floor_id: '577D3F37',
  version: '1.1',
  areas: [
    room('AZ_1', 'Dining Room'),
    room('AZ_3', 'Kitchen'),
    room('AZ_2', 'Hallway'),
    { area_type: 'to_be_cleaned', area_meta_data: 'UserNoGo:8223257A-C337-406C-853C-695B50C47502' },
  ],
}

describe('hasRoomIds', () => {
  it('only sees the ids of a vacuum as ids', () => {
    expect(hasRoomIds(['AZ_1'])).toBe(true)
    expect(hasRoomIds(['Kitchen', 'AZ_12'])).toBe(true)
    expect(hasRoomIds([
      'Kitchen',
      'AZ',
      'AZ_',
      'AZ_1 ',
      'Room AZ_1',
    ])).toBe(false)
    expect(hasRoomIds([])).toBe(false)
  })
})

describe('readRoomFile', () => {
  const idsOf = (...areas: unknown[]) => [
    ...readRoomFile({ floor_id: 'F', areas })?.ids ?? [],
  ].map(([name, id]) => `${id} ${name}`)

  it('gives the rooms by name, without the no-go zones', () => {
    const file = readRoomFile(RV2930)
    expect(file?.identifier).toBe('577D3F37')
    expect(idsOf(...RV2930.areas)).toEqual(['AZ_1 Dining Room', 'AZ_3 Kitchen', 'AZ_2 Hallway'])
  })

  it('leaves out a zone that is not a room, also when it has a name', () => {
    expect(idsOf(room('AZ_1', 'Kitchen'), {
      ...room('AZ_2', 'Rug'),
      area_meta_data: 'UserNoGo:AZ_2',
    })).toEqual(['AZ_1 Kitchen'])
  })

  it('uses the id for a room without a name', () => {
    expect(idsOf(room('AZ_1', ''), {
      ...room('AZ_2', ''),
      user_room_name: undefined,
    })).toEqual(['AZ_1 AZ_1', 'AZ_2 AZ_2'])
  })

  it('keeps two rooms with the same name apart', () => {
    expect(idsOf(room('AZ_1', 'Bedroom'), room('AZ_2', 'Bedroom'))).toEqual(['AZ_1 Bedroom', 'AZ_2 Bedroom (AZ_2)'])
  })

  it('gives nothing for a file it does not know', () => {
    for (const file of [
      undefined,
      null,
      'text',
      {},
      { floor_id: 'F' },
      { areas: RV2930.areas },
      { floor_id: 'F', areas: [] },
      {
        floor_id: 'F',
        areas: [
          null,
          { area_meta_data: 'UserRoom:AZ_1' },
        ],
      },
    ]) {
      expect(readRoomFile(file)).toBeUndefined()
    }
  })
})

describe('describeMap', () => {
  it('shows what the vacuum reports about its map, and what it does not report', () => {
    const line = describeMap({
      Floor_ID: '',
      map_settings: {
        rooms: ['Kitchen'],
      },
    }, 'DSN1')
    expect(line).toContain('Floor_ID: "" | ')
    expect(line).toContain('map_settings: {"rooms":["Kitchen"]}')
    expect(line).toContain('Map_Review_Status: not reported')
  })

  it('shows nothing else that a vacuum reports', () => {
    // Every property of the vacuum in #115, from its log
    const shown = [
      'Default_Floor',
      'Floor_ID',
      'MapExploreStatus',
      'Map_Review_Status',
      'auto_nogo_zone',
      'map_settings',
    ]
    const others = [
      'JSON_Data_Log',
      'User_Information',
      'WiFiModuleSerialNumber',
      'auth_key',
      'fileList',
      'migration_auth',
      'robot_status',
      'user_linked',
      'something_new',
    ]
    const values = Object.fromEntries([
      ...shown,
      ...others,
    ].map(name => [name, `value of ${name}`]))
    const line = describeMap(values, 'DSN1')
    expect(line.match(/value of \w+/g)?.sort()).toEqual(shown.map(name => `value of ${name}`))
  })

  it('hides a value with a link, an email address or the serial number', () => {
    for (const value of [
      'https://files.example/x?key=secret',
      'secret@example.com',
      { id: 'dsn1-secret' },
    ]) {
      const line = describeMap({ map_settings: value }, 'DSN1')
      expect(line).toContain('map_settings: hidden')
      expect(line).not.toContain('secret')
    }
  })

  it('cuts a long value', () => {
    const line = describeMap({
      map_settings: 'x'.repeat(5000),
    }, 'DSN1')
    expect(line).toContain('... (5002 characters)')
    expect(line.length).toBeLessThan(500)
  })
})

describe('the rooms of a vacuum with ids in its room list', () => {
  let state: Record<string, unknown>
  let getRoomFile: ReturnType<typeof vi.fn>
  let setProperty: ReturnType<typeof vi.fn>
  let debug: ReturnType<typeof vi.fn>
  let vacuum: SharkIqVacuum
  const poll = () => vacuum.update(['Operating_Mode'])
  const reportFile = (fileName: string) => {
    state.fileList = {
      MARD: {
        value: { fileName },
      },
    }
  }

  beforeEach(() => {
    vi.useFakeTimers()
    state = { Robot_Room_List: '577D3F37:AZ_1:AZ_3', AreasToClean_V3: '*' }
    reportFile('1.bin')
    getRoomFile = vi.fn(async () => RV2930)
    setProperty = vi.fn(async () => {})
    debug = vi.fn()
    vacuum = new SharkIqVacuum({} as any, {
      dsn: 'DSN1',
      key: '',
      oem_model: '',
      product_name: 'Shark',
    }, { debug } as any)
    vacuum.skegox = {
      available: () => true,
      getPropertyValues: async () => ({ ...state }),
      describeState: async () => '',
      getRoomFile,
      setProperty,
    } as any
  })

  afterEach(() => {
    vi.clearAllTimers()
    vi.useRealTimers()
  })

  it('are all the rooms from the file, by their names in the app', async () => {
    await poll()
    expect(vacuum.get_room_list()).toEqual(['Dining Room', 'Kitchen', 'Hallway'])
  })

  it('are cleaned by their ids, which is what the vacuum knows', async () => {
    await poll()
    await vacuum.clean_rooms(['Kitchen', 'Hallway'])
    expect(setProperty).toHaveBeenCalledWith('DSN1', 'AreasToClean_V3', '{"areas_to_clean":{"UserRoom":["AZ_3","AZ_2"]},"clean_count":1,"floor_id":"577D3F37","cleantype":"dry"}')
  })

  it('stay the ids when the file is of another map, or cannot be read', async () => {
    for (const answer of [
      async () => ({ ...RV2930, floor_id: 'OTHER' }),
      async () => undefined,
      async () => {
        throw new Error('HTTP 500')
      },
    ]) {
      getRoomFile.mockImplementation(answer)
      vi.setSystemTime(Date.now() + TIMEOUTS.ROOM_FILE_RETRY)
      expect(await poll()).toBe(0)
      expect(vacuum.get_room_list()).toEqual(['AZ_1', 'AZ_3'])
    }
    expect(getRoomFile).toHaveBeenCalledTimes(3)
  })

  it('are read again when the vacuum reports a new file, and not at each poll', async () => {
    await poll()
    vi.setSystemTime(Date.now() + 10 * TIMEOUTS.ROOM_FILE_RETRY)
    await poll()
    expect(getRoomFile).toHaveBeenCalledTimes(1)

    reportFile('2.bin')
    getRoomFile.mockResolvedValue({
      ...RV2930,
      areas: [
        room('AZ_1', 'Study'),
      ],
    })
    await poll()
    expect(vacuum.get_room_list()).toEqual(['Study'])
  })

  it('are tried again after a while when there were no names, and not at each poll', async () => {
    getRoomFile.mockRejectedValueOnce(new Error('HTTP 500'))
    await poll()
    await poll()
    expect(getRoomFile).toHaveBeenCalledTimes(1)

    vi.setSystemTime(Date.now() + TIMEOUTS.ROOM_FILE_RETRY)
    await poll()
    expect(vacuum.get_room_list()).toContain('Kitchen')
  })

  it('are read again after a while when the vacuum does not report the file', async () => {
    delete state.fileList
    await poll()
    await poll()
    expect(getRoomFile).toHaveBeenCalledTimes(1)

    vi.setSystemTime(Date.now() + TIMEOUTS.ROOM_FILE_RETRY)
    await poll()
    expect(getRoomFile).toHaveBeenCalledTimes(2)
  })

  it('keep their names when a new file cannot be read', async () => {
    await poll()
    reportFile('2.bin')
    getRoomFile.mockRejectedValue(new Error('HTTP 500'))
    await poll()
    await poll()
    expect(vacuum.get_room_list()).toContain('Kitchen')
    expect(getRoomFile).toHaveBeenCalledTimes(2)
  })

  it('get a line with the map details in the log, only when there are no names', async () => {
    getRoomFile.mockResolvedValueOnce(undefined)
    await poll()
    expect(debug).toHaveBeenCalledWith(expect.stringContaining('Map details: '))

    debug.mockClear()
    reportFile('2.bin')
    await poll()
    expect(debug).toHaveBeenCalledWith(expect.stringContaining('AZ_3 = Kitchen'))
    expect(debug).not.toHaveBeenCalledWith(expect.stringContaining('Map details: '))
  })

  it('never have the link of the file in the log', async () => {
    getRoomFile.mockRejectedValue(new Error('no answer from https://files.example/1.bin?X-Amz-Signature=secret'))
    await poll()
    const lines = debug.mock.calls.flat().join('\n')
    expect(lines).toContain('Room names (MARD): could not be read')
    expect(lines).not.toContain('secret')
  })
})

describe('a vacuum with names in its room list', () => {
  it('is not asked for the file, and is cleaned by those names', async () => {
    const getRoomFile = vi.fn()
    const setProperty = vi.fn(async () => {})
    const vacuum = new SharkIqVacuum({} as any, {
      dsn: 'DSN1',
      key: '',
      oem_model: '',
      product_name: 'Shark',
    }, {
      debug: vi.fn(),
    } as any)
    vacuum.skegox = {
      available: () => true,
      getPropertyValues: async () => ({ Robot_Room_List: '6ABE3ECC:Kitchen:Hallway', AreasToClean_V3: '*' }),
      describeState: async () => '',
      getRoomFile,
      setProperty,
    } as any
    vi.useFakeTimers()
    await vacuum.update(['Operating_Mode'])
    await vacuum.clean_rooms(['Kitchen'])
    vi.clearAllTimers()
    vi.useRealTimers()

    expect(getRoomFile).not.toHaveBeenCalled()
    expect(vacuum.get_room_list()).toEqual(['Kitchen', 'Hallway'])
    expect(setProperty).toHaveBeenCalledWith('DSN1', 'AreasToClean_V3', '{"areas_to_clean":{"UserRoom":["Kitchen"]},"clean_count":1,"floor_id":"6ABE3ECC","cleantype":"dry"}')
  })
})
