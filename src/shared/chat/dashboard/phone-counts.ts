// The number on the phone's "Needs you" tab: only what waits on Joe (his pick,
// 2026-12-04). Answers and reports in the Feed are not counted.

import { derivePlanQuestions, type DashboardInput, type DashboardState } from "./dashboard-model";
import { isUnseenCleared } from "./feed-model";

export function waitsOnJoe(state: DashboardState, input: DashboardInput): number {
  let n = derivePlanQuestions(input).length + (input.openCard ? 1 : 0);
  for (const zone of state.left) {
    // `live` already leaves out what Joe dismissed; a resolved sub message stays listed but waits on nobody.
    if (zone.id === "feed") n += zone.state.live.filter((r) => (r.kind === "blocker" || r.kind === "do_this" || (r.kind === "recap" && r.tone === "danger")) && !isUnseenCleared(r)).length;
    else if (zone.id === "picks") n += zone.state.unreviewed.length;
  }
  return n;
}
