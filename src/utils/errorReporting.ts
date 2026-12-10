import { getGPUInfo } from '@/src/utils/gpuInfo';
import * as Sentry from '@sentry/vue';
import { useLocalStorage } from '@vueuse/core';
import { defineStore } from 'pinia';
import { App, ref, watch } from 'vue';

const { VITE_SENTRY_DSN, VITE_SENTRY_ENVIRONMENT } = import.meta.env;

export const LOCAL_STORAGE_KEY = 'error-reporting-off';

export const errorReportingConfigured = !!VITE_SENTRY_DSN;

/**
 * The persisted opt-out. A missing or any other value means reporting is
 * enabled; only the literal string `"true"` opts out.
 */
export const isErrorReportingDisabled = () =>
  localStorage.getItem(LOCAL_STORAGE_KEY) === 'true';

/**
 * Flips the live Sentry client on/off. `Sentry.init` always creates the
 * client when a DSN is configured -- even when the saved choice is off --
 * because a client that was never initialized has no options for the
 * Settings switch to toggle. With `enabled: false` the client drops events
 * before transport, so nothing is buffered and later replayed.
 */
export const setErrorReportingEnabled = (enabled: boolean) => {
  const client = Sentry.getClient();
  if (client) client.getOptions().enabled = enabled;
};

export const init = (app: App<Element>) => {
  if (!errorReportingConfigured) return;

  Sentry.init({
    app,
    dsn: VITE_SENTRY_DSN,
    environment: VITE_SENTRY_ENVIRONMENT || undefined,
    enabled: !isErrorReportingDisabled(),
  });

  try {
    Sentry.setContext('gpu', getGPUInfo());
  } catch (err) {
    Sentry.captureException(err);
  }
};

export const useErrorReporting = defineStore('error-reporting', () => {
  const disableReportingStorage = useLocalStorage(LOCAL_STORAGE_KEY, 'false');

  const disableReporting = ref(disableReportingStorage.value === 'true');

  // sync boolean to local storage and the Sentry client
  watch(disableReporting, (disabled) => {
    disableReportingStorage.value = String(disabled);
    setErrorReportingEnabled(!disabled);
  });

  return { disableReporting };
});
