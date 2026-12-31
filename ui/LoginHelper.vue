<script setup lang="ts">
/** Helps a user to log in at SharkClean. The plugin's own server.ts makes the address and stores the login. */
import { copyText, getHost, readConfig, request, showError, withSpinner } from '@bwp91/plugin-ui-kit'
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
  <div class="card mb-3">
    <div class="card-body">
      <h5 class="card-title mb-2">
        OAuth Assistant
      </h5>
      <p class="mb-2">
        Use this helper to log in without browser automation.
      </p>
      <p class="mb-3">
        <strong class="me-1 mr-1">Status:</strong>
        <span class="badge" :class="status ? status.loggedIn ? 'bg-success badge-success' : 'bg-danger badge-danger' : 'bg-secondary badge-secondary'">{{ status?.message ?? 'Checking...' }}</span>
      </p>
      <ol>
        <li>Click Generate Login URL and open it in your browser.</li>
        <li>Sign in to SharkClean and copy the final callback URL (or just the code value).</li>
        <li>Paste it below and click Exchange Code.</li>
      </ol>
      <div class="mb-3">
        <button type="button" class="btn btn-primary" @click="makeUrl">
          Generate Login URL
        </button>
        <button type="button" class="btn btn-outline-secondary" @click="withSpinner(refreshStatus)">
          Refresh Status
        </button>
      </div>
      <div v-if="loginUrl" class="mb-3">
        <label for="login-url">OAuth Login URL</label>
        <div class="input-group">
          <input id="login-url" type="text" class="form-control" readonly :value="loginUrl">
          <button class="btn btn-outline-secondary m-0" type="button" @click="copyUrl">
            Copy
          </button>
        </div>
      </div>
      <div class="mb-3">
        <label for="login-answer">Callback URL or OAuth Code</label>
        <textarea id="login-answer" v-model="answer" class="form-control" rows="2" placeholder="com.sharkninja.shark://...callback?code=...&state=..." />
      </div>
      <button type="button" class="btn btn-elegant" @click="exchangeCode">
        Exchange Code
      </button>
    </div>
  </div>
</template>
