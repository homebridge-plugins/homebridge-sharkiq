/**
 * Application constants for homebridge-sharkiq
 */

export const VACUUM_SPEEDS = {
  OFF: 0,
  ECO: 30,
  NORMAL: 60,
  MAX: 90,
} as const

export const TIMEOUTS = {
  LOGIN_DELAY: 1000,
  CAPTCHA_DELAY: 5000,
  PAUSED_UPDATE_DELAY: 100,
  DEFAULT_DOCKED_UPDATE_INTERVAL: 5000,
  TOKEN_EXPIRATION_BUFFER: 600,
  // The first wait before looking for the vacuums again. It doubles each time,
  // up to the longest: that is an hour once a vacuum works, as what is missing
  // then can also be an appliance that never gives an answer.
  SEARCH_RETRY: 30 * 1000,
  SEARCH_RETRY_MAX: 5 * 60 * 1000,
  SEARCH_RETRY_MAX_PARTIAL: 60 * 60 * 1000,
  // How long the file with the room names can take, and the wait before it is
  // read again when it gave no names
  ROOM_FILE: 10 * 1000,
  ROOM_FILE_RETRY: 15 * 60 * 1000,
} as const
