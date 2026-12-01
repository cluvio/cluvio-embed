/**
 * The messages a Cluvio sharing link exchanges with the page that embeds it.
 *
 * Both directions are `postMessage` calls carrying a JSON string: the page sends
 * `{ action, params }`, the dashboard sends `{ event, params }`.
 * See https://docs.cluvio.com/embedding/overview
 */

export type Aggregation = 'second' | 'minute' | 'hour' | 'day' | 'week' | 'month' | 'quarter' | 'year';

export type FilterValue = string | number | boolean | null;

/**
 * Parameters as the page sets them. A `null` resets that parameter to the dashboard's default;
 * a filter may be given a single value or a list of values.
 */
export interface Parameters {
  /** A relative range such as `previous_12_weeks`, or `<from>~<to>` in Unix seconds or ISO 8601. */
  timerange?: string | null;
  aggregation?: Aggregation | null;
  /** Filter values by the filter's variable name. */
  filters?: Record<string, FilterValue | readonly FilterValue[]> | null;
}

/** A filter's value as the dashboard reports it after a change. */
export interface AppliedFilter {
  variableName: string;
  selectedValues: FilterValue[];
}

/** Parameters as the dashboard reports them in `parametersChanged` and `dashboardChanged`. */
export interface AppliedParameters {
  timerange?: string;
  aggregation?: Aggregation;
  tz?: string;
  filters?: AppliedFilter[];
}

export interface DrillFilter {
  variableName: string;
  /** The same as `variableName`, under its older name. */
  filterVariable: string;
  value?: FilterValue;
  [key: string]: unknown;
}

/** Events the dashboard sends to the page, by name, with their `params`. */
export interface DashboardEvents {
  /**
   * The dashboard's rendered size, after it first renders. Not yet again when its height changes
   * later (reports stacked into one column on a narrow screen); a frontend change for that is
   * not yet released.
   */
  embedSize: { width: number; height: number };
  /** Someone changed the parameters in Cluvio's own filter bar. */
  parametersChanged: { parameters: AppliedParameters };
  /** Someone reset the filter bar to the dashboard's defaults. */
  parametersReverted: undefined;
  /** The embed moved to another dashboard the link grants (a drill-down). */
  dashboardChanged: { dashboardId: string; parameters: AppliedParameters };
  /** A drill-down to a dashboard the link does not grant. Only with the `drillEvents` option. */
  drillDown: { dashboardId: string; filters: DrillFilter[] };
  /** A drill-down within a non-interactive link. Only with the `drillEvents` option. */
  drillSelect: { filters: DrillFilter[] };
  /** The sharing secret expired; the page should send a new one. */
  secretExpired: undefined;
}

/** Actions the page sends to the dashboard, by name, with their `params`. */
export interface DashboardActions {
  changeParameters: Parameters;
  showReport: { reportId: string };
  showDashboard: undefined;
  updateSettings: { darkMode: boolean };
  downloadPdf: { reportId?: string } | undefined;
  downloadImage: { reportId?: string } | undefined;
  downloadExcel: undefined;
  refresh: undefined;
  updateSharingSecret: { sharingSecret: string };
  /** The target link, a secret signed for it, and the filter values it opens with. */
  navigate: { dashboardId: string; sharingToken: string; sharingSecret?: string } & Parameters;
}

export type DashboardEventName = keyof DashboardEvents;
export type DashboardActionName = keyof DashboardActions;

/**
 * The claims of a sharing secret, as the app's server signs them.
 * `sharing_token` and `exp` are required by Cluvio; the rest are optional.
 */
export interface TokenClaims {
  sharing_token: string;
  /** Expiry, in Unix seconds. */
  exp: number;
  /** Issued at, in Unix seconds. Lets the library tell the token's lifetime. */
  iat?: number;
  /** Filter values the viewer cannot change, by variable name. */
  fixed_parameters?: Record<string, FilterValue | readonly FilterValue[]>;
  /** Report ids the viewer does not see. */
  hidden_reports?: string[];
  /** Keep showing the dashboard after the secret expires, rather than an error. */
  keep_open_after_expiration?: boolean;
  [claim: string]: unknown;
}

/** Why the library asked for a token. */
export type TokenReason = 'initial' | 'scheduled' | 'expired' | 'resumed' | 'manual' | 'navigated';

/** The token the embed is currently using, and when the library will replace it. */
export interface TokenState {
  token: string;
  claims: TokenClaims;
  reason: TokenReason;
  /** How many tokens came after the first one. */
  renewals: number;
  receivedAt: Date;
  /** When the token expires, by this browser's clock. */
  expiresAt: Date;
  /** When the library will ask for the next one. */
  renewsAt: Date;
}

/** Everything `CluvioEmbed#on` can listen to. */
export interface EmbedEvents extends DashboardEvents {
  /** A new token is in use: the first one, or a renewal. */
  token: TokenState;
  /** Any message from the dashboard, before its own event. */
  received: { event: string; params?: unknown };
  /** Any action the library sent to the dashboard. */
  sent: { [A in DashboardActionName]: { action: A; params: DashboardActions[A] } }[DashboardActionName];
  /**
   * Fetching a token failed, and the library retries after `retryIn` milliseconds. Without
   * `retryIn`, the dashboard asked for a token on a link without `fetchToken`, and nothing retries.
   */
  error: { error: unknown; reason: TokenReason; retryIn?: number };
}

export type EmbedEventName = keyof EmbedEvents;
