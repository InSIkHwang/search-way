import { describe, expect, it, vi } from "vitest";
import type { Response } from "playwright";
import { classifyProviderError } from "../../../src/orchestrator/error-taxonomy.js";
import { ProviderFailure } from "../../../src/providers/google/failures.js";
import {
  PlaywrightGoogleClient,
  ProductionGoogleBrowserFactory,
  type GoogleBrowserPage,
  type GoogleBrowserPageFactory,
} from "../../../src/providers/google/client.js";
import { GoogleFlightProvider } from "../../../src/providers/google/provider.js";
import { SourceScheduler } from "../../../src/orchestrator/queue.js";
import { createOrchestratorConfig } from "../../../src/orchestrator/config.js";

function createBlockedFactory(): GoogleBrowserPageFactory {
  const goto = vi.fn(async () => undefined);
  const content = vi.fn(async () => "<html><body>unusual traffic detected</body></html>");
  const page: GoogleBrowserPage = {
    goto,
    content,
    url: () => "https://www.google.com/travel/flights/search?q=test",
    close: vi.fn(async () => undefined),
  };
  return {
    createPage: vi.fn(async () => ({
      page,
      cleanup: vi.fn(async () => undefined),
    })),
  };
}

describe("Google DOM-only blocked metadata", () => {
  const input = {
    origin: "ICN",
    destination: "NRT",
    departureDate: "2026-10-08",
    returnDate: "2026-10-12",
    tripDays: 5,
  };

  it("keeps CAPTCHA blocking permanent and metadata-free", async () => {
    const client = new PlaywrightGoogleClient(createBlockedFactory());
    const clientError = await client.search(input).then(
      () => {
        throw new Error("expected DOM blocking");
      },
      (error: unknown) => error,
    );
    expect(clientError).toMatchObject({ code: "provider_blocked" });
    expect((clientError as ProviderFailure).status).toBeUndefined();
    expect((clientError as ProviderFailure).retryAfter).toBeUndefined();

    const provider = new GoogleFlightProvider(client);
    const providerError = await provider.findDirectRoundTrip(input).then(
      () => {
        throw new Error("expected provider blocking");
      },
      (error: unknown) => error,
    );
    expect(providerError).toMatchObject({ code: "provider_blocked" });
    expect((providerError as ProviderFailure).status).toBeUndefined();
    expect((providerError as ProviderFailure).retryAfter).toBeUndefined();

    expect(
      classifyProviderError(
        { code: "provider_blocked" },
        Date.parse("2026-07-14T00:00:00.000Z"),
      ),
    ).toMatchObject({
      code: "provider_blocked",
      transient: false,
    });
  });

  it("attempts DOM blocking only once through the scheduler", async () => {
    const sleep = vi.fn(async () => undefined);
    const config = createOrchestratorConfig({ minDelayMs: 0, maxDelayMs: 0, sleep });
    const scheduler = new SourceScheduler({
      source: "google",
      concurrency: 1,
      minDelayMs: 0,
      maxDelayMs: 0,
      random: () => 0.5,
      sleep,
      now: () => "2026-07-14T00:00:00.000Z",
      retryBaseDelayMs: config.retryBaseDelayMs,
      retryPolicy: config.retryPolicy,
      limiterHooks: config.limiterHooks,
    });
    const provider = vi.fn(async () => {
      throw new ProviderFailure("provider_blocked", "blocked");
    });

    await scheduler.add(provider, { shouldStop: () => false });
    expect(provider).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });
});

describe("Google Shopping errors", () => {
  const flightErrorBody =
    `)]}'\n\n128\n[["wrb.fr",null,null,null,null,[13,null,[["type.googleapis.com/travel.frontend.flights.ErrorResponse",[]]]]]]\n`;
  const input = {
    origin: "PUS",
    destination: "SGN",
    departureDate: "2027-03-06",
    returnDate: "2027-03-14",
    tripDays: 9,
  };

  it.each([
    {
      status: 200,
      headers: {},
      body: flightErrorBody,
      cachedFare: false,
      code: "provider_error",
      transient: true,
      message: "Google Flights returned search error 13",
    },
    {
      status: 200,
      headers: {},
      body: flightErrorBody,
      cachedFare: true,
      code: "provider_error",
      transient: true,
      message: "Google Flights returned search error 13",
    },
    {
      status: 429,
      headers: { "retry-after": "7" },
      body: "",
      cachedFare: false,
      code: "provider_blocked",
      transient: true,
      message: "Provider rate limit reached",
      retryAfterMs: 7_000,
    },
  ] as const)("reports a shopping failure with HTTP $status (cached fare $cachedFare)", async ({
    status, headers, body, cachedFare, code, transient, message, ...metadata
  }) => {
    const response = {
      url: () => "https://www.google.com/_/TravelFrontendUi/data/GetShoppingResults",
      status: () => status,
      headers: () => headers,
      text: async () => body,
    } as Response;
    let receiveResponse: ((response: Response) => void) | undefined;
    let url = "about:blank";
    const page = {
      on: (_event: string, listener: (response: Response) => void) => { receiveResponse = listener; },
      goto: async (destination: string) => {
        url = destination;
        receiveResponse?.(response);
        return null;
      },
      url: () => url,
      close: async () => undefined,
      content: async () => "",
      locator: () => ({ innerText: async () => "" }),
      evaluate: async () => ({
        rows: cachedFare ? [{
          index: 0,
          html: '<li class="pIav2d"><span>직항</span><span>₩394,100</span></li>',
          label: "왕복 총 가격은 최저 394100 대한민국 원입니다. 비엣젯항공의 직항 항공편입니다.",
        }] : [],
        loading: false,
        cheapest: String(cachedFare),
        message: cachedFare ? "" : "반환된 결과가 없습니다",
      }),
    };
    const factory = new ProductionGoogleBrowserFactory({
      launch: async () => ({
        newContext: async () => ({ newPage: async () => page, close: async () => undefined }),
        close: async () => undefined,
      }),
      env: { SEARCH_WAY_ALLOW_LIVE_NETWORK: "1" },
    });
    const client = new PlaywrightGoogleClient(factory);

    vi.useFakeTimers();
    try {
      const result = client.search(input).catch((error: unknown) => classifyProviderError(error, 0));
      await vi.runAllTimersAsync();
      await expect(result).resolves.toEqual({ code, transient, message, ...metadata });
    } finally {
      vi.useRealTimers();
    }
  });
});
