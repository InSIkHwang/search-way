import { readFile } from "node:fs/promises";
import type { Response } from "playwright";
import { describe, expect, it, vi } from "vitest";
import {
  PlaywrightGoogleClient,
  ProductionGoogleBrowserFactory,
  resolveGooglePollingOptions,
  type GoogleBrowserPage,
  type GoogleBrowserPageFactory,
} from "../../../src/providers/google/client.js";
import { GoogleFlightProvider } from "../../../src/providers/google/provider.js";

const fixtureUrl = (name: string) =>
  new URL(`./fixtures/${name}`, import.meta.url);
const manifest = JSON.parse(
  await readFile(fixtureUrl("manifest.json"), "utf8"),
) as {
  request: {
    origin: string;
    destination: string;
    departureDate: string;
    returnDate: string;
  };
  fixtures: Record<string, { file: string }>;
};
const readyHtml = await readFile(
  fixtureUrl(manifest.fixtures.provenanceDirectRoundTrip!.file),
  "utf8",
);
const notReadyHtml = "<html><body>로드 중</body></html>";

function markPrice(html: string, marker: string): string {
  return html.replace("</body>", `<!-- ${marker} --></body>`);
}

function createSequenceFactory(htmls: string[]): {
  factory: GoogleBrowserPageFactory;
  content: ReturnType<typeof vi.fn>;
} {
  let index = 0;
  const content = vi.fn(async () => {
    const html = htmls[Math.min(index, htmls.length - 1)]!;
    index += 1;
    return html;
  });
  const page: GoogleBrowserPage = {
    goto: vi.fn(async () => undefined),
    content,
    url: () => "https://www.google.com/travel/flights",
    close: vi.fn(async () => undefined),
  };
  const factory: GoogleBrowserPageFactory = {
    createPage: async () => ({ page, cleanup: async () => undefined }),
  };
  return { factory, content };
}

describe("resolveGooglePollingOptions", () => {
  it("uses 1s polling with the same ~2 minute budget in production", () => {
    expect(resolveGooglePollingOptions({})).toEqual({
      pollIntervalMs: 1_000,
      maxAttempts: 120,
      settleIntervalMs: 1_000,
      settleMaxChecks: 3,
    });
  });

  it("collapses to a single immediate attempt under Vitest", () => {
    expect(resolveGooglePollingOptions({ VITEST: "1" })).toEqual({
      pollIntervalMs: 0,
      maxAttempts: 1,
      settleIntervalMs: 0,
      settleMaxChecks: 0,
    });
  });
});

describe("PlaywrightGoogleClient polling", () => {
  it("polls until the page becomes ready", async () => {
    const { factory } = createSequenceFactory([
      notReadyHtml,
      markPrice(readyHtml, "attempt-2"),
    ]);
    const client = new PlaywrightGoogleClient(factory, {
      pollIntervalMs: 0,
      maxAttempts: 3,
      settleIntervalMs: 0,
      settleMaxChecks: 0,
    });

    const captured = await client.search(manifest.request);

    expect(captured.body).toContain("attempt-2");
  });

  it("keeps reading until two consecutive ready documents are identical", async () => {
    const { factory, content } = createSequenceFactory([
      markPrice(readyHtml, "draft"),
      markPrice(readyHtml, "final"),
      markPrice(readyHtml, "final"),
    ]);
    const client = new PlaywrightGoogleClient(factory, {
      pollIntervalMs: 0,
      maxAttempts: 1,
      settleIntervalMs: 0,
      settleMaxChecks: 5,
    });

    const captured = await client.search(manifest.request);

    expect(captured.body).toContain("final");
    expect(captured.body).not.toContain("draft");
    expect(content).toHaveBeenCalledTimes(3);
  });
});

describe("Google Cheapest round trips", () => {
  const input = {
    origin: "PUS", destination: "SGN",
    departureDate: "2027-03-06", returnDate: "2027-03-14", tripDays: 9,
  };
  const flight = (index: number, airline: string, price: number) => ({
    index,
    label: `${price} ${airline}`,
    html: `<li class="pIav2d"><div aria-label="왕복 총 가격은 최저 ${price} 대한민국 원입니다. ${airline}의 직항 항공편입니다."><span>직항</span></div></li>`,
  });

  it.each([
    [undefined, "비엣젯항공", 394_700, 0],
    ["베트남항공", "베트남항공", 554_112, 1],
  ] as const)("waits for Cheapest and verifies the chosen return with airline %s", async (
    airline, expectedAirline, expectedPrice, expectedIndex,
  ) => {
    let url = "about:blank";
    let cheapestPolls = 0;
    let selected: number | undefined;
    const selectCheapest = vi.fn(async () => { url += "&view=cheapest"; });
    const selectOutbound = vi.fn(async (index: number) => { selected = index; });
    const page = {
      on: vi.fn(),
      goto: async (destination: string) => { url = destination; },
      url: () => url,
      close: async () => undefined,
      content: async () => "",
      getByRole: () => ({ click: selectCheapest }),
      locator: () => ({
        innerText: async () => "",
        nth: (index: number) => ({ click: () => selectOutbound(index) }),
      }),
      evaluate: async () => {
        const madeSelection = url.includes("view=cheapest");
        const loading = selected === undefined && madeSelection && cheapestPolls++ < 3;
        const rows = selected !== undefined
          ? [
              flight(0, "비엣젯항공", selected === 0 ? 394_700 : 476_108),
              flight(1, "베트남항공", selected === 0 ? 544_459 : 554_112),
            ]
          : madeSelection && !loading
            ? [flight(0, "비엣젯항공", 394_700), flight(1, "베트남항공", 476_108)]
            : [flight(0, "베트남항공", 578_700)];
        return { rows, loading, cheapest: String(madeSelection), message: "" };
      },
    };
    const browser = {
      newContext: async () => ({ newPage: async () => page, close: async () => undefined }),
      close: async () => undefined,
    };
    const provider = new GoogleFlightProvider(new PlaywrightGoogleClient(
      new ProductionGoogleBrowserFactory({
        launch: async () => browser,
        env: { SEARCH_WAY_ALLOW_LIVE_NETWORK: "1" },
      }),
    ));

    await expect(provider.findDirectRoundTrip({ ...input, ...(airline ? { airline } : {}) }))
      .resolves.toMatchObject({
        price: expectedPrice,
        url: expect.stringContaining("view=cheapest"),
        outbound: { airline: expectedAirline },
        inbound: { airline: expectedAirline },
      });
    expect(selectCheapest).toHaveBeenCalledOnce();
    expect(selectOutbound).toHaveBeenCalledWith(expectedIndex);
  });

  it.each([
    { recoveringPanel: "outbound", recoveryDelay: 7_950, readable: true },
    { recoveringPanel: "inbound", recoveryDelay: 6_000, readable: true },
    { recoveringPanel: "outbound", recoveryDelay: 6_000, readable: false },
  ] as const)("waits after error 13 on the $recoveringPanel panel (readable: $readable)", async ({
    recoveringPanel, recoveryDelay, readable,
  }) => {
    vi.useFakeTimers();
    try {
      const response = (body?: string) => ({
        url: () => "https://www.google.com/_/TravelFrontendUi/data/GetShoppingResults",
        status: () => 200,
        text: async () => {
          if (body === undefined) throw new Error("Response body unavailable");
          return body;
        },
      } as Response);
      const failure = response('[["wrb.fr",null,null,null,null,[13,null,[["type.googleapis.com/travel.frontend.flights.ErrorResponse",[]]]]]]');
      const success = response(readable ? '[["wrb.fr",null,"results"]]' : undefined);
      let receiveResponse: (response: Response) => void;
      let panel: "outbound" | "inbound" = "outbound";
      let waiting = false;
      let polls = 0;
      let url = "about:blank";
      const loadPanel = () => {
        waiting = panel === recoveringPanel;
        receiveResponse(waiting ? failure : success);
        if (waiting) {
          setTimeout(() => {
            waiting = false;
            receiveResponse(success);
          }, recoveryDelay);
        }
      };
      const page = {
        on: (_event: string, listener: typeof receiveResponse) => { receiveResponse = listener; },
        goto: vi.fn(async (destination: string) => {
          url = destination;
          loadPanel();
        }),
        url: () => url,
        close: vi.fn(async () => undefined),
        locator: () => ({
          innerText: async () => "",
          nth: () => ({ click: async () => { panel = "inbound"; loadPanel(); } }),
        }),
        evaluate: async () => {
          if (recoveringPanel === "outbound" && ++polls === 2) {
            throw new Error("page.evaluate: Execution context was destroyed, most likely because of a navigation");
          }
          return {
            rows: waiting && readable ? [] : [flight(0, "비엣젯항공", 395_421)],
            loading: false,
            cheapest: "true",
            message: waiting && readable ? "반환된 결과가 없습니다" : "",
          };
        },
      };
      const browser = {
        newContext: async () => ({ newPage: async () => page, close: async () => undefined }),
        close: async () => undefined,
      };
      const factory = new ProductionGoogleBrowserFactory({
        launch: async () => browser,
        env: { SEARCH_WAY_ALLOW_LIVE_NETWORK: "1" },
      });
      const provider = new GoogleFlightProvider(new PlaywrightGoogleClient(factory));
      const result = expect(provider.findDirectRoundTrip(input));
      const quote = readable
        ? result.resolves.toMatchObject({ price: 395_421 })
        : result.rejects.toMatchObject({ cause: { rpcStatus: 13 } });

      await vi.advanceTimersByTimeAsync(5_500);
      expect(page.close).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(4_000);
      await quote;
      expect(page.goto).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });
});
