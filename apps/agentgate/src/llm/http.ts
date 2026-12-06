import { fetchJson as fetchJsonAt } from "../runtime.ts";

/** A provider's read-only JSON endpoint called with a bearer token, within 10 s unless `timeoutMs` says otherwise. */
export function fetchJson(
  url: string,
  accessToken: string,
  refused: (status: number) => string,
  {
    headers = {},
    timeoutMs = 10_000,
    ...init
  }: NonNullable<Parameters<typeof fetchJsonAt>[2]> & {
    headers?: Record<string, string>;
  } = {},
) {
  return fetchJsonAt(url, refused, {
    ...init,
    timeoutMs,
    headers: { ...headers, authorization: `Bearer ${accessToken}` },
  });
}
