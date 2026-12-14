import type { Response } from "playwright";
import { ProviderFailure } from "./failures.js";

const FLIGHT_ERROR_TYPE = "type.googleapis.com/travel.frontend.flights.ErrorResponse";

export function isGoogleShoppingResponse(response: Response): boolean {
  const { origin, pathname } = new URL(response.url());
  return origin === "https://www.google.com" && pathname.endsWith("/GetShoppingResults");
}

export function googleHttpFailure(response: Response): ProviderFailure | undefined {
  const status = response.status();
  if (status < 400) return undefined;
  const code = status === 403 || status === 429 ? "provider_blocked" : "provider_error";
  const retryAfter = response.headers()["retry-after"];
  return new ProviderFailure(code, `Google Flights returned HTTP ${status}`, {
    status,
    ...(retryAfter === undefined ? {} : { retryAfter }),
  });
}

function readFlightErrorStatus(body: string): number | undefined {
  // Google returns newline-delimited batch frames. A flight error has a null
  // payload and a typed status, even when the HTTP response is successful.
  for (const line of body.split("\n")) {
    if (!line.startsWith("[[") || !line.includes(FLIGHT_ERROR_TYPE)) continue;
    let frames: unknown;
    try {
      frames = JSON.parse(line);
    } catch {
      continue;
    }
    if (!Array.isArray(frames)) continue;
    for (const frame of frames) {
      if (!Array.isArray(frame) || frame[0] !== "wrb.fr" || frame[2] !== null) continue;
      const status = frame[5];
      if (Array.isArray(status) && Number.isInteger(status[0]) && status[0] > 0
        && Array.isArray(status[2])
        && status[2].some((detail: unknown) => Array.isArray(detail) && detail[0] === FLIGHT_ERROR_TYPE)) {
        return status[0];
      }
    }
  }
  return undefined;
}

export interface GoogleShoppingResult {
  failure?: ProviderFailure;
  readable: boolean;
}

export async function readGoogleShoppingResponse(response: Response): Promise<GoogleShoppingResult> {
  const httpFailure = googleHttpFailure(response);
  if (httpFailure) return { failure: httpFailure, readable: false };
  const body = await response.text().catch(() => "");
  const status = readFlightErrorStatus(body);
  if (status === undefined) {
    return { readable: response.status() >= 200 && response.status() < 300 && body.trim() !== "" };
  }
  return {
    failure: new ProviderFailure("provider_error", `Google Flights returned search error ${status}`, {
      cause: { code: "GOOGLE_SHOPPING_RPC_ERROR", rpcStatus: status },
    }),
    readable: false,
  };
}
