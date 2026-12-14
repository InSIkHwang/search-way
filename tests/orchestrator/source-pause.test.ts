import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createOrchestratorConfig, type OrchestratorConfigOverrides } from "../../src/orchestrator/config.js";
import { SourceScheduler } from "../../src/orchestrator/queue.js";
import { ProviderFailure } from "../../src/providers/google/failures.js";
import type { ProviderId, Quote } from "../../src/providers/types.js";

const quote: Quote = {
  price: 100_000,
  currency: "KRW",
  url: "https://example.test",
  scrapedAt: "2026-07-14T00:00:00.000Z",
};
const activeToken = { shouldStop: () => false };
const trafficBlock = new ProviderFailure("provider_blocked", "Google blocked response: unusual traffic");
const rateLimit = new ProviderFailure("provider_blocked", "Google Flights returned HTTP 429", {
  status: 429,
  retryAfter: "9",
});

function createScheduler(source: ProviderId, overrides: OrchestratorConfigOverrides = {}): SourceScheduler {
  const config = createOrchestratorConfig({
    concurrencyPerSource: 1,
    minDelayMs: 0,
    maxDelayMs: 0,
    random: () => 0.5,
    ...overrides,
  });
  return new SourceScheduler({ ...config, source, concurrency: config.concurrencyPerSource });
}

describe("global source pause across queued work", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it.each([
    { label: "Retry-After", retryBaseDelayMs: 1_000, pauseMs: 9_000 },
    { label: "retry backoff", retryBaseDelayMs: 10_000, pauseMs: 10_000 },
  ])("holds Google retries and queued work for the longer $label after a 429", async ({ retryBaseDelayMs, pauseMs }) => {
    const scheduler = createScheduler("google", { retryBaseDelayMs });
    const firstTask = vi.fn<() => Promise<Quote>>().mockRejectedValueOnce(rateLimit).mockResolvedValue(quote);
    const nextTask = vi.fn(async () => quote);
    const first = scheduler.add(firstTask, activeToken);
    const next = scheduler.add(nextTask, activeToken);

    await vi.advanceTimersByTimeAsync(pauseMs - 1);
    expect(firstTask).toHaveBeenCalledTimes(1);
    expect(nextTask).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    await expect(first).resolves.toMatchObject({ kind: "success" });
    await expect(next).resolves.toMatchObject({ kind: "success" });
    expect(firstTask).toHaveBeenCalledTimes(2);
    expect(nextTask).toHaveBeenCalledOnce();
  });

  it.each([
    { label: "traffic page", error: trafficBlock, attempts: 4, pauseMs: 60_000 },
    {
      label: "HTTP 403",
      error: new ProviderFailure("provider_blocked", "Google Flights returned HTTP 403", { status: 403 }),
      attempts: 4,
      pauseMs: 60_000,
    },
    { label: "HTTP 429 with no remaining retries", error: rateLimit, attempts: 1, pauseMs: 9_000 },
    {
      label: "HTTP 429 without Retry-After",
      error: new ProviderFailure("provider_blocked", "Google Flights returned HTTP 429", { status: 429 }),
      attempts: 1,
      pauseMs: 60_000,
    },
  ])("pauses only the Google queue for $label", async ({ error, attempts, pauseMs }) => {
    const google = createScheduler("google", { retryPolicy: { maxAttempts: attempts } });
    const naver = createScheduler("naver");
    const blockedTask = vi.fn(async () => { throw error; });
    const nextGoogle = vi.fn(async () => quote);
    const nextNaver = vi.fn(async () => quote);
    const blocked = google.add(blockedTask, activeToken);
    const waiting = google.add(nextGoogle, activeToken);
    const independent = naver.add(nextNaver, activeToken);

    await vi.advanceTimersByTimeAsync(0);
    await expect(blocked).resolves.toMatchObject({ kind: "failure", cause: error });
    await expect(independent).resolves.toMatchObject({ kind: "success", source: "naver" });
    await vi.advanceTimersByTimeAsync(pauseMs - 1);
    expect(nextGoogle).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    await expect(waiting).resolves.toMatchObject({ kind: "success", source: "google" });
    expect(blockedTask).toHaveBeenCalledOnce();
  });

  it("checks the extended pause before starting a Google task already waiting", async () => {
    const google = createScheduler("google", { concurrencyPerSource: 2 });
    const failAfter = (milliseconds: number) => async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, milliseconds));
      throw trafficBlock;
    };
    const first = google.add(failAfter(1_000), activeToken);
    const second = google.add(failAfter(30_000), activeToken);
    const nextTask = vi.fn(async () => quote);
    const next = google.add(nextTask, activeToken);

    await vi.advanceTimersByTimeAsync(89_999);
    await expect(first).resolves.toMatchObject({ kind: "failure" });
    await expect(second).resolves.toMatchObject({ kind: "failure" });
    expect(nextTask).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    await expect(next).resolves.toMatchObject({ kind: "success" });
  });

  it("releases a cancelled task while the Google queue is paused", async () => {
    const google = createScheduler("google");
    void google.add(async () => { throw trafficBlock; }, activeToken);
    const controller = new AbortController();
    const cancelledTask = vi.fn(async () => quote);
    const onResult = vi.fn();
    void google.add(cancelledTask, {
      signal: controller.signal,
      shouldStop: () => controller.signal.aborted,
    }).then(onResult);

    await vi.advanceTimersByTimeAsync(0);
    controller.abort();
    await vi.advanceTimersByTimeAsync(0);

    expect(onResult).toHaveBeenCalledWith({ kind: "cancelled", source: "google" });
    expect(cancelledTask).not.toHaveBeenCalled();
    await google.onIdle();
  });
});
