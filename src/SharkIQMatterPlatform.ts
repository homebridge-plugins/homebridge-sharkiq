import type { API, Logger, PlatformAccessory, PlatformConfig } from 'homebridge'

import type { MatterSupportedArea, SharkIqVacuum } from './sharkiq-js/sharkiq.js'

import { TIMEOUTS } from './constants.js'
import { createPromiseRejectionHandler } from './errorHandling.js'
import { SharkIQPlatform } from './platform.js'
import { PLATFORM_NAME, PLUGIN_NAME } from './settings.js'
import { areaIdsToRoomNames, buildServiceAreaCluster, buildSupportedAreas, isKnownCleanMode, MATTER_CLEAN_MODES, matterOperationalError, matterPowerSourceState, OperatingModes, PAUSED_OPERATING_MODE, Properties } from './sharkiq-js/sharkiq.js'
import { safeTimerMs } from './utils.js'

/**
 * How long to wait after a command before re-reading the vacuum (#88).
 *
 * Long enough for the cloud to have taken the command — measured at about a
 * second on a real vacuum — and short enough that Home is not left showing the
 * old state. The periodic poll still runs regardless.
 */
const COMMAND_SETTLE_DELAY = 3000

/**
 * SharkIQMatterPlatform
 *
 * Extends the base HAP platform to add Homebridge v2.0 Matter support.
 * When the Homebridge Matter API is available and enabled, robot vacuums are
 * registered as native Matter `RoboticVacuumCleaner` endpoints via
 * `api.matter.registerPlatformAccessories()`. State is kept up-to-date by
 * periodic polling that calls `api.matter.updateAccessoryState()` directly —
 * no HAP platform accessories are created in the Matter code path, avoiding
 * duplicate accessories.
 *
 * If the Matter API is unavailable (e.g. running on Homebridge v1.x or Matter
 * is disabled by the user) the platform falls back transparently to the
 * standard HAP registration path inherited from {@link SharkIQPlatform}.
 */
export class SharkIQMatterPlatform extends SharkIQPlatform {
  // Track restored Matter cached accessories
  public readonly matterAccessories: Map<string, any> = new Map()

  /**
   * A function per vacuum that re-reads the cloud and pushes the result into
   * Matter. Registered by the polling loop, and called by the command handlers
   * so a command is reflected in Home straight away instead of waiting for the
   * next poll — up to a 30 second wait, which reads as an unresponsive
   * accessory even though the vacuum obeyed within a second (#88).
   */
  private readonly matterPollTimers = new Map<string, ReturnType<typeof setInterval>>()
  private readonly matterRefreshers: Map<string, () => Promise<void>> = new Map()

  /**
   * The rooms given to Matter, per vacuum. `ids` also keeps the rooms that are
   * gone, so that no other room gets their id. A vacuum without rooms at startup
   * has no entry, as it has no ServiceArea cluster.
   */
  private readonly matterRooms = new Map<string, { ids: Map<string, number>, shown: number[] }>()
  // The vacuums whose first rooms need a restart, so that the log says it once
  private readonly roomsNeedRestart = new Set<string>()

  protected override shutdownPolling(): void {
    super.shutdownPolling()
    this.matterPollTimers.forEach(timer => clearInterval(timer))
    this.matterPollTimers.clear()
  }

  constructor(
    log: Logger,
    config: PlatformConfig,
    api: API,
  ) {
    super(log, config, api)

    if (!(api as any).isMatterAvailable?.()) {
      this.log.warn('Matter is not available in this version of Homebridge. SharkIQ will use HAP accessories.')
    } else if (!(api as any).isMatterEnabled?.()) {
      this.log.warn('Matter is not enabled in Homebridge. SharkIQ will use HAP accessories.')
    } else {
      this.log.info('Homebridge Matter support detected. SharkIQ will register vacuums as Matter accessories.')
    }
  }

  /**
   * Called by Homebridge when a cached HAP accessory is restored from disk.
   *
   * Delegates to the parent so that `this.accessories` is populated for the
   * HAP fallback path. When Matter mode is active, these cached HAP accessories
   * are unregistered in `_cleanupCachedHapAccessories()` before Matter
   * accessories are registered, preventing duplicates.
   */
  configureAccessory(accessory: PlatformAccessory): void {
    super.configureAccessory(accessory)
  }

  /**
   * Called by Homebridge when a cached Matter accessory is restored from disk.
   * Required for Matter-enabled platforms (mirrors `configureAccessory` for HAP).
   */
  configureMatterAccessory(accessory: any): void {
    this.log.info('Loading cached Matter accessory:', accessory.displayName)
    this.matterAccessories.set(accessory.UUID, accessory)
  }

  /**
   * Override the HAP `discoverDevices` method.
   *
   * When the Matter API is fully initialised, cached HAP accessories are
   * cleaned up and vacuums are registered as Matter `RoboticVacuumCleaner`
   * accessories. Falls back to the standard HAP path when Matter is not available.
   */
  discoverDevices(): void {
    const matterApi = (this.api as any).matter
    const matterAvailable = !!(this.api as any).isMatterAvailable?.()
      && !!(this.api as any).isMatterEnabled?.()
      && !!matterApi
      && typeof matterApi.registerPlatformAccessories === 'function'

    if (!matterAvailable) {
      this.log.info('Matter API not available; falling back to HAP for SharkIQ device registration.')
      super.discoverDevices()
      return
    }

    this._cleanupCachedHapAccessories()
    this._registerMatterDevices(matterApi)
  }

  /**
   * Unregister all cached HAP accessories before registering Matter accessories.
   *
   * Prevents duplicate accessories when a user upgrades to Homebridge v2 or
   * switches from the HAP registration path to the Matter registration path.
   */
  private _cleanupCachedHapAccessories(): void {
    if (this.accessories.length === 0) {
      return
    }

    this.log.info(`Removing ${this.accessories.length} cached HAP accessor${this.accessories.length === 1
      ? 'y'
      : 'ies'} before Matter registration.`)
    this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [...this.accessories])
    this.accessories.splice(0, this.accessories.length)
  }

  /**
   * Register all discovered vacuum devices using the Homebridge Matter API.
   *
   * For each vacuum:
   * - Reuses a previously cached `MatterAccessory` when the UUID matches, or
   *   creates a new plain-object descriptor satisfying the `MatterAccessory`
   *   interface.
   * - Starts a periodic polling loop that fetches live state from the Shark
   *   cloud and pushes updates directly via `api.matter.updateAccessoryState`.
   * - Removes any cached Matter accessories whose vacuums are no longer present.
   *
   * No HAP platform accessories are created in this path to avoid duplicate
   * device entries.
   */
  private _registerMatterDevices(matterApi: any): void {
    const accessoriesToRegister: any[] = []
    const activeMatterAccessories: any[] = []
    const cachedActiveMatterAccessories: any[] = []
    const unusedMatterAccessories = new Map(this.matterAccessories)
    const newVacuums = new Map<string, SharkIqVacuum>()

    this.vacuumDevices.forEach((vacuumDevice) => {
      const uuid = this.api.hap.uuid.generate(vacuumDevice._dsn.toString())

      // Remove from the "unused" tracking map now that we've seen it
      unusedMatterAccessories.delete(uuid)

      if (this.alreadySetUp.has(uuid)) {
        return
      }

      let matterAccessory = this.matterAccessories.get(uuid)

      if (!matterAccessory) {
        // Build a new MatterAccessory descriptor for this vacuum
        matterAccessory = {
          UUID: uuid,
          displayName: vacuumDevice._name.toString(),
          deviceType: matterApi.deviceTypes?.RoboticVacuumCleaner,
          serialNumber: vacuumDevice._dsn,
          manufacturer: 'Shark',
          model: vacuumDevice._vac_model_number || 'Unknown',
          firmwareRevision: '1.0.0',
          hardwareRevision: '1.0.0',
          context: { dsn: vacuumDevice._dsn, newApiOnly: vacuumDevice.newApiOnly },
          // The vacuum takes a new suction level during a clean. Without this,
          // Homebridge refuses the change unless the vacuum is idle.
          features: {
            rvcCleanMode: { directModeChange: true },
          },
          clusters: {
            rvcRunMode: {
              supportedModes: [
                {
                  label: 'Idle',
                  mode: 0,
                  modeTags: [
                    { value: 16384 },
                  ],
                },
                {
                  label: 'Cleaning',
                  mode: 1,
                  modeTags: [
                    { value: 16385 },
                  ],
                },
              ],
              currentMode: 0,
            },
            // Battery, so Home shows a charge level and warns when it is low (#88).
            powerSource: matterPowerSourceState(vacuumDevice.battery()),
            // Suction level. Previously only reachable on HAP, where it is a fan
            // speed slider - Matter users had no way to change it at all (#88).
            rvcCleanMode: {
              supportedModes: [...MATTER_CLEAN_MODES],
              currentMode: vacuumDevice.power_mode() ?? 0,
            },
            // ServiceArea: room selection, from the vacuum's own map (#41). Only
            // declared when the vacuum reports a room list - advertising an empty
            // area list would give a controller a picker with nothing in it.
            ...(vacuumDevice.get_room_list?.()?.length
              ? {
                  serviceArea: buildServiceAreaCluster(vacuumDevice.get_room_list()),
                }
              : {}),
            rvcOperationalState: {
              // operationalStateLabel is only permitted on manufacturer-specific
              // states (IDs 128-191). Matter.js rejects it on the standard states
              // below (0-66) as a conformance error and rolls back the whole
              // registration (#83), so only the IDs are supplied. The list must
              // still include the Error state (id 3) or the server also rolls back
              // (#79).
              operationalStateList: [
                { operationalStateId: 0 },
                { operationalStateId: 1 },
                { operationalStateId: 2 },
                { operationalStateId: 3 },
                { operationalStateId: 64 },
                { operationalStateId: 65 },
                { operationalStateId: 66 },
              ],
              operationalState: 66,
            },
          },
          handlers: this._buildMatterHandlers(matterApi, uuid, vacuumDevice),
        }
        accessoriesToRegister.push(matterAccessory)
        this.matterAccessories.set(uuid, matterAccessory)
        this.log.info(`Preparing new Matter accessory for vacuum: ${vacuumDevice._name.toString()} (${vacuumDevice._dsn})`)
      } else {
        cachedActiveMatterAccessories.push(matterAccessory)
        this.log.info(`Restoring cached Matter accessory for vacuum: ${vacuumDevice._name.toString()} (${vacuumDevice._dsn})`)
      }

      const areas: MatterSupportedArea[] | undefined = matterAccessory.clusters?.serviceArea?.supportedAreas
      if (areas) {
        this.matterRooms.set(uuid, {
          ids: new Map(areas.map(area => [area.areaInfo.locationInfo.locationName, area.areaId])),
          shown: areas.map(area => area.areaId),
        })
      }

      activeMatterAccessories.push(matterAccessory)
      newVacuums.set(uuid, vacuumDevice)
    })

    // Register new Matter accessories with Homebridge
    try {
      const externalAccessory = this.config.externalAccessory || false
      if (externalAccessory && typeof matterApi.publishExternalAccessories === 'function') {
        if (cachedActiveMatterAccessories.length > 0
          && typeof matterApi.unregisterPlatformAccessories === 'function') {
          this.log.info(`Unregistering ${cachedActiveMatterAccessories.length} bridged Matter accessory(ies) before external publishing.`)
          matterApi.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, cachedActiveMatterAccessories)
        }

        if (activeMatterAccessories.length > 0) {
          matterApi.publishExternalAccessories(PLUGIN_NAME, activeMatterAccessories)
          this.log.info(`Published ${activeMatterAccessories.length} Matter accessory(ies) as external device(s).`)
        }
      } else if (accessoriesToRegister.length > 0) {
        matterApi.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, accessoriesToRegister)
        this.log.info(`Registered ${accessoriesToRegister.length} Matter accessory(ies) with Homebridge.`)
      }
    } catch (error) {
      this.log.warn('Failed to register Matter accessories; falling back to HAP.', error)
      super.discoverDevices()
      return
    }

    // Only now, as the fallback above sets the vacuums up in HAP instead
    newVacuums.forEach((vacuumDevice, uuid) => {
      this.alreadySetUp.add(uuid)
      // Start a polling loop to push live vacuum state into Matter cluster attributes
      this._startVacuumPolling(matterApi, uuid, vacuumDevice)
    })

    // Remove any Matter accessories whose vacuums are no longer in the config. A
    // vacuum that could not be read is missing too, but a later search can still
    // find it, and removing its accessory would lose its place in the home.
    const toUnregister = [
      ...unusedMatterAccessories.values(),
    ].filter(({ context }) => !this.lookAgain
      && (context?.newApiOnly ? this.newApiListComplete : this.aylaListComplete))
    toUnregister.forEach((unusedAccessory) => {
      this.log.info(`Removing unused Matter accessory: ${unusedAccessory.displayName}`)
      this.matterAccessories.delete(unusedAccessory.UUID)
    })

    if (toUnregister.length > 0) {
      try {
        matterApi.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, toUnregister)
      } catch (error) {
        this.log.debug('Error unregistering stale Matter accessories:', error)
      }
    }
  }

  /**
   * Build Matter command handlers for an RVC accessory.
   *
   * Two clusters carry the control commands, and different controllers use
   * different ones:
   *
   * - `rvcRunMode.changeToMode` - switching between the Idle and Cleaning modes.
   * - `rvcOperationalState.pause` / `resume` / `goHome` - Apple Home's tile uses
   *   these. Its play button sends `resume`, its pause button `pause`, and the
   *   dock button `goHome`. Without handlers for them the plugin returned
   *   `UnsupportedCommand` and the vacuum never moved (#68).
   *
   * `resume` maps to a fresh start when the vacuum is docked or idle, and to a
   * plain resume-in-place when it is already paused mid-clean.
   */
  private _buildMatterHandlers(_matterApi: any, uuid: string, vacuumDevice: SharkIqVacuum): Record<string, unknown> {
    // Anything that changes the vacuum calls this, so Home is told promptly
    // rather than up to a poll interval later (#88).
    const commandSent = () => this._refreshMatterStateAfterCommand(uuid)

    // Rooms the controller has selected, as area ids. Held here rather than read
    // back from the cluster so a clean uses whatever was chosen most recently,
    // and cleared once used so the next plain "start" is a whole-house clean
    // again rather than silently repeating the last room.
    let selectedAreaIds: number[] = []
    const roomNames = (areaIds: number[]) => areaIdsToRoomNames(
      areaIds,
      vacuumDevice.get_room_list?.() ?? [],
      this.matterRooms.get(uuid)?.ids ?? new Map(),
    )

    const startCleaning = () => {
      const rooms = roomNames(selectedAreaIds)
      if (selectedAreaIds.length > 0 && rooms.length === 0) {
        this.log.warn('The rooms selected in Matter are no longer on this vacuum\'s map - cleaning the whole house.')
      }
      selectedAreaIds = []
      if (rooms.length > 0) {
        this.log.info(`Matter asked for a clean of: ${rooms.join(', ')}`)
      }
      // An empty list means a whole-house clean. It must stay empty rather than
      // becoming an empty area filter - that is what stopped the vacuum leaving
      // the dock in #68.
      return vacuumDevice.clean_rooms(rooms)
        .then(commandSent)
        .catch(createPromiseRejectionHandler(this.log, 'Matter start cleaning'))
    }
    const returnToDock = () => vacuumDevice.cancel_clean()
      .then(commandSent)
      .catch(createPromiseRejectionHandler(this.log, 'Matter return to dock'))

    return {
      rvcRunMode: {
        changeToMode: async ({ newMode }: { newMode: number }) => {
          if (newMode === 1) {
            await startCleaning()
          } else {
            await returnToDock()
          }
        },
      },
      rvcCleanMode: {
        changeToMode: async ({ newMode }: { newMode: number }) => {
          if (!isKnownCleanMode(newMode)) {
            this.log.warn(`Matter asked for clean mode ${newMode}, which this vacuum does not have - ignoring.`)
            return
          }
          const label = MATTER_CLEAN_MODES.find(m => m.mode === newMode)?.label ?? String(newMode)
          this.log.info(`Matter set the suction level to ${label}.`)
          await vacuumDevice.set_property_value(Properties.POWER_MODE, newMode)
            .then(commandSent)
            .catch(createPromiseRejectionHandler(this.log, 'Matter set clean mode'))
        },
      },
      serviceArea: {
        selectAreas: async ({ newAreas }: { newAreas: number[] }) => {
          const names = roomNames(newAreas ?? [])
          if ((newAreas ?? []).length > 0 && names.length === 0) {
            // Every id was unrecognised, most likely a stale selection from a
            // renamed or reordered map. Say so rather than quietly cleaning
            // the whole house when the user asked for one room.
            this.log.warn(`Matter selected area(s) ${(newAreas ?? []).join(', ')} which are not on this vacuum's map - ignoring the selection.`)
            selectedAreaIds = []
            return
          }
          selectedAreaIds = newAreas ?? []
          this.log.debug(`Matter selected area(s): ${names.join(', ') || 'none'}`)
        },
        skipArea: async () => {
          // Skipping the area in progress is not something the Shark API exposes.
          this.log.debug('Matter asked to skip the current area, which this vacuum does not support.')
        },
      },
      rvcOperationalState: {
        resume: async () => {
          // Resume in place if a clean is paused, otherwise start a fresh clean.
          // ⚠️ Paused is PAUSED_OPERATING_MODE (STOP), not OperatingModes.PAUSE -
          // testing for PAUSE here never matched, so a paused vacuum was sent a
          // whole fresh clean instead of being resumed (#88).
          if (vacuumDevice.is_paused()) {
            await vacuumDevice.set_operating_mode(OperatingModes.START)
              .then(commandSent)
              .catch(createPromiseRejectionHandler(this.log, 'Matter resume cleaning'))
          } else {
            await startCleaning()
          }
        },
        pause: async () => {
          // ⚠️ PAUSED_OPERATING_MODE, not OperatingModes.PAUSE - writing PAUSE
          // does nothing on this vacuum, so Home showed Paused while it carried
          // on cleaning (#88).
          await vacuumDevice.set_operating_mode(PAUSED_OPERATING_MODE)
            .then(commandSent)
            .catch(createPromiseRejectionHandler(this.log, 'Matter pause cleaning'))
        },
        goHome: async () => {
          await returnToDock()
        },
      },
      // "Play Sound to Locate" in Home. Without a handler the button appeared
      // but did nothing at all, since nothing was ever sent (#88).
      identify: {
        identify: async (request: { identifyTime: number }) => {
          // A time of 0 stops an identify. The sound plays once and cannot be
          // stopped, so there is nothing to do, and playing it would beep again.
          if (request.identifyTime === 0) {
            return
          }
          this.log.info(`${vacuumDevice._name}: playing a sound to locate it`)
          await vacuumDevice.find_device()
            .then(commandSent)
            .catch(createPromiseRejectionHandler(this.log, 'Matter locate vacuum'))
        },
      },
    }
  }

  /**
   * Start a periodic polling loop that fetches live vacuum state from the Shark
   * cloud and pushes updates into Matter cluster attributes via
   * `api.matter.updateAccessoryState`.
   */
  private _startVacuumPolling(matterApi: any, uuid: string, vacuumDevice: SharkIqVacuum): void {
    // Clamped: this value is used as a timer delay in milliseconds, and past
    // 2147483647 a Node timer does not throw - it quietly becomes 1 ms, which
    // would poll the vacuum a thousand times a second.
    const dockedUpdateInterval = safeTimerMs(this.config.dockedUpdateInterval || TIMEOUTS.DEFAULT_DOCKED_UPDATE_INTERVAL)
    const invertDockedStatus = this.config.invertDockedStatus || false

    const updateMatterState = async () => {
      try {
        await vacuumDevice.update([
          Properties.DOCKED_STATUS,
          Properties.OPERATING_MODE,
          Properties.POWER_MODE,
          Properties.BATTERY_CAPACITY,
          Properties.CHARGING_STATUS,
          // ⚠️ An attribute that is never fetched stays at its default forever,
          // so anything pushed to Matter below has to be listed here too (#88).
          Properties.ERROR_CODE,
          Properties.EXTENDED_ERROR_CODE,
          Properties.WATER_TANK_INSTALLED,
          Properties.WATER_TANK_EMPTY,
          Properties.MOP_PLATE_ATTACHED,
          Properties.ROBOT_ROOM_LIST,
        ])

        const mode = vacuumDevice.operating_mode()
        const isActive = mode === OperatingModes.START || mode === OperatingModes.STOP
        const isPaused = vacuumDevice.is_paused()
        const isDocked = vacuumDevice.is_docked() !== invertDockedStatus

        let operationalState = 66 // Docked
        if (!isDocked) {
          if (!isActive) {
            operationalState = 0 // Stopped
          } else if (isPaused) {
            operationalState = 2 // Paused
          } else {
            operationalState = 1 // Running
          }
        }

        const runMode = isActive ? 1 : 0 // 1 = Cleaning, 0 = Idle

        // Faults and an empty water tank, as Matter's own error states (#88).
        const fault = vacuumDevice.fault()
        const waterTank = vacuumDevice.water_tank()
        const operationalError = matterOperationalError(fault, waterTank, mode === OperatingModes.START)

        if (typeof matterApi.updateAccessoryState === 'function') {
          await matterApi.updateAccessoryState(uuid, 'rvcRunMode', { currentMode: runMode })
          // ⚠️ Order matters. matter.js forces the state to Error whenever an
          // error is set, and clears the error whenever the state moves away
          // from Error. Setting the state first and the error second lets a real
          // fault take precedence over "Docked", and lets a cleared fault fall
          // back to the true state.
          await matterApi.updateAccessoryState(uuid, 'rvcOperationalState', { operationalState })
          await matterApi.updateAccessoryState(uuid, 'rvcOperationalState', { operationalError })
        }

        // Battery and suction level, so Home reflects what the vacuum reports
        // rather than only what we last told it (#88).
        const battery = vacuumDevice.battery()
        await matterApi.updateAccessoryState(uuid, 'powerSource', matterPowerSourceState(battery))
        const cleanMode = vacuumDevice.power_mode()
        if (isKnownCleanMode(cleanMode)) {
          await matterApi.updateAccessoryState(uuid, 'rvcCleanMode', { currentMode: cleanMode })
        }

        if (fault) {
          this.log.warn(`${vacuumDevice._name}: ${fault.message}${fault.extendedCode
            ? ` (extended code ${fault.extendedCode})`
            : ''}`)
        }

        this.log.debug(`[Matter] Vacuum ${vacuumDevice._dsn}: runMode=${runMode}, operationalState=${operationalState}, `
          + `battery=${battery.percent ?? 'unknown'}%${battery.charging ? ' (charging)' : ''}, cleanMode=${cleanMode}, `
          + `errorState=${operationalError.errorStateId}`)
        this.log.debug(
          '[Matter] Error code:',
          fault?.code ?? 0,
          '| Water tank installed:',
          waterTank.installed ?? 'not reported',
          'empty:',
          waterTank.empty ?? 'not reported',
          '| Mop plate attached:',
          vacuumDevice.mop_plate_attached() ?? 'not reported',
        )

        // Matter says the rooms should not change while the vacuum is cleaning,
        // so a change then waits for the first poll after it.
        if (operationalState !== 1 && operationalState !== 2) {
          await this._updateRooms(matterApi, uuid, vacuumDevice)
        }
      } catch (error) {
        this.log.debug('Failed to update Matter vacuum state:', error)
      }
    }

    // Let the command handlers trigger this too, so Home hears about a command
    // as soon as the vacuum has acted on it rather than on the next poll (#88).
    this.matterRefreshers.set(uuid, updateMatterState)

    // Initial fetch, then periodic. The handle is kept so the timer can be
    // cleared on shutdown - it used to be discarded, so it kept firing against a
    // torn-down Matter server and held the process open.
    void updateMatterState()
    this.matterPollTimers.set(uuid, setInterval(() => void updateMatterState(), dockedUpdateInterval))
  }

  /**
   * Give Matter the rooms again when they changed in the SharkClean app (#115).
   */
  private async _updateRooms(matterApi: any, uuid: string, vacuumDevice: SharkIqVacuum): Promise<void> {
    const given = this.matterRooms.get(uuid)
    if (!given) {
      // A cluster cannot be added to an accessory that is already running
      const rooms = vacuumDevice.get_room_list().filter(name => name !== '')
      if (rooms.length > 0 && !this.roomsNeedRestart.has(uuid)) {
        this.roomsNeedRestart.add(uuid)
        this.log.warn(`${vacuumDevice._name}: the vacuum now has rooms (${rooms.join(', ')}). Restart Homebridge to show them in Matter.`)
      }
      return
    }
    const supportedAreas = buildSupportedAreas(vacuumDevice.get_room_list(), given.ids)
    const shown = supportedAreas.map(area => area.areaId)
    // An empty list can also be a map that is being made again, so the rooms stay
    if (shown.length === 0 || (shown.length === given.shown.length && shown.every(id => given.shown.includes(id)))) {
      return
    }

    // Without a state the accessory is not running yet, and the next poll tries again
    const state = await matterApi.getAccessoryState?.(uuid, 'serviceArea')
    if (!state) {
      return
    }
    // ⚠️ matter.js accepts a selected area that is no longer in the list, and
    // leaves it to the device to take it out. Both go in one write.
    await matterApi.updateAccessoryState(uuid, 'serviceArea', {
      supportedAreas,
      selectedAreas: (state.selectedAreas ?? []).filter((id: number) => shown.includes(id)),
    })
    given.shown = shown
    this.log.info(`${vacuumDevice._name}: the rooms changed, Matter now has: ${supportedAreas.map(area => area.areaInfo.locationInfo.locationName).join(', ')}`)
  }

  /**
   * Re-read the vacuum and push the result into Matter, shortly after a command.
   *
   * ⚠️ The delay is deliberate and must not be removed. The cloud does not
   * report the new state instantly — on a real vacuum the command landed at
   * 9:17:53 and the vacuum only reported it back at 9:17:54 — so refreshing
   * immediately would re-publish the OLD state and undo the point of doing this.
   */
  private _refreshMatterStateAfterCommand(uuid: string): void {
    const refresh = this.matterRefreshers.get(uuid)
    if (!refresh) {
      return
    }
    setTimeout(() => {
      void refresh().catch(() => {
        // The periodic poll is the backstop, so a failed nudge is not worth a log line.
      })
    }, COMMAND_SETTLE_DELAY)
  }
}
