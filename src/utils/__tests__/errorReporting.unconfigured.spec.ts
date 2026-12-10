import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, nextTick } from 'vue';
import { createPinia, setActivePinia } from 'pinia';

const STORAGE_KEY = 'error-reporting-off';

// When the build ships without VITE_SENTRY_DSN the Settings switch is hidden
// and initialization must stay a safe no-op; the store still persists the
// choice for a build that later enables reporting.
describe('error reporting without a DSN', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('VITE_SENTRY_DSN', '');
    localStorage.clear();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    localStorage.clear();
  });

  it('does not initialize Sentry and keeps the toggle store working', async () => {
    const Sentry = await import('@sentry/vue');
    const errorReporting = await import('@/src/utils/errorReporting');
    const app = createApp({ render: () => null });

    expect(errorReporting.errorReportingConfigured).toBe(false);
    expect(() => errorReporting.init(app as never)).not.toThrow();
    expect(Sentry.getClient()).toBeUndefined();

    setActivePinia(createPinia());
    const store = errorReporting.useErrorReporting();

    store.disableReporting = true;
    await nextTick();
    expect(localStorage.getItem(STORAGE_KEY)).toBe('true');

    store.disableReporting = false;
    await nextTick();
    expect(localStorage.getItem(STORAGE_KEY)).toBe('false');
  });
});
