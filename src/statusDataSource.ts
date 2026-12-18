/**
 * Where the browser reads collected data.
 *
 * The looping collector (`.github/workflows/collect-status.yml`) publishes each
 * validated collection to the `status-data` branch every five minutes, so the
 * site itself is redeployed only when its code changes. The copy bundled with
 * the last Pages release stays as the fallback: it is read when the data branch
 * is unreachable, rejected or older than 20 minutes, and the newer valid copy wins.
 * Both are this repository's own audited output, never a vendor feed.
 *
 * raw.githubusercontent.com caches a file for up to five minutes and ignores
 * query strings, so the worst payload age seen here is about ten minutes.
 */
export const DATA_BRANCH = 'status-data';
export const DATA_BRANCH_BASE_URL = `https://raw.githubusercontent.com/dmo18/sst/${DATA_BRANCH}/`;

export function statusDataUrls(file: string, now = Date.now()): string[] {
  return [
    `${DATA_BRANCH_BASE_URL}${file}`,
    `${import.meta.env.BASE_URL}${file}?ts=${now}`
  ];
}
