import { markerToStatusClass } from "../../shared/status-icons";

export function dateBucket(secs: number | bigint | null | undefined): string {
  if (!secs) return "Unknown date";
  const n = typeof secs === "bigint" ? Number(secs) : secs;
  if (!n) return "Unknown date";
  const d = new Date(n * 1000);
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const startOfYesterday = new Date(startOfToday.getTime() - 86400_000);
  if (d >= startOfToday) return "Today";
  if (d >= startOfYesterday) return "Yesterday";
  const sameYear = d.getFullYear() === now.getFullYear();
  return d.toLocaleDateString(undefined, {
    weekday: "long",
    month: "long",
    day: "numeric",
    ...(sameYear ? {} : { year: "numeric" }),
  });
}

export function formatTime(secs: number | bigint | null | undefined): string {
  if (secs === null || secs === undefined) return "";
  const n = typeof secs === "bigint" ? Number(secs) : secs;
  if (!n) return "";
  const d = new Date(n * 1000);
  return d.toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

/** Historical equivalent of sessions-helpers' statusDotClass, mapping the
 * transcript's last `<cc-status:..>` marker via the shared marker table. */
export function historyStatusDotClass(status: string | null): string | null {
  return status ? markerToStatusClass(status) : null;
}
