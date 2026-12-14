import type { ProviderSearchInput } from "../types.js";

import { injectGoogleInboundLeg, type GoogleInboundLegCapture } from "./inbound-capture.js";
import { extractGoogleDirectCandidates, isGoogleResultsReady, matchesAirline, type DirectCandidate } from "./parser.js";

import { ProviderFailure } from "./failures.js";

import {
  googleHttpFailure,
  isGoogleShoppingResponse,
  readGoogleShoppingResponse,
  type GoogleShoppingResult,
} from "./shopping-response.js";
import type { Page, Response } from "playwright";



export interface CapturedResponse {

  body: string;

  scrapedAt: string;

}



export interface SourceClient {

  search(

    input: ProviderSearchInput,

    signal?: AbortSignal,

  ): Promise<CapturedResponse>;

}



export interface GoogleBrowserPage {

  goto(

    url: string,

    options?: { waitUntil?: string; timeout?: number; signal?: AbortSignal },

  ): Promise<unknown>;

  content(): Promise<string>;

  url(): string;

  close(): Promise<void>;

  captureRoundTrip?(
    input: ProviderSearchInput,
    signal?: AbortSignal,
  ): Promise<GoogleSearchCapture>;
}

interface GoogleSearchCapture {
  html: string;
  url: string;
  inbound: GoogleInboundLegCapture;
}

export interface GoogleBrowserRoute {

  request(): { resourceType(): string };

  abort(): Promise<void>;

  continue(): Promise<void>;

}



export type GoogleRouteHandler = (route: GoogleBrowserRoute) => Promise<void> | void;



export interface GoogleBrowserContext {

  newPage(): Promise<GoogleBrowserPage>;

  close(): Promise<void>;

  route?(pattern: string, handler: GoogleRouteHandler): Promise<void>;

}



export interface GoogleBrowser {

  newContext(options?: Record<string, unknown>): Promise<GoogleBrowserContext>;

  close(): Promise<void>;

  isConnected?(): boolean;

}



export type GoogleBrowserLaunch = (

  options?: Record<string, unknown>,

) => Promise<GoogleBrowser>;



export interface GoogleBrowserPageFactory {

  createPage(
    signal?: AbortSignal,
  ): Promise<{ page: GoogleBrowserPage; cleanup: () => Promise<void> }>;

}



const TIMEOUT_MS = 120_000;

const BLOCKED_MARKERS = ["unusual traffic", "비정상적인 트래픽", "g-recaptcha", "Before you continue"];



// Images, fonts, and media never contribute to the HTML the parser reads;

// blocking them cuts page weight and per-page CPU. CSS/JS stay enabled.

export const BLOCKED_RESOURCE_TYPES = ["image", "font", "media"] as const;



export async function applyResourceBlocking(context: {

  route?(pattern: string, handler: GoogleRouteHandler): Promise<void>;

}): Promise<void> {

  if (context.route === undefined) {

    return;

  }

  const blocked = new Set<string>(BLOCKED_RESOURCE_TYPES);

  await context.route("**/*", (route) =>

    blocked.has(route.request().resourceType()) ? route.abort() : route.continue(),

  );

}



export function assertProductionBrowserAllowed(

  env: NodeJS.ProcessEnv = process.env,

): void {

  if (env.VITEST !== undefined || env.CI !== undefined) {

    throw new Error(

      "production browser factory is disabled under VITEST or CI",

    );

  }

  if (env.SEARCH_WAY_ALLOW_LIVE_NETWORK !== "1") {

    throw new Error(

      "set SEARCH_WAY_ALLOW_LIVE_NETWORK=1 for manual live browser access",

    );

  }

}



export function buildGoogleSearchUrl(input: ProviderSearchInput): string {

  const query = `${input.origin} to ${input.destination} ${input.departureDate} to ${input.returnDate} direct`;

  const params = new URLSearchParams({

    q: query,

    curr: "KRW",

    hl: "ko",

  });

  return `https://www.google.com/travel/flights/search?${params.toString()}`;

}



function injectCaptureUrl(html: string, url: string): string {

  const meta = `<meta name="capture-url" content="${url.replace(/"/g, "&quot;")}" />`;

  if (/<head[^>]*>/i.test(html)) {

    return html.replace(/<head[^>]*>/i, (head) => `${head}\n  ${meta}`);

  }

  return `<!DOCTYPE html><html><head>${meta}</head><body>${html}</body></html>`;

}



function assertNotBlocked(html: string): void {

  const lower = html.toLowerCase();

  for (const marker of BLOCKED_MARKERS) {

    if (lower.includes(marker.toLowerCase())) {

      throw new ProviderFailure("provider_blocked", `Google blocked response: ${marker}`);

    }

  }

}



export interface GooglePollingOptions {

  pollIntervalMs: number;

  maxAttempts: number;

  settleIntervalMs: number;

  settleMaxChecks: number;

}



export function resolveGooglePollingOptions(

  env: NodeJS.ProcessEnv = process.env,

): GooglePollingOptions {

  if (env.VITEST !== undefined) {

    return { pollIntervalMs: 0, maxAttempts: 1, settleIntervalMs: 0, settleMaxChecks: 0 };

  }

  // 1s polling keeps the previous ~2 minute readiness budget (120 * 1s)

  // while shaving the average wait versus the old 5s interval.

  return {

    pollIntervalMs: 1_000,

    maxAttempts: 120,

    settleIntervalMs: 1_000,

    settleMaxChecks: 3,

  };

}



function sleep(milliseconds: number): Promise<void> {

  return new Promise((resolve) => setTimeout(resolve, milliseconds));

}



function abortError(): Error {

  return Object.assign(new Error("Aborted"), { name: "AbortError" });

}



function throwIfAborted(signal?: AbortSignal): void {

  if (signal?.aborted) {

    throw abortError();

  }

}



// Playwright calls (launch/newContext/newPage/goto/content) can block at the

// protocol level with no AbortSignal support. raceAbort turns an abort into an

// immediate rejection and disposes the late-arriving resource so it cannot

// leak or hold a scheduler slot.

async function raceAbort<T>(

  promise: Promise<T>,

  signal: AbortSignal | undefined,

  disposeOrphan: (value: T) => void,

): Promise<T> {

  if (signal === undefined) {

    return promise;

  }

  if (signal.aborted) {

    promise.then(disposeOrphan, () => undefined);

    throw abortError();

  }

  return await new Promise<T>((resolve, reject) => {

    const onAbort = () => {

      promise.then(disposeOrphan, () => undefined);

      reject(abortError());

    };

    signal.addEventListener("abort", onAbort, { once: true });

    promise.then(

      (value) => {

        signal.removeEventListener("abort", onAbort);

        resolve(value);

      },

      (error) => {

        signal.removeEventListener("abort", onAbort);

        reject(error);

      },

    );

  });

}



async function settleReadyHtml(

  page: GoogleBrowserPage,

  firstReadyHtml: string,

  polling: GooglePollingOptions,

  signal?: AbortSignal,

): Promise<string> {

  let previous = firstReadyHtml;

  for (let check = 0; check < polling.settleMaxChecks; check += 1) {

    if (polling.settleIntervalMs > 0) {

      await sleep(polling.settleIntervalMs);

    }

    throwIfAborted(signal);

    const next = await page.content();

    assertNotBlocked(next);

    if (next === previous) {

      return next;

    }

    previous = next;

  }

  return previous;

}



async function waitForReadyHtml(

  page: GoogleBrowserPage,

  polling: GooglePollingOptions,

  signal?: AbortSignal,

): Promise<string> {

  for (let attempt = 0; attempt < polling.maxAttempts; attempt += 1) {

    throwIfAborted(signal);

    const html = await page.content();

    assertNotBlocked(html);

    if (isGoogleResultsReady(html)) {

      return settleReadyHtml(page, html, polling, signal);

    }

    if (polling.pollIntervalMs > 0) {

      await sleep(polling.pollIntervalMs);

    }

  }

  throw new ProviderFailure("provider_error", "Google results did not become ready");

}



const FLIGHT_ROW_SELECTOR = "li.pIav2d";
const RESULT_POLL_MS = 300;
const UNPRICED_FARE_WAIT_MS = 5_000;
const SHOPPING_ERROR_GRACE_MS = 8_000;
const RETURN_PANEL_TIMEOUT_MS = 12_000;
const CHEAPEST_TAB_NAME = /^(최저가|Cheapest)/i;
const UNPRICED_DIRECT_FARE = /총 가격 정보가 제공되지 않습니다.*직항|total price unavailable.*nonstop/i;

interface FlightRow {
  index: number;
  html: string;
  label: string;
}

interface PricedFlightRow extends FlightRow {
  flight: DirectCandidate;
}

interface ShoppingResponse {
  latest: Response | undefined;
}

function hasUnpricedDirectFlight(rows: FlightRow[], airline?: string): boolean {
  return rows.some(({ label }) => UNPRICED_DIRECT_FARE.test(label)
    && (airline === undefined || matchesAirline({ airline: label }, airline)));
}

async function readResultList(page: Page, origin: string, destination: string) {
  return page.evaluate(({ selector, origin, destination }) => {
    const visible = (element: Element): boolean =>
      element.getClientRects().length > 0 && getComputedStyle(element).visibility === "visible";
    const cheapest = [...document.querySelectorAll<HTMLElement>('[role="tab"]')]
      .find((tab) => visible(tab) && /^(최저가|Cheapest)/i.test(tab.innerText.trim()));
    const loading = [...document.querySelectorAll('[role="progressbar"]')]
      .some((bar) => visible(bar) && bar.getAttribute("aria-hidden") !== "true")
      || /결과를 가져오는 중|(?:loading|fetching) results/i.test(cheapest?.innerText ?? "");
    const route = new RegExp(`\\b${origin}\\s*[–—-]\\s*${destination}\\b`);
    const visibleRows = [...document.querySelectorAll<HTMLElement>(selector)]
      .flatMap((row, index) => visible(row) && route.test(row.innerText) ? [{ row, index }] : []);
    return {
      rows: loading ? [] : visibleRows.map(({ row, index }) => ({
        index,
        html: row.outerHTML,
        label: row.querySelector('[aria-label*="항공편 선택"]')?.getAttribute("aria-label") ?? row.innerText,
      })),
      loading,
      cheapest: cheapest?.getAttribute("aria-selected"),
      message: visibleRows.length > 0 ? "" : (document.body?.innerText ?? "").slice(0, 3_000),
    };
  }, { selector: FLIGHT_ROW_SELECTOR, origin, destination });
}

async function waitForFlightRows(
  page: Page,
  shopping: ShoppingResponse,
  origin: string,
  destination: string,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  options: { preferCheapest?: boolean; airline?: string | undefined } = {},
): Promise<FlightRow[]> {
  const deadline = Date.now() + timeoutMs;
  let clickedCheapest = false;
  let previous: { signature: string; response: Response | undefined } | undefined;
  let unpricedSince: number | undefined;
  let checked: { response: Response; result: GoogleShoppingResult } | undefined;
  let recovery: { error: ProviderFailure; until: number } | undefined;
  while (Date.now() < deadline) {
    throwIfAborted(signal);
    const httpFailure = shopping.latest && googleHttpFailure(shopping.latest);
    if (httpFailure) throw httpFailure;
    const list = await readResultList(page, origin, destination).catch((error: unknown) => {
      // Google can redirect its search URL while the current document is read.
      if (error instanceof Error && error.message.includes("Execution context was destroyed")) return undefined;
      throw error;
    });
    if (list) assertNotBlocked(list.message);
    const emptyResults = list && !list.loading
      && /반환된 결과가 없습니다|no results (?:were )?returned/i.test(list.message);
    const response = shopping.latest;
    let stableRows = false;
    if (list && !emptyResults && options.preferCheapest && list.cheapest !== "true") {
      previous = undefined;
      if (!clickedCheapest && list.cheapest === "false" && list.rows.length > 0) {
        shopping.latest = undefined;
        await page.getByRole("tab", { name: CHEAPEST_TAB_NAME }).click({ timeout: 5_000 });
        clickedCheapest = true;
      }
    } else if (list && !list.loading && list.rows.length > 0) {
      // After the loading indicator clears, wait for the visible flight prices
      // to agree across two reads. Unrelated parts of the page can keep changing.
      const signature = list.rows.map((row) => row.label).join("\n");
      unpricedSince = hasUnpricedDirectFlight(list.rows, options.airline)
        ? unpricedSince ?? Date.now()
        : undefined;
      stableRows = signature === previous?.signature && response === previous.response
        && (unpricedSince === undefined || Date.now() - unpricedSince >= UNPRICED_FARE_WAIT_MS);
      previous = { signature, response };
    } else {
      previous = undefined;
      if (!list) unpricedSince = undefined;
    }

    const expiredError = recovery && Date.now() >= recovery.until ? recovery.error : undefined;
    if (emptyResults || stableRows || expiredError) {
      const latest = shopping.latest;
      if (latest && checked?.response !== latest) {
        checked = { response: latest, result: await readGoogleShoppingResponse(latest) };
        throwIfAborted(signal);
      }
      if (latest === shopping.latest) {
        const result = latest && checked?.result;
        const failure = result?.failure;
        if (failure) {
          const cause: unknown = failure.cause;
          if (typeof cause !== "object" || cause === null
            || !("rpcStatus" in cause) || cause.rpcStatus !== 13) throw failure;
          recovery ??= { error: failure, until: Date.now() + SHOPPING_ERROR_GRACE_MS };
        } else if (list && stableRows && response === latest && (!recovery || result?.readable)) {
          // A failed refresh can leave cached rows visible. Require a new
          // successful response before using any rows after error 13.
          return list.rows;
        } else if (emptyResults && !recovery) {
          throw new ProviderFailure("provider_error", "Google did not return flight results", {
            cause: { code: "GOOGLE_EMPTY_RESULTS" },
          });
        }
        if (expiredError && !result?.readable) throw expiredError;
      }
    }
    await sleep(RESULT_POLL_MS);
  }
  const response = shopping.latest;
  const result = response && (checked?.response === response ? checked.result : await readGoogleShoppingResponse(response));
  throw result?.failure
    ?? recovery?.error
    ?? new ProviderFailure("provider_error", "Google flight results did not become ready");
}

function pricedDirectRows(rows: FlightRow[], airline?: string): PricedFlightRow[] {
  return rows.flatMap((row) => {
    const flight = extractGoogleDirectCandidates(row.html)[0];
    return flight && (airline === undefined || matchesAirline(flight, airline))
      ? [{ ...row, flight }]
      : [];
  }).sort((left, right) => left.flight.price - right.flight.price);
}

function unpricedFlightFailure(hasUnpricedFlight: boolean): ProviderFailure {
  return hasUnpricedFlight
    ? new ProviderFailure("provider_error", "Google did not provide a fare for a direct flight", {
      cause: { code: "GOOGLE_UNPRICED_DIRECT_FLIGHT" },
    })
    : new ProviderFailure("no_direct_flight", "Google has no matching direct flight");
}

async function captureRoundTrip(
  page: Page,
  input: ProviderSearchInput,
  shopping: ShoppingResponse,
  signal?: AbortSignal,
): Promise<GoogleSearchCapture> {
  const { origin, destination, airline } = input;
  const cheapest = { preferCheapest: true, airline };
  const outboundRows = await waitForFlightRows(page, shopping, origin, destination, TIMEOUT_MS, signal, cheapest);
  const departures = pricedDirectRows(outboundRows, airline);
  const url = page.url();
  if (departures.length === 0) {
    throw unpricedFlightFailure(hasUnpricedDirectFlight(outboundRows, airline));
  }

  let best: { outbound: PricedFlightRow; inbound: DirectCandidate } | undefined;
  let onReturnPage = false;
  let hasUnpricedReturn = false;
  for (const [index, listed] of departures.entries()) {
    // Google displays the cheapest return available for each outbound flight.
    if (best && listed.flight.price >= best.inbound.price) break;
    let outbound = listed;
    if (index > 0) {
      if (onReturnPage) {
        shopping.latest = undefined;
        await page.goBack({ waitUntil: "domcontentloaded", timeout: 5_000 });
        onReturnPage = false;
      }
      const fresh = pricedDirectRows(
        await waitForFlightRows(page, shopping, origin, destination, RETURN_PANEL_TIMEOUT_MS, signal, cheapest),
        airline,
      ).find(({ flight }) =>
        flight.airline === listed.flight.airline
        && flight.outboundDepartureTime === listed.flight.outboundDepartureTime
        && flight.outboundArrivalTime === listed.flight.outboundArrivalTime,
      );
      if (!fresh) continue;
      outbound = fresh;
    }
    shopping.latest = undefined;
    await page.locator(FLIGHT_ROW_SELECTOR).nth(outbound.index).click({ timeout: 5_000 });
    onReturnPage = true;
    const returnRows = await waitForFlightRows(page, shopping, destination, origin, RETURN_PANEL_TIMEOUT_MS, signal, { airline });
    const inbound = pricedDirectRows(returnRows, airline)[0]?.flight;
    hasUnpricedReturn ||= hasUnpricedDirectFlight(returnRows, airline);
    if (inbound && (!best || inbound.price < best.inbound.price)) {
      best = { outbound, inbound };
    }
  }

  if (!best) {
    throw unpricedFlightFailure(hasUnpricedReturn);
  }

  const { outbound, inbound } = best;
  return {
    html: outbound.html,
    url,
    inbound: {
      airline: inbound.airline ?? null,
      price: inbound.price,
      ...(inbound.outboundDepartureTime === undefined ? {} : { departureTime: inbound.outboundDepartureTime }),
      ...(inbound.outboundArrivalTime === undefined ? {} : { arrivalTime: inbound.outboundArrivalTime }),
    },
  };
}

function wrapPlaywrightPage(page: Page): GoogleBrowserPage {
  const shopping: ShoppingResponse = { latest: undefined };
  return {
    goto: async (url, options) => {
      if (page.url() !== "about:blank" || await page.locator("body").innerText() !== "") {
        throw new Error("Google search must start in an empty tab");
      }
      page.on("response", (response) => {
        if (isGoogleShoppingResponse(response)) shopping.latest = response;
      });
      const response = await page.goto(url, options as Parameters<Page["goto"]>[1]);
      const httpFailure = response && googleHttpFailure(response);
      if (httpFailure) throw httpFailure;
      return response;
    },
    content: () => page.content(),
    url: () => page.url(),
    close: () => page.close(),
    captureRoundTrip: (input, signal) => captureRoundTrip(page, input, shopping, signal),
  };
}

const DEFAULT_LAUNCH_TIMEOUT_MS = 60_000;



export class ProductionGoogleBrowserFactory implements GoogleBrowserPageFactory {

  private shared: Promise<GoogleBrowser> | null = null;

  constructor(

    private readonly deps: {

      launch: GoogleBrowserLaunch;

      env?: NodeJS.ProcessEnv;

      launchTimeoutMs?: number;

    },

  ) {}



  // A wedged Chromium launch must fail (and reset the shared slot) instead of

  // hanging every task that waits on it.

  private launchWithDeadline(): Promise<GoogleBrowser> {

    const timeoutMs = this.deps.launchTimeoutMs ?? DEFAULT_LAUNCH_TIMEOUT_MS;

    const launched = this.deps.launch({ headless: true });

    return new Promise<GoogleBrowser>((resolve, reject) => {

      const timer = setTimeout(() => {

        launched.then(

          (browser) => void browser.close().catch(() => undefined),

          () => undefined,

        );

        reject(new Error("Google browser launch timed out"));

      }, timeoutMs);

      launched.then(

        (browser) => {

          clearTimeout(timer);

          resolve(browser);

        },

        (error) => {

          clearTimeout(timer);

          reject(error);

        },

      );

    });

  }



  private async acquireBrowser(): Promise<GoogleBrowser> {

    if (this.shared !== null) {

      try {

        const browser = await this.shared;

        if (browser.isConnected?.() !== false) {

          return browser;

        }

      } catch {

        // A failed launch should not poison future attempts.

      }

      this.shared = null;

    }

    const launchPromise = this.launchWithDeadline();

    this.shared = launchPromise;

    try {

      return await launchPromise;

    } catch (error) {

      if (this.shared === launchPromise) {

        this.shared = null;

      }

      throw error;

    }

  }



  async createPage(

    signal?: AbortSignal,

  ): Promise<{ page: GoogleBrowserPage; cleanup: () => Promise<void> }> {

    assertProductionBrowserAllowed(this.deps.env ?? process.env);

    throwIfAborted(signal);

    // The shared browser is not raced against the per-task signal: one task's

    // abort must not tear down the launch other tasks are waiting on.

    const browser = await this.acquireBrowser();

    throwIfAborted(signal);

    const context = await raceAbort(

      browser.newContext({

        locale: "ko-KR",

        timezoneId: "Asia/Seoul",

      }),

      signal,

      (orphan) => void orphan.close().catch(() => undefined),

    );

    try {

      await applyResourceBlocking(context);

      const playwrightPage = (await raceAbort(

        context.newPage(),

        signal,

        (orphan) => void orphan.close().catch(() => undefined),

      )) as unknown as Page;

      throwIfAborted(signal);

      return {

        page: wrapPlaywrightPage(playwrightPage),

        cleanup: async () => {

          await playwrightPage.close().catch(() => undefined);

          await context.close().catch(() => undefined);

        },

      };

    } catch (error) {

      await context.close().catch(() => undefined);

      throw error;

    }

  }



  async dispose(): Promise<void> {

    const pending = this.shared;

    this.shared = null;

    if (pending === null) {

      return;

    }

    try {

      const browser = await pending;

      await browser.close();

    } catch {

      // Browser already gone; nothing to release.

    }

  }

}



export class PlaywrightGoogleClient implements SourceClient {

  constructor(

    private readonly factory: GoogleBrowserPageFactory,

    private readonly polling: GooglePollingOptions = resolveGooglePollingOptions(),

  ) {}



  async search(

    input: ProviderSearchInput,

    signal?: AbortSignal,

  ): Promise<CapturedResponse> {

    const scrapedAt = new Date().toISOString();

    const { page, cleanup } = await this.factory.createPage(signal);



    // Playwright's goto/content ignore AbortSignal; closing the page is the

    // only reliable way to reject their pending protocol calls on abort.

    let cleanedUp = false;

    const runCleanup = async () => {

      if (cleanedUp) {

        return;

      }

      cleanedUp = true;

      await cleanup();

    };

    const onAbort = () => {

      void runCleanup();

    };

    signal?.addEventListener("abort", onAbort, { once: true });



    try {

      throwIfAborted(signal);



      const url = buildGoogleSearchUrl(input);

      await page.goto(url, {

        waitUntil: "domcontentloaded",

        timeout: TIMEOUT_MS,

        ...(signal === undefined ? {} : { signal }),

      });

      throwIfAborted(signal);



      if (page.captureRoundTrip !== undefined) {
        const capture = await page.captureRoundTrip(input, signal);
        const body = injectCaptureUrl(capture.html, capture.url);
        return { body: injectGoogleInboundLeg(body, capture.inbound), scrapedAt };
      }

      const rawHtml = await waitForReadyHtml(page, this.polling, signal);
      return { body: injectCaptureUrl(rawHtml, page.url()), scrapedAt };
    } catch (error) {

      if (signal?.aborted === true && !(error instanceof ProviderFailure)) {

        throw abortError();

      }

      if (error instanceof ProviderFailure) {

        throw error;

      }

      if (error instanceof Error && error.name === "AbortError") {

        throw error;

      }

      throw new ProviderFailure(

        "provider_error",

        error instanceof Error ? error.message : "Google browser search failed",

        { cause: error instanceof Error ? error : undefined },

      );

    } finally {

      signal?.removeEventListener("abort", onAbort);

      await runCleanup();

    }

  }

}


