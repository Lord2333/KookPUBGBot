export interface PollScheduleEntry {
  cron: string;
  intervalSec: number;
}

export interface ParsedCronSpec {
  raw: string;
  minutes: readonly number[];
  hours: readonly number[];
  doms: ReadonlySet<number>;
  months: ReadonlySet<number>;
  dows: ReadonlySet<number>;
  domWildcard: boolean;
  dowWildcard: boolean;
  specificity: number;
}

export interface CompiledPollScheduleRule {
  cron: string;
  intervalSec: number;
  spec: ParsedCronSpec;
  order: number;
}

export interface ResolvedPollSchedule {
  activeRule: CompiledPollScheduleRule;
  activeSinceMs: number;
  nextTransitionMs: number | null;
  nextRule: CompiledPollScheduleRule | null;
}

interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  dow: number;
}

const MAX_SEARCH_DAYS = 370;

const MONTH_ALIASES: Readonly<Record<string, number>> = {
  jan: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  may: 5,
  jun: 6,
  jul: 7,
  aug: 8,
  sep: 9,
  oct: 10,
  nov: 11,
  dec: 12,
};

const DOW_ALIASES: Readonly<Record<string, number>> = {
  sun: 0,
  mon: 1,
  tue: 2,
  wed: 3,
  thu: 4,
  fri: 5,
  sat: 6,
};

const WEEKDAY_SHORT_TO_DOW: Readonly<Record<string, number>> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

const FORMATTER_CACHE = new Map<string, Intl.DateTimeFormat>();

function getZonedFormatter(timezone: string): Intl.DateTimeFormat {
  let formatter = FORMATTER_CACHE.get(timezone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      weekday: 'short',
      hourCycle: 'h23',
    });
    FORMATTER_CACHE.set(timezone, formatter);
  }
  return formatter;
}

function getZonedParts(utcMs: number, timezone: string): ZonedParts {
  const parts = getZonedFormatter(timezone).formatToParts(new Date(utcMs));
  let year = 0;
  let month = 1;
  let day = 1;
  let hour = 0;
  let minute = 0;
  let dow = 0;

  for (const part of parts) {
    switch (part.type) {
      case 'year':
        year = Number.parseInt(part.value, 10);
        break;
      case 'month':
        month = Number.parseInt(part.value, 10);
        break;
      case 'day':
        day = Number.parseInt(part.value, 10);
        break;
      case 'hour': {
        const parsed = Number.parseInt(part.value, 10);
        hour = parsed === 24 ? 0 : parsed;
        break;
      }
      case 'minute':
        minute = Number.parseInt(part.value, 10);
        break;
      case 'weekday':
        dow = WEEKDAY_SHORT_TO_DOW[part.value] ?? 0;
        break;
      default:
        break;
    }
  }

  return { year, month, day, hour, minute, dow };
}

function shiftCalendarDate(
  year: number,
  month: number,
  day: number,
  deltaDays: number,
): { year: number; month: number; day: number; dow: number } {
  const shifted = new Date(Date.UTC(year, month - 1, day + deltaDays, 12, 0, 0, 0));
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
    dow: shifted.getUTCDay(),
  };
}

function zonedWallClockToUtcMs(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timezone: string,
): number {
  const targetAsUtc = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  let guess = targetAsUtc;

  for (let i = 0; i < 4; i += 1) {
    const actual = getZonedParts(guess, timezone);
    const actualAsUtc = Date.UTC(
      actual.year,
      actual.month - 1,
      actual.day,
      actual.hour,
      actual.minute,
      0,
      0,
    );
    const diff = targetAsUtc - actualAsUtc;
    if (diff === 0) {
      return guess;
    }
    guess += diff;
  }

  return guess;
}

function parseFieldAtom(
  rawToken: string,
  min: number,
  max: number,
  fieldName: string,
  aliases?: Readonly<Record<string, number>>,
  isRangeEndWithPositiveStart = false,
): number {
  const token = rawToken.trim().toLowerCase();
  if (token.length === 0) {
    throw new Error(`empty token in ${fieldName}`);
  }

  if (aliases && Object.prototype.hasOwnProperty.call(aliases, token)) {
    const aliasVal = aliases[token]!;
    // Support cron ranges like "sat-sun" or "fri-sun" where Sunday at range end means 7
    if (isRangeEndWithPositiveStart && fieldName === 'day-of-week' && aliasVal === 0) {
      return 7;
    }
    return aliasVal;
  }

  if (!/^\d+$/.test(token)) {
    throw new Error(`invalid value "${rawToken}" in ${fieldName}`);
  }

  const parsed = Number.parseInt(token, 10);
  if (parsed < min || parsed > max) {
    throw new Error(`value ${parsed} out of range [${min}-${max}] in ${fieldName}`);
  }
  return parsed;
}

function parseCronField(
  expr: string,
  min: number,
  max: number,
  fieldName: string,
  options?: {
    aliases?: Readonly<Record<string, number>>;
    normalizeValue?: (v: number) => number;
  },
): { values: number[]; isWildcard: boolean } {
  const trimmed = expr.trim();
  if (trimmed.length === 0) {
    throw new Error(`empty ${fieldName} field`);
  }

  const isWildcard = trimmed === '*';
  const result = new Set<number>();
  const normalize = options?.normalizeValue ?? ((v: number) => v);
  const segments = trimmed.split(',');

  for (const segment of segments) {
    const part = segment.trim();
    if (part.length === 0) {
      throw new Error(`empty list segment in ${fieldName} ("${expr}")`);
    }

    const slashParts = part.split('/');
    if (slashParts.length > 2) {
      throw new Error(`invalid step expression "${part}" in ${fieldName}`);
    }

    const base = slashParts[0]!.trim();
    let step = 1;
    if (slashParts.length === 2) {
      const stepRaw = slashParts[1]!.trim();
      if (!/^\d+$/.test(stepRaw)) {
        throw new Error(`invalid step "${stepRaw}" in ${fieldName}`);
      }
      step = Number.parseInt(stepRaw, 10);
      if (step < 1) {
        throw new Error(`step must be >= 1 in ${fieldName}, got ${step}`);
      }
    }

    let rangeStart: number;
    let rangeEnd: number;

    if (base === '*') {
      rangeStart = min;
      rangeEnd = fieldName === 'day-of-week' ? 6 : max;
    } else if (base.includes('-')) {
      const bounds = base.split('-');
      if (bounds.length !== 2) {
        throw new Error(`invalid range "${base}" in ${fieldName}`);
      }
      rangeStart = parseFieldAtom(bounds[0]!, min, max, fieldName, options?.aliases, false);
      rangeEnd = parseFieldAtom(
        bounds[1]!,
        min,
        max,
        fieldName,
        options?.aliases,
        rangeStart > 0,
      );
      if (rangeStart > rangeEnd) {
        throw new Error(`range start ${rangeStart} > end ${rangeEnd} in ${fieldName} ("${base}")`);
      }
    } else {
      const single = parseFieldAtom(base, min, max, fieldName, options?.aliases, false);
      rangeStart = single;
      rangeEnd = slashParts.length === 2 ? (fieldName === 'day-of-week' ? 6 : max) : single;
    }

    for (let v = rangeStart; v <= rangeEnd; v += step) {
      result.add(normalize(v));
    }
  }

  if (result.size === 0) {
    throw new Error(`${fieldName} matched no values in "${expr}"`);
  }

  return {
    values: Array.from(result).sort((a, b) => a - b),
    isWildcard,
  };
}

export function parseCronExpression(cron: string): ParsedCronSpec {
  const trimmed = cron.trim();
  const fields = trimmed.split(/\s+/);
  if (fields.length !== 5) {
    throw new Error(
      `Invalid cron expression "${cron}": expected 5 fields ("minute hour day month weekday")`,
    );
  }

  try {
    const minutes = parseCronField(fields[0]!, 0, 59, 'minute');
    const hours = parseCronField(fields[1]!, 0, 23, 'hour');
    const doms = parseCronField(fields[2]!, 1, 31, 'day-of-month');
    const months = parseCronField(fields[3]!, 1, 12, 'month', { aliases: MONTH_ALIASES });
    const dows = parseCronField(fields[4]!, 0, 7, 'day-of-week', {
      aliases: DOW_ALIASES,
      normalizeValue: (v) => (v === 7 ? 0 : v),
    });

    const specificity =
      (months.isWildcard ? 0 : 1) + (doms.isWildcard ? 0 : 1) + (dows.isWildcard ? 0 : 1);

    return {
      raw: trimmed,
      minutes: minutes.values,
      hours: hours.values,
      doms: new Set(doms.values),
      months: new Set(months.values),
      dows: new Set(dows.values),
      domWildcard: doms.isWildcard,
      dowWildcard: dows.isWildcard,
      specificity,
    };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`Invalid cron expression "${cron}": ${detail}`);
  }
}

export function parseScheduleIntervalSec(rawValue: unknown, cronLabel: string): number {
  if (typeof rawValue === 'number') {
    if (!Number.isFinite(rawValue) || rawValue <= 0) {
      throw new Error(
        `Invalid poll schedule interval for "${cronLabel}": expected positive number (minutes), got ${rawValue}`,
      );
    }
    const seconds = Math.round(rawValue * 60);
    if (seconds < 1) {
      throw new Error(
        `Invalid poll schedule interval for "${cronLabel}": resolved interval must be >= 1 second`,
      );
    }
    return seconds;
  }

  if (typeof rawValue === 'string') {
    const trimmed = rawValue.trim();
    const match =
      /^(\d+(?:\.\d+)?)\s*(s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours)?$/i.exec(
        trimmed,
      );
    if (!match) {
      throw new Error(
        `Invalid poll schedule interval for "${cronLabel}": expected minutes (e.g. "30") or duration ("120s"/"30m"/"1h"), got "${rawValue}"`,
      );
    }

    const amount = Number.parseFloat(match[1]!);
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new Error(
        `Invalid poll schedule interval for "${cronLabel}": duration must be > 0, got "${rawValue}"`,
      );
    }

    const unit = (match[2] ?? 'm').toLowerCase();
    const multiplier = unit.startsWith('h') ? 3600 : unit.startsWith('s') ? 1 : 60;
    const seconds = Math.round(amount * multiplier);
    if (seconds < 1) {
      throw new Error(
        `Invalid poll schedule interval for "${cronLabel}": resolved interval must be >= 1 second`,
      );
    }
    return seconds;
  }

  throw new Error(
    `Invalid poll schedule interval for "${cronLabel}": expected string or number, got ${typeof rawValue}`,
  );
}

export function parsePollScheduleJson(rawJson: string, sourceLabel: string): PollScheduleEntry[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`Invalid configuration: ${sourceLabel} contains invalid JSON (${detail})`);
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(
      `Invalid configuration: ${sourceLabel} must be a JSON object mapping cron expressions to intervals (e.g. {"30 13 * * 1-5": "30"})`,
    );
  }

  const entries: PollScheduleEntry[] = [];
  for (const [rawCron, rawInterval] of Object.entries(parsed as Record<string, unknown>)) {
    const cron = rawCron.trim();
    // Validate cron syntax eagerly on load so bad config fails fast at startup
    try {
      parseCronExpression(cron);
      const intervalSec = parseScheduleIntervalSec(rawInterval, cron);
      entries.push({ cron, intervalSec });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(`Invalid configuration: ${sourceLabel}: ${detail}`);
    }
  }

  return entries;
}

export function compilePollSchedule(
  entries: readonly PollScheduleEntry[],
): CompiledPollScheduleRule[] {
  return entries.map((entry, index) => {
    if (!Number.isFinite(entry.intervalSec) || entry.intervalSec < 1) {
      throw new RangeError(
        `Poll schedule intervalSec for "${entry.cron}" must be >= 1, got ${entry.intervalSec}`,
      );
    }
    return {
      cron: entry.cron.trim(),
      intervalSec: Math.round(entry.intervalSec),
      spec: parseCronExpression(entry.cron),
      order: index,
    };
  });
}

function matchesCalendarDate(
  spec: ParsedCronSpec,
  month: number,
  day: number,
  dow: number,
): boolean {
  if (!spec.months.has(month)) {
    return false;
  }
  if (spec.domWildcard && spec.dowWildcard) {
    return true;
  }
  if (spec.domWildcard) {
    return spec.dows.has(dow);
  }
  if (spec.dowWildcard) {
    return spec.doms.has(day);
  }
  return spec.doms.has(day) || spec.dows.has(dow);
}

function isHigherPriorityRule(
  candidate: CompiledPollScheduleRule,
  current: CompiledPollScheduleRule,
): boolean {
  if (candidate.spec.specificity !== current.spec.specificity) {
    return candidate.spec.specificity > current.spec.specificity;
  }
  return candidate.order > current.order;
}

function findLatestTriggerOnDay(
  rules: readonly CompiledPollScheduleRule[],
  month: number,
  day: number,
  dow: number,
  maxMinuteOfDay: number,
): { rule: CompiledPollScheduleRule; hour: number; minute: number } | null {
  let bestMinuteOfDay = -1;
  let bestRule: CompiledPollScheduleRule | null = null;
  let bestHour = 0;
  let bestMinute = 0;

  for (const rule of rules) {
    if (!matchesCalendarDate(rule.spec, month, day, dow)) {
      continue;
    }

    for (let hIdx = rule.spec.hours.length - 1; hIdx >= 0; hIdx -= 1) {
      const hour = rule.spec.hours[hIdx]!;
      const maxHourStart = hour * 60;
      if (maxHourStart > maxMinuteOfDay) {
        continue;
      }

      for (let mIdx = rule.spec.minutes.length - 1; mIdx >= 0; mIdx -= 1) {
        const minute = rule.spec.minutes[mIdx]!;
        const minuteOfDay = maxHourStart + minute;
        if (minuteOfDay > maxMinuteOfDay) {
          continue;
        }

        if (
          minuteOfDay > bestMinuteOfDay ||
          (minuteOfDay === bestMinuteOfDay &&
            (bestRule === null || isHigherPriorityRule(rule, bestRule)))
        ) {
          bestMinuteOfDay = minuteOfDay;
          bestRule = rule;
          bestHour = hour;
          bestMinute = minute;
        }
        // Found latest valid minute for this rule on this day
        hIdx = -1;
        break;
      }
    }
  }

  if (bestRule === null) {
    return null;
  }
  return { rule: bestRule, hour: bestHour, minute: bestMinute };
}

function listWinningTriggersOnDay(
  rules: readonly CompiledPollScheduleRule[],
  month: number,
  day: number,
  dow: number,
  minExclusiveMinuteOfDay: number,
): Array<{ minuteOfDay: number; hour: number; minute: number; rule: CompiledPollScheduleRule }> {
  const winnerByMinute = new Map<number, CompiledPollScheduleRule>();

  for (const rule of rules) {
    if (!matchesCalendarDate(rule.spec, month, day, dow)) {
      continue;
    }
    for (const hour of rule.spec.hours) {
      const hourBase = hour * 60;
      if (hourBase + 59 <= minExclusiveMinuteOfDay) {
        continue;
      }
      for (const minute of rule.spec.minutes) {
        const minuteOfDay = hourBase + minute;
        if (minuteOfDay <= minExclusiveMinuteOfDay) {
          continue;
        }
        const existing = winnerByMinute.get(minuteOfDay);
        if (!existing || isHigherPriorityRule(rule, existing)) {
          winnerByMinute.set(minuteOfDay, rule);
        }
      }
    }
  }

  return Array.from(winnerByMinute.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([minuteOfDay, rule]) => ({
      minuteOfDay,
      hour: Math.floor(minuteOfDay / 60),
      minute: minuteOfDay % 60,
      rule,
    }));
}

export function resolvePollScheduleAt(
  rules: readonly CompiledPollScheduleRule[],
  nowMs: number,
  timezone: string,
): ResolvedPollSchedule | null {
  if (rules.length === 0) {
    return null;
  }

  const nowParts = getZonedParts(nowMs, timezone);
  const nowMinuteOfDay = nowParts.hour * 60 + nowParts.minute;

  let activeRule: CompiledPollScheduleRule | null = null;
  let activeSinceMs = nowMs;

  for (let d = 0; d <= MAX_SEARCH_DAYS; d += 1) {
    const date = shiftCalendarDate(nowParts.year, nowParts.month, nowParts.day, -d);
    const maxMin = d === 0 ? nowMinuteOfDay : 23 * 60 + 59;
    const found = findLatestTriggerOnDay(rules, date.month, date.day, date.dow, maxMin);
    if (found) {
      activeRule = found.rule;
      activeSinceMs = zonedWallClockToUtcMs(
        date.year,
        date.month,
        date.day,
        found.hour,
        found.minute,
        timezone,
      );
      break;
    }
  }

  if (activeRule === null) {
    return null;
  }

  // Find the earliest future trigger whose winning rule changes the polling interval
  let nextTransitionMs: number | null = null;
  let nextRule: CompiledPollScheduleRule | null = null;

  const hasDistinctInterval = rules.some((r) => r.intervalSec !== activeRule.intervalSec);
  if (hasDistinctInterval) {
    for (let d = 0; d <= MAX_SEARCH_DAYS; d += 1) {
      const date = shiftCalendarDate(nowParts.year, nowParts.month, nowParts.day, d);
      const minExclusive = d === 0 ? nowMinuteOfDay : -1;
      const triggers = listWinningTriggersOnDay(
        rules,
        date.month,
        date.day,
        date.dow,
        minExclusive,
      );

      for (const trigger of triggers) {
        if (trigger.rule.intervalSec !== activeRule.intervalSec) {
          const candidateMs = zonedWallClockToUtcMs(
            date.year,
            date.month,
            date.day,
            trigger.hour,
            trigger.minute,
            timezone,
          );
          if (candidateMs > nowMs) {
            nextTransitionMs = candidateMs;
            nextRule = trigger.rule;
            break;
          }
        }
      }

      if (nextTransitionMs !== null) {
        break;
      }
    }
  }

  return {
    activeRule,
    activeSinceMs,
    nextTransitionMs,
    nextRule,
  };
}

export function formatIntervalChinese(seconds: number): string {
  const safe = Math.max(1, Math.round(seconds));
  if (safe % 3600 === 0) {
    return `${safe / 3600} 小时`;
  }
  if (safe % 60 === 0) {
    return `${safe / 60} 分钟`;
  }
  if (safe >= 60) {
    const mins = Math.floor(safe / 60);
    const secs = safe % 60;
    return `${mins} 分 ${secs} 秒`;
  }
  return `${safe} 秒`;
}
