import type { Sample } from '@bwp91/plugin-ui-kit/testing'

/** Made-up data for the tests and for `npm run ui:preview`. */
export default {
  config: {
    name: 'SharkIQ',
    europe: true,
    vacuums: ['A1'],
  },
  accessories: [
    {
      UUID: '1',
      displayName: 'Robot',
      context: { newApiOnly: false },
      services: [
        {
          constructorName: 'AccessoryInformation',
          characteristics: [
            { displayName: 'Serial Number', value: 'DSN1' },
            { displayName: 'Model', value: 'RV1000' },
            { displayName: 'Firmware Revision', value: '1.6.12' },
          ],
        },
      ],
    },
  ],
  requests: {
    '/exchangeOAuthCode': () => ({ success: true }),
    '/generateOAuthUrl': ({ europe }) => ({ url: `https://login.example.com/?region=${europe ? 'eu' : 'us'}` }),
    '/getAuthStatus': () => ({ loggedIn: false, message: 'Not logged in' }),
  },
} satisfies Sample
