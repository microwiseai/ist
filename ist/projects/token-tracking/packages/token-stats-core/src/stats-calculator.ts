/**
 * Stats Calculator
 * Calculate aggregated statistics from session data
 */

import type { SessionStatsWithName } from './session-mapper.js';
import type {
  SessionStats,
  AggregatedStats,
  StatsFilter,
  TokenUsage,
  DailyStats,
  HourlyStats,
  Summary,
} from './types.js';

/**
 * Filter sessions by criteria
 */
export function filterSessions(
  sessions: SessionStats[],
  filter: StatsFilter
): SessionStats[] {
  return sessions.filter((session) => {
    if (filter.startDate && session.startTime < filter.startDate) {
      return false;
    }
    if (filter.endDate && session.startTime > filter.endDate) {
      return false;
    }
    if (filter.sessionIds && !filter.sessionIds.includes(session.sessionId)) {
      return false;
    }
    if (
      filter.workingDirectory &&
      session.workingDirectory !== filter.workingDirectory
    ) {
      return false;
    }
    return true;
  });
}

/**
 * Calculate aggregated statistics from sessions
 */
export function calculateAggregatedStats(
  sessions: SessionStats[]
): AggregatedStats {
  if (sessions.length === 0) {
    return {
      totalSessions: 0,
      totalTokenUsage: createEmptyTokenUsage(),
      totalMessages: 0,
      averageTokensPerSession: createEmptyTokenUsage(),
      timeRange: {
        start: new Date(),
        end: new Date(),
      },
    };
  }

  const totalTokenUsage = sessions.reduce(
    (acc, session) => {
      acc.inputTokens += session.tokenUsage.inputTokens;
      acc.outputTokens += session.tokenUsage.outputTokens;
      acc.cacheCreationInputTokens += session.tokenUsage.cacheCreationInputTokens;
      acc.cacheReadInputTokens += session.tokenUsage.cacheReadInputTokens;
      acc.estimatedCostUSD += session.tokenUsage.estimatedCostUSD;
      return acc;
    },
    createEmptyTokenUsage()
  );

  const totalMessages = sessions.reduce(
    (sum, session) => sum + session.messageCount,
    0
  );

  const sortedByTime = [...sessions].sort(
    (a, b) => a.startTime.getTime() - b.startTime.getTime()
  );

  return {
    totalSessions: sessions.length,
    totalTokenUsage,
    totalMessages,
    averageTokensPerSession: {
      inputTokens: Math.round(totalTokenUsage.inputTokens / sessions.length),
      outputTokens: Math.round(totalTokenUsage.outputTokens / sessions.length),
      cacheCreationInputTokens: Math.round(
        totalTokenUsage.cacheCreationInputTokens / sessions.length
      ),
      cacheReadInputTokens: Math.round(
        totalTokenUsage.cacheReadInputTokens / sessions.length
      ),
      estimatedCostUSD: totalTokenUsage.estimatedCostUSD / sessions.length,
    },
    timeRange: {
      start: sortedByTime[0].startTime,
      end:
        sortedByTime[sortedByTime.length - 1].endTime ??
        sortedByTime[sortedByTime.length - 1].startTime,
    },
  };
}

/**
 * Get daily statistics for the last n days
 */
export function getDailyStats(
  sessions: SessionStatsWithName[],
  days: number
): DailyStats[] {
  const now = new Date();
  const startDate = new Date(now);
  startDate.setUTCDate(startDate.getUTCDate() - (days - 1));
  startDate.setUTCHours(0, 0, 0, 0);

  // Group sessions by date
  const dailyMap = new Map<string, DailyStats>();

  // Initialize all days
  for (let i = 0; i < days; i++) {
    const date = new Date(startDate);
    date.setUTCDate(date.getUTCDate() + i);
    const dateStr = formatDate(date);
    dailyMap.set(dateStr, {
      date: dateStr,
      totalTokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheTokens: 0,
      totalCostUSD: 0,
      sessionCount: 0,
    });
  }

  // Aggregate sessions into days
  for (const session of sessions) {
    const dateStr = formatDate(session.startTime);
    const daily = dailyMap.get(dateStr);
    if (!daily) continue;

    const { tokenUsage } = session;
    daily.inputTokens += tokenUsage.inputTokens;
    daily.outputTokens += tokenUsage.outputTokens;
    daily.cacheTokens +=
      tokenUsage.cacheCreationInputTokens + tokenUsage.cacheReadInputTokens;
    daily.totalTokens +=
      tokenUsage.inputTokens +
      tokenUsage.outputTokens +
      tokenUsage.cacheCreationInputTokens +
      tokenUsage.cacheReadInputTokens;
    daily.totalCostUSD += tokenUsage.estimatedCostUSD;
    daily.sessionCount++;
  }

  return Array.from(dailyMap.values()).sort((a, b) =>
    a.date.localeCompare(b.date)
  );
}

/**
 * Get hourly statistics for the last n hours
 */
export function getHourlyStats(
  sessions: SessionStatsWithName[],
  hours: number
): HourlyStats[] {
  const now = new Date();
  const startDate = new Date(now);
  startDate.setUTCHours(startDate.getUTCHours() - hours);
  startDate.setUTCMinutes(0, 0, 0);

  // Group sessions by hour
  const hourlyMap = new Map<string, HourlyStats>();

  // Initialize all hours
  for (let i = 0; i < hours; i++) {
    const hour = new Date(startDate);
    hour.setUTCHours(hour.getUTCHours() + i);
    const hourStr = formatHour(hour);
    hourlyMap.set(hourStr, {
      hour: hourStr,
      totalTokens: 0,
      totalCostUSD: 0,
    });
  }

  // Aggregate sessions into hours
  for (const session of sessions) {
    const hourStr = formatHour(session.startTime);
    const hourly = hourlyMap.get(hourStr);
    if (!hourly) continue;

    const { tokenUsage } = session;
    hourly.totalTokens +=
      tokenUsage.inputTokens +
      tokenUsage.outputTokens +
      tokenUsage.cacheCreationInputTokens +
      tokenUsage.cacheReadInputTokens;
    hourly.totalCostUSD += tokenUsage.estimatedCostUSD;
  }

  return Array.from(hourlyMap.values()).sort((a, b) =>
    a.hour.localeCompare(b.hour)
  );
}

/**
 * Get summary statistics
 */
export function getSummary(sessions: SessionStatsWithName[]): Summary {
  if (sessions.length === 0) {
    return {
      totalTokens: 0,
      totalCostUSD: 0,
      sessionCount: 0,
      dateRange: { start: new Date(), end: new Date() },
    };
  }

  let totalTokens = 0;
  let totalCostUSD = 0;

  for (const session of sessions) {
    const { tokenUsage } = session;
    totalTokens +=
      tokenUsage.inputTokens +
      tokenUsage.outputTokens +
      tokenUsage.cacheCreationInputTokens +
      tokenUsage.cacheReadInputTokens;
    totalCostUSD += tokenUsage.estimatedCostUSD;
  }

  const sortedByTime = [...sessions].sort(
    (a, b) => a.startTime.getTime() - b.startTime.getTime()
  );

  return {
    totalTokens,
    totalCostUSD,
    sessionCount: sessions.length,
    dateRange: {
      start: sortedByTime[0].startTime,
      end: sortedByTime[sortedByTime.length - 1].startTime,
    },
  };
}

function createEmptyTokenUsage(): TokenUsage {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheCreationInputTokens: 0,
    cacheReadInputTokens: 0,
    estimatedCostUSD: 0,
  };
}

/**
 * Sum multiple TokenUsage objects into one.
 * Useful for aggregating across sessions or providers.
 */
export function sumTokenUsage(usages: TokenUsage[]): TokenUsage {
  return usages.reduce(
    (acc, u) => {
      acc.inputTokens += u.inputTokens;
      acc.outputTokens += u.outputTokens;
      acc.cacheCreationInputTokens += u.cacheCreationInputTokens;
      acc.cacheReadInputTokens += u.cacheReadInputTokens;
      acc.estimatedCostUSD += u.estimatedCostUSD;
      return acc;
    },
    createEmptyTokenUsage()
  );
}

/**
 * Compute total token count from a TokenUsage object.
 * Derived value: input + output + cacheCreation + cacheRead.
 */
export function totalTokenCount(usage: TokenUsage): number {
  return (
    usage.inputTokens +
    usage.outputTokens +
    usage.cacheCreationInputTokens +
    usage.cacheReadInputTokens
  );
}

function formatDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function formatHour(date: Date): string {
  return date.toISOString().slice(0, 13) + ':00';
}
