import type { Request, Session } from '../shared/contracts.js';

export type Comparison = {
  left: { session: Session; requests: Request[] };
  right: { session: Session; requests: Request[] };
  differences: {
    requestCount: number;
    durationMs: number | null;
    errorCount: number;
    usageKnown: number;
  };
  caveats: string[];
};

export function compareSessions(
  left: { session: Session; requests: Request[] },
  right: { session: Session; requests: Request[] },
): Comparison {
  const leftDuration = left.session.durationMs;
  const rightDuration = right.session.durationMs;
  return {
    left,
    right,
    differences: {
      requestCount: right.session.requestCount - left.session.requestCount,
      durationMs:
        leftDuration === null || rightDuration === null ? null : rightDuration - leftDuration,
      errorCount: right.session.errorCount - left.session.errorCount,
      usageKnown: right.session.usageCoverage.known - left.session.usageCoverage.known,
    },
    caveats: [
      'This compares recorded traffic. It does not say which answer was better.',
      'Unknown usage stays unknown, so a session with gaps can look cheaper than it was.',
      'You chose these two sessions. PaaLog cannot tell whether they attempted the same task.',
    ],
  };
}
