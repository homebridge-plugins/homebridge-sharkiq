import { basicFields, definePluginUi, devicesTab, settingsTab, supportTab } from '@bwp91/plugin-ui-kit'

import logo from '../branding/Homebridge_x_SharkIQ.svg'
import Intro from './Intro.vue'
import LoginHelper from './LoginHelper.vue'

export default definePluginUi({
  name: 'homebridge-sharkiq',
  logo: { src: logo, width: '60%' },
  firstConfig: { name: 'SharkIQ' },
  intro: Intro,
  // The settings form adds default values, also when a user only looks and presses Save. So it does not open by itself
  opens: 'devices',
  tabs: [
    // The login helper is above the settings form
    settingsTab({ component: LoginHelper, keep: true }),
    devicesTab({ fields: basicFields, note: 'External Accessories Will Not Display Here.' }),
    supportTab(),
  ],
})
