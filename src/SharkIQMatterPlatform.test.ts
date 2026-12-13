import { describe, expect, it, vi } from 'vitest'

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
