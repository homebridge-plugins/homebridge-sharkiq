<script setup lang="ts">
import { UiCard } from '@bwp91/plugin-ui-kit'
</script>

<template>
  <UiCard title="How to Link Your Account">
    <ol class="uk-steps">
      <li>
        Open the <strong>Settings</strong> tab. The <strong>Log In to SharkClean</strong> box makes a login link for you.
      </li>
      <li>
        Paste the callback URL (or the code) there, and press <strong>Exchange Code</strong>.
      </li>
      <li>
        Restart Homebridge.
      </li>
    </ol>
  </UiCard>
</template>
