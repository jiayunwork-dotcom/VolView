import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, nextTick } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import type * as SentryVue from '@sentry/vue';
import type * as ErrorReportingModule from '@/src/utils/errorReporting';

const DSN = 'http://public@127.0.0.1:1999/1';
const STORAGE_KEY = 'error-reporting-off';
const GLOBAL_ERROR_MARKER = 'error-reporting-regression-global-error';
const WEBGL_MESSAGE = 'WebGL2 context was lost';

type Envelope = unknown;

interface Harness {
  Sentry: typeof SentryVue;
  errorReporting: typeof ErrorReportingModule;
  client: NonNullable<ReturnType<typeof SentryVue.getClient>>;
  sends: Envelope[];
  sendMock: ReturnType<typeof vi.fn>;
  store: ReturnType<typeof ErrorReportingModule.useErrorReporting>;
}

async function loadHarness(persistedOff: boolean): Promise<Harness> {
  // The DSN is read from import.meta.env at module evaluation, so the module
  // must be (re)imported after stubbing the env.
  vi.resetModules();
  vi.stubEnv('VITE_SENTRY_DSN', DSN);
  localStorage.clear();
  if (persistedOff) localStorage.setItem(STORAGE_KEY, 'true');

  const Sentry = await import('@sentry/vue');
  const errorReporting = await import('@/src/utils/errorReporting');

  const app = createApp({ render: () => null });
  errorReporting.init(app as never);

  const client = Sentry.getClient();
  if (!client)
    throw new Error('errorReporting.init did not create a Sentry client');

  // Replace the network transport with a recording one. The SDK gates
  // transport.send on options.enabled, which is exactly the switch under test.
  const sends: Envelope[] = [];
  const sendMock = vi.fn(async (envelope: Envelope) => {
    sends.push(envelope);
    return {};
  });
  (client as unknown as { _transport: unknown })._transport = {
    send: sendMock,
    flush: vi.fn(async () => true),
  };
  await Sentry.flush(2000);
  sendMock.mockClear();
  sends.length = 0;

  setActivePinia(createPinia());
  const store = errorReporting.useErrorReporting();

  return { Sentry, errorReporting, client, sends, sendMock, store };
}

const envelopeText = (envelope: Envelope) => JSON.stringify(envelope);

const countMarker = (sends: Envelope[], marker: string) =>
  sends.filter((envelope) => envelopeText(envelope).includes(marker)).length;

describe('error reporting switch', () => {
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it('creates the client disabled when the saved choice is off and drops events', async () => {
    const h = await loadHarness(true);

    expect(h.errorReporting.errorReportingConfigured).toBe(true);
    expect(h.client.getOptions().enabled).toBe(false);
    expect(h.store.disableReporting).toBe(true);

    h.Sentry.captureException(new Error(GLOBAL_ERROR_MARKER));
    h.Sentry.captureMessage(WEBGL_MESSAGE);
    await h.Sentry.flush(2000);

    // The app still shows its own toast through useGlobalErrorHook; the Sentry
    // receiver must not see anything while the switch is off.
    expect(h.sendMock).not.toHaveBeenCalled();
    expect(h.sends).toHaveLength(0);
  });

  it('toggling on in Settings starts delivery, and off periods are never replayed', async () => {
    const h = await loadHarness(true);

    // Events from the initial off period.
    h.Sentry.captureException(new Error(`${GLOBAL_ERROR_MARKER}-while-off`));
    h.Sentry.captureMessage(WEBGL_MESSAGE);
    await h.Sentry.flush(2000);
    expect(h.sendMock).not.toHaveBeenCalled();

    // The Settings switch binds reportingEnabled = !store.disableReporting;
    // flipping it writes the store the same way the UI watcher does.
    h.store.disableReporting = false;
    await nextTick();
    expect(h.client.getOptions().enabled).toBe(true);
    expect(localStorage.getItem(STORAGE_KEY)).toBe('false');

    h.Sentry.captureException(new Error(`${GLOBAL_ERROR_MARKER}-while-on`));
    h.Sentry.captureMessage(WEBGL_MESSAGE);
    await h.Sentry.flush(2000);

    expect(h.sendMock).toHaveBeenCalledTimes(2);
    expect(countMarker(h.sends, `${GLOBAL_ERROR_MARKER}-while-on`)).toBe(1);
    expect(countMarker(h.sends, WEBGL_MESSAGE)).toBe(1);
    // Neither off-period event was buffered for a later send.
    expect(countMarker(h.sends, 'while-off')).toBe(0);

    // Turn the switch off again: events in this interval must be dropped.
    h.store.disableReporting = true;
    await nextTick();
    expect(h.client.getOptions().enabled).toBe(false);
    expect(localStorage.getItem(STORAGE_KEY)).toBe('true');

    h.Sentry.captureException(new Error(`${GLOBAL_ERROR_MARKER}-off-again`));
    h.Sentry.captureMessage(WEBGL_MESSAGE);
    await h.Sentry.flush(2000);
    expect(h.sendMock).toHaveBeenCalledTimes(2);

    // Re-enable: only the new events are delivered; the closed interval's
    // events are still not backfilled.
    h.store.disableReporting = false;
    await nextTick();
    expect(h.client.getOptions().enabled).toBe(true);

    h.Sentry.captureException(new Error(`${GLOBAL_ERROR_MARKER}-on-again`));
    h.Sentry.captureMessage(WEBGL_MESSAGE);
    await h.Sentry.flush(2000);

    expect(h.sendMock).toHaveBeenCalledTimes(4);
    expect(countMarker(h.sends, `${GLOBAL_ERROR_MARKER}-on-again`)).toBe(1);
    expect(countMarker(h.sends, `${GLOBAL_ERROR_MARKER}-off-again`)).toBe(0);
    expect(countMarker(h.sends, 'while-off')).toBe(0);
    // The WebGL message is sent once per enabled burst (two bursts here).
    expect(countMarker(h.sends, WEBGL_MESSAGE)).toBe(2);
  });

  it('starts enabled when there is no saved choice and persists the toggle', async () => {
    const h = await loadHarness(false);

    expect(h.client.getOptions().enabled).not.toBe(false);
    expect(h.store.disableReporting).toBe(false);
    expect(localStorage.getItem(STORAGE_KEY)).toBe('false');

    h.store.disableReporting = true;
    await nextTick();
    expect(h.client.getOptions().enabled).toBe(false);
    expect(localStorage.getItem(STORAGE_KEY)).toBe('true');
  });
});
