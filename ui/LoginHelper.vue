<script setup lang="ts">
/** Helps a user to log in at SharkClean. The plugin's own server.ts makes the address and stores the login. */
import { ButtonRow, copyText, FormField, getHost, readConfig, request, showError, StateBadge, UiCard, withSpinner } from '@bwp91/plugin-ui-kit'
import { onMounted, ref } from 'vue'

const status = ref<{ loggedIn: boolean, message: string }>()
const loginUrl = ref('')
const answer = ref('')

/** The region can be changed in the form below a moment ago, so it is read again each time. */
async function isEurope(): Promise<boolean> {
  return !!(await readConfig())?.europe
}

async function refreshStatus(): Promise<void> {
  try {
    status.value = await request('/getAuthStatus')
  } catch {
    status.value = { loggedIn: false, message: 'Unknown' }
  }
}

async function makeUrl(): Promise<void> {
  try {
    const { url } = await withSpinner(async () => request('/generateOAuthUrl', { europe: await isEurope() }))
    loginUrl.value = url
    getHost().toast.success('OAuth URL generated.', 'Success')
  } catch (error) {
    showError(error)
  }
}

async function copyUrl(): Promise<void> {
  if (await copyText(loginUrl.value)) {
    getHost().toast.success('OAuth URL copied to clipboard.', 'Copied')
  } else {
    getHost().toast.error('Unable to copy automatically - please select the URL and copy it manually.', 'Error')
  }
}

async function exchangeCode(): Promise<void> {
  const callbackOrCode = answer.value.trim()
  if (!callbackOrCode) {
    getHost().toast.error('Paste callback URL or OAuth code first.', 'Missing Value')
    return
  }
  try {
    await withSpinner(async () => request('/exchangeOAuthCode', { callbackOrCode, europe: await isEurope() }))
    answer.value = ''
    getHost().toast.success('OAuth login complete. Restart Homebridge.', 'Success')
    await refreshStatus()
  } catch (error) {
    showError(error)
  }
}

onMounted(refreshStatus)
</script>

<template>
  <UiCard title="Log In to SharkClean" text="Use this helper to log in without browser automation.">
    <template #aside>
      <StateBadge :kind="status ? status.loggedIn ? 'good' : 'bad' : 'plain'">
        {{ status?.message ?? 'Checking…' }}
      </StateBadge>
    </template>
    <ol class="uk-steps mb-3">
      <li>Press <strong>Generate Login URL</strong> and open it in your browser.</li>
      <li>Sign in to SharkClean and copy the final callback URL (or just the code value).</li>
      <li>Paste it below and press <strong>Exchange Code</strong>.</li>
    </ol>
    <ButtonRow>
      <button type="button" class="btn btn-primary" @click="makeUrl">
        Generate Login URL
      </button>
      <button type="button" class="btn btn-elegant" @click="withSpinner(refreshStatus)">
        Refresh Status
      </button>
    </ButtonRow>
    <FormField v-if="loginUrl" v-slot="{ id }" label="OAuth Login URL">
      <div class="input-group">
        <input :id="id" type="text" class="form-control" readonly :value="loginUrl">
        <button class="btn btn-elegant" type="button" @click="copyUrl">
          Copy
        </button>
      </div>
    </FormField>
    <FormField v-slot="{ id }" label="Callback URL or OAuth Code">
      <textarea :id="id" v-model="answer" class="form-control" rows="2" placeholder="com.sharkninja.shark://...callback?code=...&state=..." />
    </FormField>
    <ButtonRow>
      <button type="button" class="btn btn-primary" @click="exchangeCode">
        Exchange Code
      </button>
    </ButtonRow>
  </UiCard>
</template>
