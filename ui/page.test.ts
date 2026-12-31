import { openPage } from '@bwp91/plugin-ui-kit/testing'
import { afterEach, describe, expect, it, vi } from 'vitest'

import ui from './main.js'
import sample from './sample.js'

afterEach(() => {
  document.body.innerHTML = ''
})

function open(data = {}) {
  return openPage(ui, {
    ...sample,
    ...data,
  }, 'SharkIQ')
}

describe('the settings page', () => {
  it('keeps all settings as they were when a user looks around and saves', async () => {
    const { click, host } = await open()
    for (const { label } of [...ui.tabs, ui.tabs[0]]) {
      await click(label)
    }
    expect(host.save()).toEqual([
      { platform: 'SharkIQ', ...sample.config },
    ])
  })

  it('gives a new user the first settings', async () => {
    const { click, host } = await open({ config: undefined })
    await click('Continue →')
    expect(host.save()).toEqual([
      {
        platform: 'SharkIQ',
        ...{ name: 'SharkIQ' },
      },
    ])
  })

  it('opens on My Devices, so the settings form does not add its default values by itself', async () => {
    const { host, page } = await open()
    expect(page.find('[aria-current="page"]').text()).toBe('My Devices')
    expect(host.isFormShown).toBe(false)
  })

  it('shows the details of a device', async () => {
    const { click, text } = await open()
    await click('My Devices')
    expect(text()).toContain('Serial NumberDSN1')
    expect(text()).toContain('ModelRV1000')
    expect(text()).toContain('Firmware Version1.6.12')
    expect(text()).toContain('Devices that you add to the Home app one by one (external accessories) are not listed here.')
  })
})

describe('the login helper', () => {
  async function openLogin(data = {}) {
    const opened = await open(data)
    await opened.click('Settings')
    return opened
  }

  it('is above the settings form, and says if the user is logged in', async () => {
    const { host, page } = await openLogin()
    expect(host.isFormShown).toBe(true)
    expect(page.find('.badge').text()).toBe('Not logged in')
  })

  it('makes an address for the region that was just chosen in the form', async () => {
    const { box, click, host } = await openLogin()
    host.typeInForm(config => config.europe = false)
    await click('Generate Login URL')
    expect(box('OAuth Login URL').element.value).toBe('https://login.example.com/?region=us')
  })

  it('sends the answer of the user, and asks for the new status', async () => {
    let isLoggedIn = false
    const exchange = vi.fn(() => {
      isLoggedIn = true
      return { success: true }
    })
    const { click, host, page } = await openLogin({
      requests: {
        ...sample.requests,
        '/exchangeOAuthCode': exchange,
        '/getAuthStatus': () => ({
          loggedIn: isLoggedIn,
          message: isLoggedIn ? 'Logged in' : 'Not logged in',
        }),
      },
    })
    await click('Exchange Code')
    expect(host.toasts.at(-1)!.title).toBe('Missing Value')
    expect(exchange).not.toHaveBeenCalled()

    await page.find('textarea').setValue('  com.sharkninja.shark://x?code=1  ')
    await click('Exchange Code')
    expect(exchange).toHaveBeenCalledWith({ callbackOrCode: 'com.sharkninja.shark://x?code=1', europe: true })
    expect(page.find('.badge').text()).toBe('Logged in')
    expect(page.find('textarea').element.value).toBe('')
  })

  it('keeps the address and the answer when the user looks at another tab', async () => {
    const { box, click, page } = await openLogin()
    await click('Generate Login URL')
    await page.find('textarea').setValue('half')
    await click('Support')
    await click('Settings')
    expect(page.find('textarea').element.value).toBe('half')
    expect(box('OAuth Login URL').element.value).toContain('login.example.com')
  })

  it('tells the user when the login fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const { click, host, page } = await openLogin({ requests: {} })
    await page.find('textarea').setValue('code')
    await click('Exchange Code')
    expect(host.toasts.at(-1)).toMatchObject({ title: 'Error', type: 'error' })
    expect(page.find('textarea').element.value).toBe('code')
  })
})
