/**
 * @cluvio/embed — embeds a Cluvio dashboard, and keeps its sharing secret signed when the link
 * requires one.
 *
 * This module is the browser half of embedding. Signing is the other half, and it stays on the
 * app's server: the library never sees the embed secret, it asks the app for a token
 * (`fetchToken`) and hands the token to the dashboard. A link without a secret needs no
 * `fetchToken`, and the embed then has no token to renew.
 *
 * Runtime code lives in this one file on purpose, so it can be vendored as a single ES module
 * into apps without a bundler (Rails' import maps, Django's static files).
 */

import type {
  AppliedParameters,
  DashboardActionName,
  DashboardActions,
  DashboardEventName,
  DashboardEvents,
  EmbedEventName,
  EmbedEvents,
  FilterValue,
  Parameters,
  TokenClaims,
  TokenReason,
  TokenState,
} from './protocol.js';

export type * from './protocol.js';

export interface EmbedOptions {
  /** The element the iframe is appended to. */
  container: HTMLElement;
  /** Where the organization's sharing links are served. */
  dashboardsUrl?: string;
  dashboardId: string;
  /** The sharing link's token. Not a secret: a link that requires one opens nothing without it. */
  sharingToken: string;
  /**
   * Returns a freshly signed token from the app's own server. Called for the first token, before
   * each one expires, and when the dashboard reports an expired one. Leave it out for a sharing
   * link that does not require a secret.
   */
  fetchToken?: (signal: AbortSignal) => Promise<string>;
  /** When to renew, as a fraction of the token's lifetime. Default `0.8`. */
  renewAt?: number;
  /** A BCP 47 tag for Cluvio's UI language and its number and date formats, e.g. `pt-PT`. */
  locale?: string;
  /** An ISO 4217 code. Its symbol, and which side of the number it goes, follow `locale`. */
  currency?: string;
  /** `'auto'` follows the viewer's system setting. */
  darkMode?: boolean | 'auto';
  /** The parameters the dashboard opens with. */
  parameters?: Parameters;
  /** Open Cluvio's filter bar (when the sharing link shows one). */
  expandFilters?: boolean;
  /** Have the dashboard send `drillDown` and `drillSelect` instead of ignoring those drill-downs. */
  drillEvents?: boolean;
  /** Size the iframe to the dashboard's height, from `embedSize`. Default `true`. */
  autoHeight?: boolean;
  /** The iframe's accessible name. */
  title?: string;
  /** Aborting it destroys the embed, or cancels a mount still fetching its first token. */
  signal?: AbortSignal;
}

/** Another sharing link to open in the same iframe, and how to sign for it. */
export interface NavigateTarget {
  dashboardId: string;
  sharingToken: string;
  /**
   * Returns a freshly signed token for this link. A token is signed for one link only, so the embed
   * renews with this function from then on. Leave it out for a link that does not require a secret.
   */
  fetchToken?: (signal: AbortSignal) => Promise<string>;
  /**
   * The filter values the target opens with, such as the values of the `drillDown` that led there.
   * A secret's `fixed_parameters` still restrict them.
   */
  parameters?: Parameters;
}

/** The sharing link the iframe shows, and where its tokens come from. */
interface Link {
  sharingToken: string;
  fetchToken: ((signal: AbortSignal) => Promise<string>) | undefined;
}

type Listener<E extends EmbedEventName> = (params: EmbedEvents[E]) => void;

const DEFAULT_DASHBOARDS_URL = 'https://dashboards.cluvio.com';
const DASHBOARD_EVENTS: ReadonlySet<string> = new Set<DashboardEventName>([
  'embedSize',
  'parametersChanged',
  'parametersReverted',
  'dashboardChanged',
  'drillDown',
  'drillSelect',
  'secretExpired',
]);
/** Delays between attempts when fetching a token fails, in milliseconds; the last one repeats. */
const RETRY_DELAYS = [2_000, 5_000, 15_000, 30_000];
/** setTimeout's ceiling (2^31 − 1 ms); a longer delay fires at once. */
const MAX_TIMEOUT = 2_147_483_647;

export class CluvioEmbed {
  /** Fetches the first token, if the link takes one, then creates the iframe in `options.container`. */
  static async mount(options: EmbedOptions): Promise<CluvioEmbed> {
    const embed = new CluvioEmbed(options);
    try {
      await embed.#start();
    } catch (error) {
      // The caller gets no instance to destroy, so nothing of a failed mount may outlive it.
      embed.destroy();
      throw error;
    }
    return embed;
  }

  readonly iframe: HTMLIFrameElement;
  readonly #options: EmbedOptions;
  readonly #origin: string;
  readonly #listeners = new Map<EmbedEventName, Set<Listener<EmbedEventName>>>();
  readonly #aborter = new AbortController();
  #link: Link;
  #token: TokenState | undefined;
  #renewal: Promise<TokenState> | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #failures = 0;
  /** Counts `navigate` calls, so one whose token arrives after a later call's is dropped. */
  #navigations = 0;
  /** Actions sent before the dashboard first spoke, when it may not be listening yet. */
  #pending: string[] | undefined = [];

  private constructor(options: EmbedOptions) {
    const { renewAt } = options;
    // 0 or less would fetch again at once after every token, 1 or more only once it has expired.
    if (renewAt !== undefined && !(Number.isFinite(renewAt) && renewAt > 0 && renewAt < 1)) {
      throw new RangeError(`renewAt must be a fraction between 0 and 1, not ${renewAt}`);
    }
    this.#options = options;
    this.#link = { sharingToken: options.sharingToken, fetchToken: options.fetchToken };
    this.#origin = new URL(options.dashboardsUrl ?? DEFAULT_DASHBOARDS_URL).origin;
    this.iframe = document.createElement('iframe');
    this.iframe.title = options.title ?? 'Dashboard';
    this.iframe.allow = 'fullscreen; clipboard-write';
    // The referrer must stay on (the browser's default policy sends the origin): where the browser
    // has no `location.ancestorOrigins` (Firefox), Cluvio reads the embedding site from it, for the
    // organization's usage statistics.
    this.iframe.style.cssText = 'display:block;width:100%;border:0;';
  }

  /** The token in use, or `undefined` before the first one arrives and on a link without one. */
  get token(): TokenState | undefined {
    return this.#token;
  }

  /** Listens to an event from the dashboard or the library. Returns a function that stops it. */
  on<E extends EmbedEventName>(event: E, listener: Listener<E>): () => void {
    let listeners = this.#listeners.get(event);
    if (!listeners) {
      listeners = new Set();
      this.#listeners.set(event, listeners);
    }
    listeners.add(listener as Listener<EmbedEventName>);
    return () => listeners.delete(listener as Listener<EmbedEventName>);
  }

  changeParameters(parameters: Parameters): void {
    this.#send('changeParameters', parameters);
  }

  showReport(reportId: string): void {
    this.#send('showReport', { reportId });
  }

  showDashboard(): void {
    this.#send('showDashboard', undefined);
  }

  setDarkMode(darkMode: boolean): void {
    this.#send('updateSettings', { darkMode });
  }

  downloadPdf(reportId?: string): void {
    this.#send('downloadPdf', reportId ? { reportId } : undefined);
  }

  downloadImage(reportId?: string): void {
    this.#send('downloadImage', reportId ? { reportId } : undefined);
  }

  downloadExcel(): void {
    this.#send('downloadExcel', undefined);
  }

  refresh(): void {
    this.#send('refresh', undefined);
  }

  /**
   * Opens another sharing link in the iframe, such as the target of a `drillDown`. Fetches its
   * first token, then renews with `target.fetchToken`. Without `target.fetchToken`, opens the link
   * without a secret and resolves to `undefined`.
   */
  async navigate(target: NavigateTarget): Promise<TokenState | undefined> {
    const signal = this.#aborter.signal;
    const navigation = ++this.#navigations;
    const requestedAt = Date.now();
    const token = target.fetchToken ? await target.fetchToken(signal) : undefined;
    signal.throwIfAborted();
    if (navigation !== this.#navigations) {
      throw new DOMException('A later navigate replaced this one', 'AbortError');
    }
    // Before anything changes, so an unusable token leaves the embed where it was.
    const checked = token === undefined ? undefined : checkToken(token, target.sharingToken, requestedAt);
    this.#link = { sharingToken: target.sharingToken, fetchToken: target.fetchToken };
    // A renewal still under way is for the previous link; it is dropped when it lands.
    this.#renewal = undefined;
    const { dashboardId, sharingToken } = target;
    const parameters = openingParameters(target.parameters);
    let state: TokenState | undefined;
    if (checked === undefined) {
      clearTimeout(this.#timer);
      this.#token = undefined;
    } else {
      state = this.#accept(checked, 'navigated');
    }
    if (this.#pending) {
      // The dashboard has not spoken yet: it may not be listening, and while it shows the previous
      // link it would ask that link for a secret the library no longer renews. Load the target in
      // its place; the actions still queued go to the target once it has loaded.
      this.iframe.src = this.#dashboardUrl(token, { dashboardId, sharingToken, parameters });
    } else {
      const secret = token === undefined ? {} : { sharingSecret: token };
      this.#send('navigate', { dashboardId, sharingToken, ...secret, ...parameters });
    }
    if (state) this.#emit('token', state);
    return state;
  }

  /** Replaces the token now, rather than when it is due. Rejects on a link without `fetchToken`. */
  renew(): Promise<TokenState> {
    return this.#renew('manual');
  }

  /** Removes the iframe and stops every timer, listener and request. */
  destroy(): void {
    this.#aborter.abort();
    clearTimeout(this.#timer);
    this.#listeners.clear();
    this.iframe.remove();
  }

  async #start(): Promise<void> {
    const { signal } = this.#aborter;
    const external = this.#options.signal;
    external?.throwIfAborted();
    external?.addEventListener('abort', () => this.destroy(), { once: true, signal });
    window.addEventListener('message', this.#onMessage, { signal });
    document.addEventListener('visibilitychange', this.#onVisibilityChange, { signal });

    const requestedAt = Date.now();
    const token = this.#link.fetchToken ? await this.#link.fetchToken(signal) : undefined;
    signal.throwIfAborted();
    const state =
      token === undefined ? undefined : this.#accept(checkToken(token, this.#link.sharingToken, requestedAt), 'initial');
    this.iframe.src = this.#dashboardUrl(token);
    this.#options.container.append(this.iframe);
    if (state) this.#emit('token', state);
  }

  /** The URL of a sharing link, the mounted one unless `link` names another. */
  #dashboardUrl(
    token: string | undefined,
    link: { dashboardId: string; sharingToken: string; parameters?: Parameters } = this.#options,
  ): string {
    const { locale, currency, darkMode, expandFilters, drillEvents } = this.#options;
    const { dashboardId, sharingToken, parameters } = link;
    const url = new URL(`/dashboards/${encodeURIComponent(dashboardId)}/shared`, this.#origin);
    const query = url.searchParams;
    query.set('sharingToken', sharingToken);
    if (token !== undefined) query.set('sharingSecret', token);
    if (locale) query.set('locale', locale);
    if (currency) {
      const { symbol, after } = currencyFormat(locale, currency);
      query.set('currencySymbol', symbol);
      query.set('currencySymbolPost', String(after));
    }
    if (darkMode !== undefined) query.set('darkMode', String(darkMode));
    if (expandFilters) query.set('expandFilters', 'true');
    if (drillEvents) query.set('enableDrillEvents', 'true');
    if (parameters?.timerange) query.set('timerange', parameters.timerange);
    if (parameters?.aggregation) query.set('aggregation', parameters.aggregation);
    if (parameters?.filters) query.set('filters', JSON.stringify(parameters.filters));
    return url.href;
  }

  #renew(reason: TokenReason): Promise<TokenState> {
    // One request at a time: a scheduled renewal and a `secretExpired` arriving together share it.
    if (this.#renewal) return this.#renewal;
    const link = this.#link;
    const { fetchToken } = link;
    if (!fetchToken) {
      const error = new TypeError('This sharing link has no fetchToken, so its sharing secret cannot be renewed');
      // The dashboard asked for a secret the page has no way to give: say so, once, without retrying.
      if (reason === 'expired') this.#emit('error', { error, reason });
      return Promise.reject(error);
    }
    const signal = this.#aborter.signal;
    const requestedAt = Date.now();
    // A callback that throws before returning its promise takes the same retry path as a rejection.
    const renewal: Promise<TokenState> = new Promise<string>((resolve) => resolve(fetchToken(signal)))
      .then((token) => {
        // `destroy` ran while this was under way; a callback may not honour the signal.
        signal.throwIfAborted();
        // `navigate` replaced the link while this was under way, and this token opens the old one.
        if (link !== this.#link) {
          if (this.#token) return this.#token;
          throw new DOMException('The embed navigated to another sharing link', 'AbortError');
        }
        const state = this.#accept(checkToken(token, link.sharingToken, requestedAt), reason);
        this.#send('updateSharingSecret', { sharingSecret: token });
        this.#emit('token', state);
        return state;
      })
      .catch((error: unknown) => {
        if (!this.#aborter.signal.aborted && link === this.#link) this.#retry(error, reason);
        throw error;
      })
      .finally(() => {
        if (this.#renewal === renewal) this.#renewal = undefined;
      });
    this.#renewal = renewal;
    return renewal;
  }

  /**
   * Makes a checked token the one in use, and schedules its renewal. Emits nothing: the caller
   * emits `token` once it has sent the token on, so a listener that calls back into the embed finds
   * it settled.
   */
  #accept({ token, claims, receivedAt, start, lifetime }: CheckedToken, reason: TokenReason): TokenState {
    const renewAt = this.#options.renewAt ?? 0.8;
    this.#failures = 0;
    this.#token = {
      token,
      claims,
      reason,
      renewals: this.#token ? this.#token.renewals + 1 : 0,
      receivedAt: new Date(receivedAt),
      expiresAt: new Date(start + lifetime),
      renewsAt: new Date(start + lifetime * renewAt),
    };
    this.#schedule(this.#token.renewsAt.getTime() - Date.now(), 'scheduled');
    return this.#token;
  }

  #retry(error: unknown, reason: TokenReason): void {
    const retryIn = RETRY_DELAYS[Math.min(this.#failures, RETRY_DELAYS.length - 1)]!;
    this.#failures += 1;
    this.#schedule(retryIn, reason);
    this.#emit('error', { error, reason, retryIn });
  }

  #schedule(delay: number, reason: TokenReason): void {
    clearTimeout(this.#timer);
    if (this.#aborter.signal.aborted) return;
    this.#timer = setTimeout(() => void this.#renew(reason).catch(() => {}), Math.min(Math.max(delay, 0), MAX_TIMEOUT));
  }

  #send<A extends DashboardActionName>(action: A, params: DashboardActions[A]): void {
    const message = JSON.stringify(params === undefined ? { action } : { action, params });
    // A new secret goes at once: the page Cluvio shows when the first secret has expired takes it
    // too, and nothing else.
    if (this.#pending && action !== 'updateSharingSecret') this.#pending.push(message);
    else this.iframe.contentWindow?.postMessage(message, this.#origin);
    this.#emit('sent', { action, params } as EmbedEvents['sent']);
  }

  #emit<E extends EmbedEventName>(event: E, params: EmbedEvents[E]): void {
    for (const listener of this.#listeners.get(event) ?? []) {
      try {
        listener(params);
      } catch (error) {
        // One broken listener must not stop the others, nor the renewal that emitted it.
        reportError(error);
      }
    }
  }

  readonly #onMessage = (message: MessageEvent): void => {
    // Only the dashboard's own frame, from the dashboard's own origin.
    if (message.source !== this.iframe.contentWindow || message.origin !== this.#origin) return;
    const data = parseMessage(message.data);
    if (!data) return;

    // Not on `secretExpired`, which also comes from the page Cluvio shows instead of the dashboard
    // when the first secret has expired; that page ignores every other action.
    if (this.#pending && data.event !== 'secretExpired') {
      const pending = this.#pending;
      this.#pending = undefined;
      for (const queued of pending) this.iframe.contentWindow?.postMessage(queued, this.#origin);
    }
    this.#emit('received', data);
    if (!DASHBOARD_EVENTS.has(data.event)) return;
    const event = data.event as DashboardEventName;
    const params = data.params as DashboardEvents[typeof event];

    if (event === 'embedSize' && this.#options.autoHeight !== false) {
      this.iframe.style.height = `${(params as DashboardEvents['embedSize']).height}px`;
    } else if (event === 'secretExpired') {
      void this.#renew('expired').catch(() => {});
    }
    this.#emit(event, params);
  };

  readonly #onVisibilityChange = (): void => {
    // Timers do not run while a laptop sleeps; catch up as soon as the page is seen again.
    if (document.visibilityState === 'visible' && this.#token && Date.now() >= this.#token.renewsAt.getTime()) {
      void this.#renew('resumed').catch(() => {});
    }
  };
}

/**
 * Reads a token's claims without verifying it, for display and scheduling only. Verifying is the
 * dashboard's job, with a secret the browser never has.
 */
export function decodeToken(token: string): TokenClaims {
  const payload = token.split('.')[1];
  if (!payload) throw new TypeError('Not a JWT: expected three dot-separated parts');
  const base64 = payload.replace(/-/g, '+').replace(/_/g, '/');
  const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
  const claims: unknown = JSON.parse(new TextDecoder().decode(bytes));
  if (!isRecord(claims) || typeof claims.exp !== 'number' || typeof claims.sharing_token !== 'string') {
    throw new TypeError('Not a Cluvio sharing secret: `exp` and `sharing_token` are required');
  }
  return claims as TokenClaims;
}

/**
 * Picks the parameter values the host's own controls can show, from what the dashboard reports.
 * Filters come back as a map from variable name to the selected values.
 */
export function readParameters(parameters: AppliedParameters): {
  timerange?: string;
  aggregation?: AppliedParameters['aggregation'];
  filters: Record<string, FilterValue[]>;
} {
  return {
    timerange: parameters.timerange,
    aggregation: parameters.aggregation,
    filters: Object.fromEntries((parameters.filters ?? []).map((f) => [f.variableName, f.selectedValues])),
  };
}

/** The currency's symbol in `locale`, and whether it follows the number ("12,50 €"). */
export function currencyFormat(locale: string | undefined, currency: string): { symbol: string; after: boolean } {
  const parts = new Intl.NumberFormat(locale, { style: 'currency', currency, currencyDisplay: 'narrowSymbol' }).formatToParts(1);
  const symbol = parts.findIndex((part) => part.type === 'currency');
  const number = parts.findIndex((part) => part.type === 'integer');
  return { symbol: parts[symbol]?.value ?? currency, after: symbol > number };
}

interface CheckedToken {
  token: string;
  claims: TokenClaims;
  receivedAt: number;
  start: number;
  lifetime: number;
}

/**
 * Reads a token and checks that it opens `sharingToken` and has time left, changing nothing, so a
 * caller can check before it commits to the token. `requestedAt` is when the request for it started.
 */
function checkToken(token: string, sharingToken: string, requestedAt: number): CheckedToken {
  const claims = decodeToken(token);
  if (claims.sharing_token !== sharingToken) {
    throw new TypeError(`The token is signed for sharing link ${claims.sharing_token}, not ${sharingToken}`);
  }
  const receivedAt = Date.now();
  return { token, claims, receivedAt, ...tokenLifetime(claims, requestedAt, receivedAt) };
}

/**
 * When a token's lifetime starts, by this browser's clock, and how long it is, in milliseconds.
 *
 * With `iat`, the lifetime is `exp - iat` less a second, started when the request for the token
 * started: the token was signed after that, so this errs early whatever the time spent delivering
 * it and however `iat` was rounded, and a
 * browser clock that is off by minutes still renews on time. Without `iat`, only `exp` is known,
 * read against this browser's clock. Throws for a token that is already expired or has no lifetime,
 * which would otherwise be renewed again at once, without end.
 */
function tokenLifetime(claims: TokenClaims, requestedAt: number, receivedAt: number): { start: number; lifetime: number } {
  const timing =
    claims.iat === undefined
      ? { start: receivedAt, lifetime: claims.exp * 1000 - receivedAt }
      : // `iat` is usually whole seconds, rounded down: the token may have been signed up to a
        // second after it, so it may expire up to a second sooner than `exp - iat` from the request.
        { start: requestedAt, lifetime: (claims.exp - claims.iat) * 1000 - 1000 };
  if (!(Number.isFinite(timing.lifetime) && timing.start + timing.lifetime > receivedAt)) {
    throw new RangeError(`The sharing secret has no time left: exp ${claims.exp}, iat ${claims.iat ?? 'missing'}`);
  }
  return timing;
}

/**
 * The filter values a link is opened with. Only these three keys, so nothing else a caller passes
 * reaches the message, and no `null`: it resets a value in `changeParameters`, and a link being
 * opened has nothing to reset.
 */
function openingParameters(parameters: Parameters | undefined): Parameters {
  const opening: Parameters = {};
  if (parameters?.timerange != null) opening.timerange = parameters.timerange;
  if (parameters?.aggregation != null) opening.aggregation = parameters.aggregation;
  if (parameters?.filters != null) opening.filters = parameters.filters;
  return opening;
}

function parseMessage(data: unknown): { event: string; params?: unknown } | undefined {
  let message: unknown = data;
  if (typeof data === 'string') {
    try {
      message = JSON.parse(data);
    } catch {
      return undefined;
    }
  }
  return isRecord(message) && typeof message.event === 'string' ? { event: message.event, params: message.params } : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
