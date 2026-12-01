import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CluvioEmbed, currencyFormat, decodeToken, readParameters } from '../src/index.js';
import type { EmbedOptions, Parameters, TokenState } from '../src/index.js';

const DASHBOARDS = 'https://dashboards.example.com';

/** An unsigned JWT with the given claims: the library only reads tokens, it never verifies them. */
function jwt(claims: Record<string, unknown>): string {
  const encode = (value: unknown) =>
    btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify(value))))
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');
  return `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode(claims)}.signature`;
}

function tokenFor(ttl: number, extra: Record<string, unknown> = {}): string {
  const now = Math.floor(Date.now() / 1000);
  return jwt({ sharing_token: 'link', iat: now, exp: now + ttl, ...extra });
}

/** Stands in for the dashboard's window inside the iframe. */
const frame = { postMessage: vi.fn() };

/** Delivers a message as the dashboard's frame would. */
function fromDashboard(message: unknown, origin = DASHBOARDS, source: unknown = frame): void {
  const event = new MessageEvent('message', { data: JSON.stringify(message), origin });
  Object.defineProperty(event, 'source', { value: source });
  window.dispatchEvent(event);
}

/** Every embed a test mounted, destroyed after it so none of them hears the next test's messages. */
const mounted: CluvioEmbed[] = [];

async function mount(options: Partial<EmbedOptions> = {}) {
  const fetchToken = vi.fn(async () => tokenFor(300));
  const container = document.createElement('div');
  document.body.append(container);
  const embed = await CluvioEmbed.mount({
    container,
    dashboardsUrl: DASHBOARDS,
    dashboardId: 'abcd-efgh-ijkl',
    sharingToken: 'link',
    fetchToken,
    ...options,
  });
  mounted.push(embed);
  return { embed, container, fetchToken, posted: frame.postMessage };
}

describe('CluvioEmbed', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    vi.spyOn(HTMLIFrameElement.prototype, 'contentWindow', 'get').mockReturnValue(frame as unknown as Window);
  });

  afterEach(() => {
    for (const embed of mounted.splice(0)) embed.destroy();
    vi.useRealTimers();
    vi.restoreAllMocks();
    frame.postMessage.mockReset();
    document.body.replaceChildren();
  });

  it('creates the iframe with the token and the page options in its URL', async () => {
    const { embed, container } = await mount({
      locale: 'pt-PT',
      currency: 'EUR',
      darkMode: 'auto',
      parameters: { timerange: 'previous_12_weeks', aggregation: 'week', filters: { kettle_size: ['1kg'] } },
    });

    expect(container.firstElementChild).toBe(embed.iframe);
    const url = new URL(embed.iframe.src);
    expect(url.origin + url.pathname).toBe(`${DASHBOARDS}/dashboards/abcd-efgh-ijkl/shared`);
    expect(Object.fromEntries(url.searchParams)).toEqual({
      sharingToken: 'link',
      sharingSecret: embed.token!.token,
      locale: 'pt-PT',
      currencySymbol: '€',
      currencySymbolPost: 'true',
      darkMode: 'auto',
      timerange: 'previous_12_weeks',
      aggregation: 'week',
      filters: '{"kettle_size":["1kg"]}',
    });
  });

  it('renews at 80% of the lifetime and hands the new token to the dashboard', async () => {
    const { embed, fetchToken, posted } = await mount();
    fromDashboard({ event: 'embedSize', params: { width: 800, height: 600 } });
    const tokens: TokenState[] = [];
    embed.on('token', (state) => tokens.push(state));

    await vi.advanceTimersByTimeAsync(239_000);
    expect(fetchToken).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(fetchToken).toHaveBeenCalledTimes(2);
    expect(tokens).toHaveLength(1);
    expect(tokens[0]).toMatchObject({ reason: 'scheduled', renewals: 1 });
    expect(posted).toHaveBeenCalledWith(
      JSON.stringify({ action: 'updateSharingSecret', params: { sharingSecret: tokens[0]!.token } }),
      DASHBOARDS,
    );
  });

  it('answers secretExpired with a new token, sharing a renewal already under way', async () => {
    let resolve!: (token: string) => void;
    const { embed, fetchToken } = await mount();
    fetchToken.mockImplementation(() => new Promise((r) => (resolve = r)));

    const renewal = embed.renew();
    fromDashboard({ event: 'secretExpired' });
    resolve(tokenFor(300));
    await renewal;

    expect(fetchToken).toHaveBeenCalledTimes(2);
  });

  it('catches up when the page becomes visible after the renewal was due', async () => {
    const { embed, fetchToken } = await mount();
    vi.setSystemTime(Date.now() + 250_000); // the clock moved, the timer did not: the laptop slept

    document.dispatchEvent(new Event('visibilitychange'));
    await vi.waitFor(() => expect(embed.token!.reason).toBe('resumed'));
    expect(fetchToken).toHaveBeenCalledTimes(2);
  });

  it('retries a failed renewal, and reports the failure', async () => {
    const { embed, fetchToken } = await mount();
    const errors: unknown[] = [];
    embed.on('error', (error) => errors.push(error));
    fetchToken.mockRejectedValueOnce(new Error('offline'));

    await vi.advanceTimersByTimeAsync(240_000);
    expect(errors).toEqual([expect.objectContaining({ reason: 'scheduled', retryIn: 2_000 })]);

    await vi.advanceTimersByTimeAsync(2_000);
    expect(fetchToken).toHaveBeenCalledTimes(3);
    expect(embed.token!.renewals).toBe(1);
  });

  it('navigates to another link with a token signed for it, and renews with that link from then on', async () => {
    const { embed, fetchToken, posted } = await mount();
    fromDashboard({ event: 'embedSize', params: { width: 800, height: 600 } });
    const fetchTarget = vi.fn(async () => tokenFor(300, { sharing_token: 'other-link' }));

    const state = await embed.navigate({ dashboardId: 'mnop-qrst-uvwx', sharingToken: 'other-link', fetchToken: fetchTarget });
    expect(state).toMatchObject({ reason: 'navigated', claims: { sharing_token: 'other-link' } });
    expect(posted).toHaveBeenCalledWith(
      JSON.stringify({
        action: 'navigate',
        params: { dashboardId: 'mnop-qrst-uvwx', sharingToken: 'other-link', sharingSecret: state!.token },
      }),
      DASHBOARDS,
    );

    await vi.advanceTimersByTimeAsync(240_000);
    expect(fetchTarget).toHaveBeenCalledTimes(2);
    expect(fetchToken).toHaveBeenCalledTimes(1);
    expect(embed.token!.claims.sharing_token).toBe('other-link');
  });

  it('refuses to navigate with a token signed for another link, and stays where it is', async () => {
    const { embed, fetchToken, posted } = await mount();
    const fetchTarget = vi.fn(async () => tokenFor(300, { sharing_token: 'link' }));

    await expect(
      embed.navigate({ dashboardId: 'mnop-qrst-uvwx', sharingToken: 'other-link', fetchToken: fetchTarget }),
    ).rejects.toThrow(/signed for sharing link link, not other-link/);
    expect(posted).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(240_000);
    expect(fetchToken).toHaveBeenCalledTimes(2);
  });

  it('drops a renewal for the previous link that lands after navigate', async () => {
    let resolve!: (token: string) => void;
    const { embed, fetchToken, posted } = await mount();
    fromDashboard({ event: 'embedSize', params: { width: 800, height: 600 } });
    fetchToken.mockImplementation(() => new Promise((r) => (resolve = r)));

    const renewal = embed.renew();
    await embed.navigate({
      dashboardId: 'mnop-qrst-uvwx',
      sharingToken: 'other-link',
      fetchToken: async () => tokenFor(300, { sharing_token: 'other-link' }),
    });
    resolve(tokenFor(300));
    await renewal;

    expect(embed.token!.claims.sharing_token).toBe('other-link');
    const actions = posted.mock.calls.map(([message]) => JSON.parse(message as string).action);
    expect(actions).toEqual(['navigate']);
  });

  it('embeds a link without a sharing secret when there is no fetchToken', async () => {
    const { embed, container } = await mount({ fetchToken: undefined });
    const url = new URL(container.querySelector('iframe')!.src);
    expect(url.searchParams.get('sharingToken')).toBe('link');
    expect(url.searchParams.has('sharingSecret')).toBe(false);
    expect(embed.token).toBeUndefined();

    await expect(embed.renew()).rejects.toThrow(/no fetchToken/);
    const errors: unknown[] = [];
    embed.on('error', (params) => errors.push(params));
    fromDashboard({ event: 'secretExpired' });
    await vi.advanceTimersByTimeAsync(0);
    expect(errors).toEqual([{ error: expect.any(TypeError), reason: 'expired' }]);
  });

  it('sends actions on a link without a sharing secret', async () => {
    const { embed, posted } = await mount({ fetchToken: undefined });
    fromDashboard({ event: 'embedSize', params: { width: 800, height: 600 } });
    embed.changeParameters({ aggregation: 'month' });
    expect(posted).toHaveBeenCalledWith(
      JSON.stringify({ action: 'changeParameters', params: { aggregation: 'month' } }),
      DASHBOARDS,
    );
  });

  it('navigates to a link without a sharing secret, and stops renewing', async () => {
    const { embed, fetchToken, posted } = await mount();
    fromDashboard({ event: 'embedSize', params: { width: 800, height: 600 } });

    const state = await embed.navigate({ dashboardId: 'mnop-qrst-uvwx', sharingToken: 'open-link' });
    expect(state).toBeUndefined();
    expect(embed.token).toBeUndefined();
    expect(posted).toHaveBeenCalledWith(
      JSON.stringify({ action: 'navigate', params: { dashboardId: 'mnop-qrst-uvwx', sharingToken: 'open-link' } }),
      DASHBOARDS,
    );

    await vi.advanceTimersByTimeAsync(600_000);
    expect(fetchToken).toHaveBeenCalledTimes(1);
  });

  it('navigates from a link without a sharing secret to one that requires it', async () => {
    const { embed, posted } = await mount({ fetchToken: undefined });
    fromDashboard({ event: 'embedSize', params: { width: 800, height: 600 } });
    const fetchTarget = vi.fn(async () => tokenFor(300, { sharing_token: 'other-link' }));

    const state = await embed.navigate({ dashboardId: 'mnop-qrst-uvwx', sharingToken: 'other-link', fetchToken: fetchTarget });
    expect(state).toMatchObject({ reason: 'navigated', renewals: 0 });
    await vi.advanceTimersByTimeAsync(241_000);
    expect(fetchTarget).toHaveBeenCalledTimes(2);
    const actions = posted.mock.calls.map(([message]) => JSON.parse(message as string).action);
    expect(actions).toEqual(['navigate', 'updateSharingSecret']);
  });

  it('rejects a renewal for the previous link that lands after navigate to a link without a secret', async () => {
    let resolve!: (token: string) => void;
    const { embed, fetchToken, posted } = await mount();
    fromDashboard({ event: 'embedSize', params: { width: 800, height: 600 } });
    fetchToken.mockImplementation(() => new Promise((r) => (resolve = r)));

    const renewal = embed.renew();
    await embed.navigate({ dashboardId: 'mnop-qrst-uvwx', sharingToken: 'open-link' });
    resolve(tokenFor(300));

    await expect(renewal).rejects.toThrow(/navigated to another sharing link/);
    expect(embed.token).toBeUndefined();
    const actions = posted.mock.calls.map(([message]) => JSON.parse(message as string).action);
    expect(actions).toEqual(['navigate']);
  });

  it('opens the navigate target with the given filter values', async () => {
    const { embed, posted } = await mount({ fetchToken: undefined });
    fromDashboard({ event: 'embedSize', params: { width: 800, height: 600 } });

    await embed.navigate({
      dashboardId: 'mnop-qrst-uvwx',
      sharingToken: 'open-link',
      parameters: { timerange: 'previous_month', aggregation: null, filters: { city: 'Berlin' } },
    });
    expect(posted).toHaveBeenCalledWith(
      JSON.stringify({
        action: 'navigate',
        params: { dashboardId: 'mnop-qrst-uvwx', sharingToken: 'open-link', timerange: 'previous_month', filters: { city: 'Berlin' } },
      }),
      DASHBOARDS,
    );
  });

  it('ignores messages from other frames and origins', async () => {
    const { embed } = await mount();
    const sizes: unknown[] = [];
    embed.on('embedSize', (size) => sizes.push(size));

    fromDashboard({ event: 'embedSize', params: { width: 1, height: 1 } }, 'https://evil.example.com');
    fromDashboard({ event: 'embedSize', params: { width: 1, height: 1 } }, DASHBOARDS, window);
    fromDashboard('not json');
    expect(sizes).toEqual([]);

    fromDashboard({ event: 'embedSize', params: { width: 1200, height: 900 } });
    expect(sizes).toEqual([{ width: 1200, height: 900 }]);
    expect(embed.iframe.style.height).toBe('900px');
  });

  it('holds actions until the dashboard has spoken', async () => {
    const { embed, posted } = await mount();
    embed.changeParameters({ timerange: 'previous_4_weeks' });
    expect(posted).not.toHaveBeenCalled();

    fromDashboard({ event: 'embedSize', params: { width: 1, height: 1 } });
    expect(posted).toHaveBeenCalledWith(
      JSON.stringify({ action: 'changeParameters', params: { timerange: 'previous_4_weeks' } }),
      DASHBOARDS,
    );
  });

  it('keeps actions held through an expired first secret, and sends the new one at once', async () => {
    const { embed, posted, fetchToken } = await mount();
    embed.changeParameters({ timerange: 'previous_4_weeks' });

    const actions = () => posted.mock.calls.map(([message]) => (JSON.parse(message as string) as { action: string }).action);

    fromDashboard({ event: 'secretExpired' });
    await vi.waitFor(() => expect(fetchToken).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(actions()).toContain('updateSharingSecret'));
    expect(actions()).not.toContain('changeParameters');

    fromDashboard({ event: 'embedSize', params: { width: 1, height: 1 } });
    expect(posted).toHaveBeenLastCalledWith(
      JSON.stringify({ action: 'changeParameters', params: { timerange: 'previous_4_weeks' } }),
      DASHBOARDS,
    );
  });

  it('asks for drill events only when told to', async () => {
    const { embed } = await mount({ drillEvents: true });
    expect(new URL(embed.iframe.src).searchParams.get('enableDrillEvents')).toBe('true');
    const { embed: plain } = await mount();
    expect(new URL(plain.iframe.src).searchParams.has('enableDrillEvents')).toBe(false);
  });

  it('cancels a mount still waiting for its first token', async () => {
    const controller = new AbortController();
    const container = document.createElement('div');
    const mounting = CluvioEmbed.mount({
      container,
      dashboardId: 'abcd-efgh-ijkl',
      sharingToken: 'link',
      fetchToken: (signal) =>
        new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })),
      signal: controller.signal,
    });
    controller.abort();
    await expect(mounting).rejects.toThrow(/abort/i);
    expect(container.children).toHaveLength(0);
  });

  it('sends only the filter values from navigate parameters, never a link or secret', async () => {
    const { embed, posted } = await mount({ fetchToken: undefined });
    fromDashboard({ event: 'embedSize', params: { width: 800, height: 600 } });

    const parameters = { filters: { city: 'Berlin' }, sharingToken: 'evil', dashboardId: 'evil', sharingSecret: 'evil' };
    await embed.navigate({ dashboardId: 'mnop-qrst-uvwx', sharingToken: 'open-link', parameters });
    expect(JSON.parse(posted.mock.calls[0]![0] as string)).toEqual({
      action: 'navigate',
      params: { dashboardId: 'mnop-qrst-uvwx', sharingToken: 'open-link', filters: { city: 'Berlin' } },
    });
  });

  it('drops a navigate whose token arrives after a later navigate', async () => {
    const { embed, posted } = await mount();
    fromDashboard({ event: 'embedSize', params: { width: 800, height: 600 } });
    let resolveSlow!: (token: string) => void;

    const slow = embed.navigate({
      dashboardId: 'slow-dash-boar',
      sharingToken: 'slow-link',
      fetchToken: () => new Promise((resolve) => (resolveSlow = resolve)),
    });
    await embed.navigate({
      dashboardId: 'fast-dash-boar',
      sharingToken: 'fast-link',
      fetchToken: async () => tokenFor(300, { sharing_token: 'fast-link' }),
    });
    resolveSlow(tokenFor(300, { sharing_token: 'slow-link' }));

    await expect(slow).rejects.toThrow(/later navigate/);
    expect(embed.token!.claims.sharing_token).toBe('fast-link');
    const targets = posted.mock.calls.map(([message]) => JSON.parse(message as string).params.sharingToken);
    expect(targets).toEqual(['fast-link']);
  });

  it('loads the navigate target in place of a dashboard that has not spoken yet', async () => {
    const { embed, container, posted } = await mount();
    const fetchTarget = vi.fn(async () => tokenFor(300, { sharing_token: 'other-link' }));

    const state = await embed.navigate({
      dashboardId: 'mnop-qrst-uvwx',
      sharingToken: 'other-link',
      fetchToken: fetchTarget,
      parameters: { timerange: 'previous_month' },
    });
    const url = new URL(container.querySelector('iframe')!.src);
    expect(url.pathname).toBe('/dashboards/mnop-qrst-uvwx/shared');
    expect(url.searchParams.get('sharingToken')).toBe('other-link');
    expect(url.searchParams.get('sharingSecret')).toBe(state!.token);
    expect(url.searchParams.get('timerange')).toBe('previous_month');
    expect(posted).not.toHaveBeenCalled();

    fromDashboard({ event: 'secretExpired' });
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchTarget).toHaveBeenCalledTimes(2);
  });

  it('retries when fetchToken throws instead of returning a rejected promise', async () => {
    const { embed, fetchToken } = await mount();
    const errors: unknown[] = [];
    embed.on('error', (error) => errors.push(error));
    fetchToken.mockImplementationOnce(() => {
      throw new Error('no network');
    });

    await vi.advanceTimersByTimeAsync(240_000);
    expect(errors).toEqual([expect.objectContaining({ reason: 'scheduled', retryIn: 2_000 })]);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(embed.token!.renewals).toBe(1);
  });

  it('does not renew again when a renewal lands after destroy', async () => {
    const { embed, fetchToken } = await mount();
    let resolve!: (token: string) => void;
    // A callback that ignores the abort signal
    fetchToken.mockImplementationOnce(() => new Promise((r) => (resolve = r)));
    const renewal = embed.renew();

    embed.destroy();
    resolve(tokenFor(300));
    await expect(renewal).rejects.toThrow(/abort/i);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(fetchToken).toHaveBeenCalledTimes(2);
  });

  it('leaves nothing behind when the first token is refused', async () => {
    const container = document.createElement('div');
    const mounting = CluvioEmbed.mount({
      container,
      dashboardsUrl: DASHBOARDS,
      dashboardId: 'abcd-efgh-ijkl',
      sharingToken: 'link',
      fetchToken: async () => 'not-a-jwt',
    });
    await expect(mounting).rejects.toThrow(/Not a JWT/);
    expect(container.children).toHaveLength(0);
  });

  it('stops listening when the first token request fails', async () => {
    const onMessage = vi.spyOn(window, 'addEventListener');
    const mounting = CluvioEmbed.mount({
      container: document.createElement('div'),
      dashboardsUrl: DASHBOARDS,
      dashboardId: 'abcd-efgh-ijkl',
      sharingToken: 'link',
      fetchToken: async () => {
        throw new Error('offline');
      },
    });
    await expect(mounting).rejects.toThrow('offline');
    const [, , options] = onMessage.mock.calls.find(([type]) => type === 'message')!;
    expect((options as AddEventListenerOptions).signal!.aborted).toBe(true);
  });

  it('starts the lifetime when the request started, so a slow response still renews before expiry', async () => {
    let resolve!: (token: string) => void;
    const mounting = mount({ fetchToken: vi.fn(() => new Promise<string>((r) => (resolve = r))) });
    const signedAt = Date.now();
    await vi.advanceTimersByTimeAsync(20_000);
    resolve(jwt({ sharing_token: 'link', iat: Math.floor(signedAt / 1000), exp: Math.floor(signedAt / 1000) + 60 }));
    const { embed } = await mounting;

    // A second less than `exp - iat`, for an `iat` rounded down to the second
    expect(embed.token!.expiresAt.getTime()).toBe(signedAt + 59_000);
    expect(embed.token!.renewsAt.getTime()).toBe(signedAt + 47_200);
  });

  it('refuses a first token with no time left, and leaves nothing behind', async () => {
    const container = document.createElement('div');
    const now = Math.floor(Date.now() / 1000);
    const mounting = CluvioEmbed.mount({
      container,
      dashboardsUrl: DASHBOARDS,
      dashboardId: 'abcd-efgh-ijkl',
      sharingToken: 'link',
      fetchToken: async () => jwt({ sharing_token: 'link', iat: now, exp: now }),
    });
    await expect(mounting).rejects.toThrow(/no time left/);
    expect(container.children).toHaveLength(0);
  });

  it('retries with backoff when a renewal returns an expired token', async () => {
    const { embed, fetchToken, posted } = await mount();
    const errors: unknown[] = [];
    embed.on('error', (error) => errors.push(error));
    const now = Math.floor(Date.now() / 1000);
    fetchToken.mockResolvedValueOnce(jwt({ sharing_token: 'link', exp: now - 1 }));

    await vi.advanceTimersByTimeAsync(240_000);
    expect(errors).toEqual([expect.objectContaining({ reason: 'scheduled', retryIn: 2_000 })]);
    expect(fetchToken).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(fetchToken).toHaveBeenCalledTimes(3);
    expect(embed.token!.renewals).toBe(1);
    expect(posted).toHaveBeenCalledTimes(1);
  });

  it('refuses to navigate with a token that has no time left, and stays where it is', async () => {
    const { embed, posted } = await mount();
    fromDashboard({ event: 'embedSize', params: { width: 800, height: 600 } });
    const now = Math.floor(Date.now() / 1000);

    await expect(
      embed.navigate({
        dashboardId: 'mnop-qrst-uvwx',
        sharingToken: 'other-link',
        fetchToken: async () => jwt({ sharing_token: 'other-link', iat: now, exp: now - 5 }),
      }),
    ).rejects.toThrow(/no time left/);
    expect(embed.token!.claims.sharing_token).toBe('link');
    expect(posted).not.toHaveBeenCalled();
  });

  it.each([0, -0.5, 1, 1.5, Number.NaN])('refuses renewAt %s', async (renewAt) => {
    await expect(mount({ renewAt })).rejects.toThrow(RangeError);
  });

  it('lets a token listener navigate again, and ends on the link it navigated to', async () => {
    const { embed, posted } = await mount();
    fromDashboard({ event: 'embedSize', params: { width: 800, height: 600 } });
    let navigated = false;
    embed.on('token', () => {
      if (navigated) return;
      navigated = true;
      void embed.navigate({ dashboardId: 'open-dash-boar', sharingToken: 'open-link' });
    });

    await embed.navigate({
      dashboardId: 'mnop-qrst-uvwx',
      sharingToken: 'other-link',
      fetchToken: async () => tokenFor(300, { sharing_token: 'other-link' }),
    });
    await vi.advanceTimersByTimeAsync(0);

    const targets = posted.mock.calls.map(([message]) => JSON.parse(message as string).params.sharingToken);
    expect(targets).toEqual(['other-link', 'open-link']);
    expect(embed.token).toBeUndefined();
  });

  it('refuses a first token signed for another link, and leaves nothing behind', async () => {
    const container = document.createElement('div');
    const mounting = CluvioEmbed.mount({
      container,
      dashboardsUrl: DASHBOARDS,
      dashboardId: 'abcd-efgh-ijkl',
      sharingToken: 'link',
      fetchToken: async () => tokenFor(300, { sharing_token: 'other-link' }),
    });
    await expect(mounting).rejects.toThrow(/signed for sharing link other-link, not link/);
    expect(container.children).toHaveLength(0);
  });

  it('retries a renewal that returns a token for another link, without sending it', async () => {
    const { embed, fetchToken, posted } = await mount();
    const errors: unknown[] = [];
    embed.on('error', (error) => errors.push(error));
    fetchToken.mockResolvedValueOnce(tokenFor(300, { sharing_token: 'other-link' }));

    await vi.advanceTimersByTimeAsync(240_000);
    expect(errors).toEqual([expect.objectContaining({ reason: 'scheduled', retryIn: 2_000 })]);
    expect(posted).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(embed.token!.claims.sharing_token).toBe('link');
    expect(embed.token!.renewals).toBe(1);
  });

  it('stops everything on destroy', async () => {
    const { embed, fetchToken, container } = await mount();
    embed.destroy();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(fetchToken).toHaveBeenCalledTimes(1);
    expect(container.children).toHaveLength(0);
  });
});

describe('decodeToken', () => {
  it('reads the claims', () => {
    expect(decodeToken(jwt({ sharing_token: 'x', exp: 1, fixed_parameters: { p: 1 } }))).toEqual({
      sharing_token: 'x',
      exp: 1,
      fixed_parameters: { p: 1 },
    });
  });

  it('decodes UTF-8 and base64url', () => {
    expect(decodeToken(jwt({ sharing_token: 'x', exp: 1, name: 'Café ~~>?' })).name).toBe('Café ~~>?');
  });

  it('refuses what is not a sharing secret', () => {
    expect(() => decodeToken('nope')).toThrow(TypeError);
    expect(() => decodeToken(jwt({ exp: 1 }))).toThrow(/sharing_token/);
  });
});

describe('currencyFormat', () => {
  it.each([
    ['de-DE', 'EUR', '€', true],
    ['nl-NL', 'EUR', '€', false],
    ['en-GB', 'GBP', '£', false],
    ['en-US', 'USD', '$', false],
    ['fr-FR', 'EUR', '€', true],
  ])('%s %s', (locale, currency, symbol, after) => {
    expect(currencyFormat(locale, currency)).toEqual({ symbol, after });
  });
});

describe('readParameters', () => {
  it('maps filters by variable name', () => {
    expect(
      readParameters({
        timerange: 'previous_4_weeks',
        aggregation: 'day',
        filters: [{ variableName: 'kettle_partner', selectedValues: [10089] }],
      }),
    ).toEqual({ timerange: 'previous_4_weeks', aggregation: 'day', filters: { kettle_partner: [10089] } });
  });

  it('returns values changeParameters takes as they are', () => {
    const { timerange, aggregation, filters } = readParameters({ filters: [{ variableName: 'city', selectedValues: ['Berlin'] }] });
    // Type-checked: the reported values go back to the dashboard without a cast.
    const parameters: Parameters = { timerange, aggregation, filters };
    expect(parameters.filters).toEqual({ city: ['Berlin'] });
  });
});
