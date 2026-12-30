import type { API, Characteristic, DynamicPlatformPlugin, Logger, PlatformAccessory, PlatformConfig, Service } from 'homebridge'

import type { AylaApi } from './sharkiq-js/ayla_api.js'

import { join } from 'node:path'

import { TIMEOUTS } from './constants.js'
import { CloudUnreachableError } from './errorHandling.js'
import { Login } from './login.js'
import { SharkIQAccessory } from './platformAccessory.js'
import { PLATFORM_NAME, PLUGIN_NAME } from './settings.js'
import { get_ayla_api } from './sharkiq-js/ayla_api.js'
import { global_vars } from './sharkiq-js/const.js'
import { Properties } from './sharkiq-js/properties.js'
import { ROOM_CLEAN_PRESETS, SharkIqVacuum } from './sharkiq-js/sharkiq.js'
import { SkegoxApi } from './sharkiq-js/skegox_api.js'
import { safeTimerMs } from './utils.js'

// SharkIQPlatform Main Class
export class SharkIQPlatform implements DynamicPlatformPlugin {
  public readonly Service: typeof Service
  public readonly Characteristic: typeof Characteristic

  // this is used to track restored cached accessories
  public readonly accessories: PlatformAccessory[] = []
  // Device vacuums object array
  public vacuumDevices: SharkIqVacuum[] = []
  // Whether every vacuum each SharkNinja API holds could be read this time
  protected aylaListComplete = false
  protected newApiListComplete = false
  // Whether the first search for vacuums is over. An accessory still without its
  // vacuum then shows no response, until a later search finds it.
  private searchDone = false
  private searchTimer?: ReturnType<typeof setTimeout>
  // Set at shutdown, so that nothing new is started on the way out
  private stopped = false
  // Kept for the next search. The vacuums use it too, and two of them would
  // each refresh the same saved login.
  private aylaApi?: AylaApi
  // Whether only a new sign-in helps. Trying a refused login again and again
  // could lock the account.
  private loginRefused = false
  // The same for the newer API, which has a login of its own
  private newApiRefused = false
  // The UUIDs of the vacuums which are set up, so that a later search leaves
  // them alone
  protected readonly alreadySetUp = new Set<string>()
  // Every vacuum in HomeKit, to stop their timers. `accessories` only has the
  // restored ones, and none that are published as external accessories.
  private readonly controls: SharkIQAccessory[] = []

  constructor(
    public readonly log: Logger,
    public readonly config: PlatformConfig,
    public readonly api: API,
  ) {
    this.Service = this.api.hap.Service
    this.Characteristic = this.api.hap.Characteristic
    this.log.debug('Finished initializing platform:', this.config.name)

    // Start plugin and attempt to login
    // Stop polling on the way out, so the timers do not keep calling the cloud -
    // or hold the process open - after Homebridge has said stop
    this.api.on('shutdown', () => {
      this.stopped = true
      clearTimeout(this.searchTimer)
      this.shutdownPolling()
    })

    this.api.on('didFinishLaunching', () => void this.findVacuums())
  }

  /**
   * Look for the vacuums, and look again later when the cloud did not give all
   * of them. After a power cut the internet can come back minutes after Homebridge.
   */
  private async findVacuums(attempt = 0): Promise<void> {
    let devices: SharkIqVacuum[] = []
    try {
      devices = await this.login()
    } catch (error: any) {
      this.log.error('Error with login.')
      this.log.error(error instanceof CloudUnreachableError
        ? error.message
        : error)
    }

    // Homebridge can shut down while the cloud answers
    if (this.stopped) {
      return
    }

    const before = this.vacuumDevices.length
    try {
      this.addVacuums(devices)
    } catch (error: any) {
      // This is not about the connection, so it would go wrong again
      this.log.error('Could not set up the vacuums. Restart Homebridge to try again.')
      this.log.error(error)
      return
    } finally {
      this.searchDone = true
    }

    if (this.loginRefused) {
      this.log.error('The SharkNinja login does not work, so the plugin does not try again by itself. Sign in again through the OAuth Assistant in the plugin settings, then restart Homebridge.')
    }
    if (!this.lookAgain) {
      return
    }
    const longest = this.vacuumDevices.length > 0
      ? TIMEOUTS.SEARCH_RETRY_MAX_PARTIAL
      : TIMEOUTS.SEARCH_RETRY_MAX
    // Start with short waits again when this search did find something
    const tries = this.vacuumDevices.length > before
      ? 0
      : attempt
    const delay = Math.min(TIMEOUTS.SEARCH_RETRY * 2 ** tries, longest)
    this.log.warn(`Could not get everything from the SharkNinja cloud, trying again in ${delay / 1000} seconds.`)
    this.searchTimer = setTimeout(() => void this.findVacuums(tries + 1), delay)
  }

  /** Whether looking again later can give more than the last time */
  protected get lookAgain(): boolean {
    return !this.loginRefused
      && (!this.aylaListComplete || (!this.newApiListComplete && !this.newApiRefused))
  }

  /** Set up the vacuums that the cloud gave, except the ones which are set up already */
  private addVacuums(devices: SharkIqVacuum[]): void {
    const discovered = devices.map(device => String(device._dsn))
    this.log.info(`Found ${devices.length} vacuum(s) on your account: ${discovered.join(', ') || 'none'}`)
    // An empty list is not proof the account has no vacuums. Every fetch
    // failure inside the Ayla client is swallowed and returned as an empty
    // array, so the internet being down at startup used to look exactly like
    // "the owner deleted their vacuum" - and discoverDevices() then removed
    // every cached accessory, taking its room, scenes and automations with it.
    if (devices.length === 0) {
      this.log.warn('No vacuums came back from the SharkNinja account this time, so the existing accessories have been left alone.')
      return
    }

    // Normalise the DSNs so a copy/paste from the Shark app with a different case
    // or a stray space still matches what the account returns. DSNs are unique
    // regardless of case, so this is safe (#64, #70).
    const normalise = (dsn: unknown) => String(dsn).trim().toUpperCase()
    const configuredDsns = Array.isArray(this.config.vacuums)
      ? (this.config.vacuums as unknown[]).filter((dsn): dsn is string => typeof dsn === 'string' && dsn.trim() !== '')
      : []
    const wanted = new Set(configuredDsns.map(normalise))
    // With no DSNs configured, add every vacuum on the account. This is the
    // documented single-vacuum workaround for the DSN-matching problem, and it
    // needs no config at all (#64, #68).
    if (wanted.size === 0) {
      this.log.info('No vacuum DSNs configured, adding all vacuums found on your account.')
    }

    const known = new Map(this.vacuumDevices.map(device => [
      normalise(device._dsn),
      device,
    ]))
    for (const device of devices) {
      const dsn = normalise(device._dsn)
      const existing = known.get(dsn)
      if (existing) {
        // Found by an earlier search, when maybe only one of the two APIs gave
        // an answer. The other one can be used from now on.
        if (device.skegox?.available(dsn)) {
          existing.skegox = device.skegox
        }
        existing.newApiOnly &&= device.newApiOnly
      } else if (wanted.size === 0 || wanted.has(dsn)) {
        known.set(dsn, device)
        this.vacuumDevices.push(device)
      }
    }
    if (this.vacuumDevices.length === 0) {
      this.log.warn(`None of the DSNs provided matched the vacuum(s) on your account. Configured: [${configuredDsns.join(', ')}], discovered: [${discovered.join(', ')}]. Leave the DSN list empty to add every vacuum on your account.`)
    }

    this.discoverDevices()
  }

  // Attempt to login and fetch devices.
  login = async (): Promise<SharkIqVacuum[]> => {
    const europe = this.config.europe || false
    const storagePath = this.api.user.storagePath()
    const auth_file = join(storagePath, global_vars.FILE)
    const oauth_file = join(storagePath, global_vars.OAUTH.FILE)
    const oAuthCode = this.config.oAuthCode || ''
    // There used to be an email/password path announced here. Nothing ever
    // authenticated with those values - Login.checkLogin only implements OAuth -
    // and neither key was in the settings schema, so anyone who hand-edited them
    // in was told the plugin was using them and then handed a login failure.
    if (this.config.email || this.config.password) {
      this.log.warn('Email and password are not used by this plugin. Sign in with the OAuth flow in the Homebridge UI instead.')
    }
    if (oAuthCode && typeof oAuthCode === 'string' && oAuthCode.trim() !== '') {
      this.log.info('Valid OAuth code present, using OAuth login method.')
    }

    this.aylaListComplete = false
    this.newApiListComplete = false
    try {
      if (!this.aylaApi) {
        try {
          await new Login(this.log, auth_file, oauth_file, oAuthCode, europe).checkLogin()
        } catch (error) {
          this.loginRefused = !(error instanceof CloudUnreachableError)
          throw error
        }
        this.aylaApi = get_ayla_api(auth_file, this.log, europe)
        await this.aylaApi.sign_in()
      }
      const ayla_api = this.aylaApi
      let devices = await ayla_api.get_devices().finally(() => {
        this.aylaListComplete = ayla_api.listComplete
        this.loginRefused = ayla_api.loginRefused
      })
      const skegox = await this.enableSkegox(devices, storagePath, europe)
      // Newer vacuums are dropping off the Ayla account altogether: the
      // SharkClean app still shows them because it uses the newer API, while
      // the Ayla list lacks them (#91). An account can hold both kinds.
      if (skegox) {
        devices = [
          ...devices,
          ...await this.adoptNewApiVacuums(ayla_api, skegox, europe, devices),
        ]
      }
      // Room cleans default to the app's plain "Clean". Matrix Clean is the
      // app's second button for a room - two passes, different mode key (#41).
      const roomCleanPreset = this.config.matrixClean ? ROOM_CLEAN_PRESETS.matrix : ROOM_CLEAN_PRESETS.standard
      devices.forEach((device) => {
        device.roomCleanOptions = { ...roomCleanPreset }
      })
      this.log.debug(`Room cleans will use ${this.config.matrixClean ? 'Matrix Clean' : 'a standard clean'}.`)
      return devices
    } catch (error) {
      return Promise.reject(error)
    }
  }

  // Connect to the newer SharkNinja device API and link each vacuum to it.
  // Newer vacuums only act on commands sent through this API, so commands are
  // routed there first when the vacuum is known to it (#68). Needs the Auth0
  // token set that the OAuth Assistant stores at sign-in - without it the
  // plugin keeps working through the Ayla API alone.
  enableSkegox = async (devices: SharkIqVacuum[], storagePath: string, europe: boolean): Promise<SkegoxApi | null> => {
    if (this.newApiRefused) {
      return null
    }
    const auth0_file = join(storagePath, global_vars.AUTH0_FILE)
    try {
      const skegox = new SkegoxApi(this.log, auth0_file, europe)
      const mapped = await skegox.init()
      this.newApiListComplete = skegox.listComplete
      if (mapped > 0) {
        devices.forEach((device) => {
          device.skegox = skegox
        })
        // Matter gets the first rooms from what is known at the start, and for a
        // newer vacuum the older API can have old rooms, or none (#115)
        await Promise.all(devices.map(device => device._apply_skegox_state()))
        this.log.info(`Connected to the new SharkNinja API (${mapped} vacuum(s) linked) - commands will be sent there first.`)
        return skegox
      }
      this.log.info('No vacuums found on the new SharkNinja API - commands will use the Ayla API.')
      return null
    } catch (error) {
      if (error instanceof CloudUnreachableError) {
        this.log.warn(`Could not reach the new SharkNinja API this time. (${error.message})`)
        return null
      }
      this.newApiRefused = true
      this.log.info(`Could not connect to the new SharkNinja API - commands will use the Ayla API. If a vacuum ignores start/stop commands, sign in again through the OAuth Assistant in the plugin settings to enable the new API. (${error})`)
      return null
    }
  }

  // Build vacuums from the newer SharkNinja API that the older Ayla API does
  // not list. Everything these vacuums read and write goes to the newer API,
  // which is where their state lives (#91).
  adoptNewApiVacuums = async (ayla_api: AylaApi, skegox: SkegoxApi, europe: boolean, known: SharkIqVacuum[] = []): Promise<SharkIqVacuum[]> => {
    const adopted: SharkIqVacuum[] = []
    const knownDsns = new Set(known.map(device => String(device._dsn).trim().toUpperCase()))
    for (const entry of skegox.listDevices()) {
      if (knownDsns.has(entry.dsn)) {
        continue
      }
      const vacuum = new SharkIqVacuum(ayla_api, {
        dsn: entry.dsn,
        // Ayla's device key and OEM model are unknown here, and nothing this
        // vacuum does needs them - every request goes to the newer API
        key: '',
        oem_model: entry.model,
        product_name: entry.name,
      }, this.log, europe)
      vacuum.skegox = skegox
      vacuum.newApiOnly = true
      if (await vacuum.update([]) !== 0) {
        this.newApiListComplete = false
        this.log.warn(`Could not read "${entry.name}" (${entry.dsn}) from the new SharkNinja API, so it is left out for now.`)
        continue
      }
      vacuum._update_metadata()
      // A SharkNinja account holds every appliance the brand makes, so the
      // same test the Ayla path uses decides what is a vacuum (#85)
      if (vacuum.get_property_value(Properties.OPERATING_MODE) === undefined) {
        this.log.info(`Ignoring "${entry.name}" (${entry.dsn}) - it is on the new SharkNinja API but is not a vacuum.`)
        continue
      }
      if (!vacuum._vac_model_number && entry.model) {
        vacuum._vac_model_number = entry.model
      }
      adopted.push(vacuum)
    }
    if (adopted.length > 0) {
      this.log.info(`The older SharkNinja API does not list ${adopted.length} of your vacuum(s), so they were taken from the newer one instead.`)
    }
    return adopted
  }

  // Restore accessory cache.
  configureAccessory(accessory: PlatformAccessory): void {
    this.log.info('Loading accessory from cache:', accessory.displayName)

    this.guardRestoredAccessory(accessory)
    this.accessories.push(accessory)
  }

  // Handlers for a restored accessory, until SharkIQAccessory replaces them with
  // its own. Without any, HomeKit accepts a command that nothing sends to the
  // vacuum, and shows the last known state as if it were current.
  private guardRestoredAccessory(accessory: PlatformAccessory): void {
    const { HapStatusError, HAPStatus } = this.api.hap
    const { Active, BatteryLevel, ChargingState, ContactSensorState, On, RotationSpeed, StatusLowBattery } = this.Characteristic
    const noResponse = () => new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE)
    const commands = [Active, On, RotationSpeed]
    const states = [
      ...commands,
      BatteryLevel,
      ChargingState,
      ContactSensorState,
      StatusLowBattery,
    ]
    for (const service of accessory.services) {
      for (const state of states.filter(state => service.testCharacteristic(state))) {
        const characteristic = service.getCharacteristic(state)
        characteristic.onGet(() => {
          if (this.searchDone) {
            throw noResponse()
          }
          return characteristic.value
        })
        if (commands.includes(state)) {
          characteristic.onSet(() => {
            throw noResponse()
          })
        }
      }
    }
  }

  // Stop every timer this platform started. Overridden by the Matter platform,
  // which owns its own poll timers.
  protected shutdownPolling(): void {
    this.controls.forEach(control => control.shutdown())
  }

  // Add vacuums to Homebridge.
  discoverDevices(): void {
    const externalAccessory = this.config.externalAccessory || false
    const newAccessories: PlatformAccessory[] = []
    const activeAccessories: PlatformAccessory[] = []
    const cachedActiveAccessories: PlatformAccessory[] = []
    // A copy, not a reference. This used to alias `this.accessories`, and the
    // sweep at the end splices that same array while walking it - so with three
    // stale accessories only the middle one was actually unregistered, and the
    // other two stayed in HomeKit as ghost tiles that could never be cleaned up.
    let unusedDeviceAccessories = [...this.accessories]

    const invertDockedStatus = this.config.invertDockedStatus || false
    // Clamped: this value is used as a timer delay in milliseconds, and past
    // 2147483647 a Node timer does not throw - it quietly becomes 1 ms, which
    // would poll the vacuum a thousand times a second.
    const dockedUpdateInterval = safeTimerMs(this.config.dockedUpdateInterval || TIMEOUTS.DEFAULT_DOCKED_UPDATE_INTERVAL)
    // Off by default: each adds a tile to Home, so an existing setup must look
    // exactly as it did until someone asks for them (#88).
    const showErrorSensor = this.config.errorSensor || false
    const showWaterTankSensor = this.config.waterTankSensor || false
    const showMopPlateSensor = this.config.mopPlateSensor || false
    this.vacuumDevices.forEach((vacuumDevice) => {
      const uuid = this.api.hap.uuid.generate(vacuumDevice._dsn.toString())
      if (this.alreadySetUp.has(uuid)) {
        unusedDeviceAccessories = unusedDeviceAccessories.filter(accessory => accessory.UUID !== uuid)
        return
      }
      this.alreadySetUp.add(uuid)
      let accessory = unusedDeviceAccessories.find(accessory => accessory.UUID === uuid)

      if (accessory) {
        unusedDeviceAccessories.splice(unusedDeviceAccessories.indexOf(accessory), 1)
        cachedActiveAccessories.push(accessory)
        // Keep the name Homebridge shows in step with the account. HomeKit owns
        // the name it was first given and this cannot change that - but a
        // vacuum that came through as "unnamed" should not stay that way in the
        // logs and the UI. updateDisplayName also writes the HAP accessory's
        // copy, which a plain assignment misses; it arrived in homebridge 1.10.
        const currentName = vacuumDevice._name?.toString()
        if (currentName && currentName !== accessory.displayName && typeof (accessory as any).updateDisplayName === 'function') {
          (accessory as any).updateDisplayName(currentName)
        }
      } else {
        accessory = new this.api.platformAccessory(vacuumDevice._name.toString(), uuid)
        newAccessories.push(accessory)
      }

      let accessoryInformationService = accessory.getService(this.Service.AccessoryInformation)
      if (!accessoryInformationService) {
        accessoryInformationService = accessory.addService(this.Service.AccessoryInformation)
      }
      accessoryInformationService
        .setCharacteristic(this.Characteristic.Manufacturer, 'Shark')
        .setCharacteristic(this.Characteristic.Model, vacuumDevice._vac_model_number || 'Unknown')
        .setCharacteristic(this.Characteristic.SerialNumber, vacuumDevice._dsn)

      accessory.context.newApiOnly = vacuumDevice.newApiOnly
      activeAccessories.push(accessory)
      const control = new SharkIQAccessory(this, accessory, vacuumDevice, this.api.hap.uuid, this.log, invertDockedStatus, dockedUpdateInterval, showErrorSensor, showWaterTankSensor, showMopPlateSensor);
      (accessory as any).control = control
      this.controls.push(control)
    })

    if (externalAccessory) {
      if (cachedActiveAccessories.length > 0) {
        this.log.info(`Unregistering ${cachedActiveAccessories.length} bridged accessory(ies) before external publishing.`)
        this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, cachedActiveAccessories)
        cachedActiveAccessories.forEach((cachedAccessory) => {
          const index = this.accessories.indexOf(cachedAccessory)
          if (index >= 0) {
            this.accessories.splice(index, 1)
          }
        })
      }

      // Publish all active accessories (new and cached) as external standalone devices.
      // Each will have its own pairing code and appear independently in HomeKit.
      if (activeAccessories.length > 0) {
        this.log.info(`Publishing ${activeAccessories.length} vacuum(s) as external accessory(ies).`)
        this.api.publishExternalAccessories(PLUGIN_NAME, activeAccessories)
      }
    } else {
      this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, newAccessories)
    }

    // A vacuum is missing from the list whenever its API could not be read. That
    // is no proof it was removed from the account, and removing its accessory
    // would take its room and automations with it.
    unusedDeviceAccessories = unusedDeviceAccessories.filter((accessory) => {
      const listComplete = accessory.context.newApiOnly ? this.newApiListComplete : this.aylaListComplete
      if (!listComplete) {
        this.log.warn(`Keeping ${accessory.displayName}, as not every vacuum on the account could be read. It does not respond for now.${this.lookAgain ? '' : ' Restart Homebridge to try again.'}`)
      }
      return listComplete
    })

    if (unusedDeviceAccessories.length > 0) {
      unusedDeviceAccessories.forEach((unusedDeviceAccessory) => {
        this.log.info(`Removing unused accessory with name ${unusedDeviceAccessory.displayName}`)
        const index = this.accessories.indexOf(unusedDeviceAccessory)
        if (index >= 0) {
          this.accessories.splice(index, 1)
        }
      })

      this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, unusedDeviceAccessories)
    }
  }
}
