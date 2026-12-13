import { describe, expect, it } from 'vitest';
import {
  compilePollSchedule,
  formatIntervalChinese,
  parseCronExpression,
  parsePollScheduleJson,
  resolvePollScheduleAt,
} from '../../src/pipeline/poll-schedule.js';

const USER_PERSONAL_SCHEDULE_JSON = JSON.stringify({
  '0 1 * * *': '60',
  '0 8 * * *': '30',
  '30 13 * * 1-5': '30',
  '30 13 * * 0,6': '10',
  '0 18 * * *': '5',
});

describe('poll-schedule (cron expression parser & dynamic schedule resolver)', () => {
  it('parses standard 5-field cron expressions including ranges, lists, steps, Sunday=0/7, and weekday aliases', () => {
    const weekday = parseCronExpression('30 13 * * 1-5');
    expect(weekday.minutes).toEqual([30]);
    expect(weekday.hours).toEqual([13]);
    expect(Array.from(weekday.dows).sort()).toEqual([1, 2, 3, 4, 5]);
    expect(weekday.dowWildcard).toBe(false);

    const weekend7 = parseCronExpression('30 13 * * 6-7');
    expect(Array.from(weekend7.dows).sort()).toEqual([0, 6]);

    const weekendAlias = parseCronExpression('30 13 * * SAT,SUN');
    expect(Array.from(weekendAlias.dows).sort()).toEqual([0, 6]);

    const weekendRangeAlias = parseCronExpression('30 13 * * sat-sun');
    expect(Array.from(weekendRangeAlias.dows).sort()).toEqual([0, 6]);

    const stepped = parseCronExpression('*/15 8-12/2 * * *');
    expect(stepped.minutes).toEqual([0, 15, 30, 45]);
    expect(stepped.hours).toEqual([8, 10, 12]);
  });

  it('rejects malformed cron expressions and invalid interval values with clear errors', () => {
    expect(() => parseCronExpression('30 13 * *')).toThrow(/5 fields/);
    expect(() => parseCronExpression('60 13 * * *')).toThrow(/out of range/);
    expect(() => parseCronExpression('0 24 * * *')).toThrow(/out of range/);
    expect(() => parseCronExpression('0 13 * * 5-2')).toThrow(/range start/);

    expect(() => parsePollScheduleJson('not-json', 'POLL_SCHEDULE')).toThrow(/invalid JSON/);
    expect(() => parsePollScheduleJson('[]', 'POLL_SCHEDULE')).toThrow(/JSON object/);
    expect(() => parsePollScheduleJson('{"0 1 * * *": "0"}', 'POLL_SCHEDULE')).toThrow(/> 0/);
    expect(() => parsePollScheduleJson('{"0 1 * * *": "abc"}', 'POLL_SCHEDULE')).toThrow(
      /expected minutes/,
    );
  });

  it('parses bare minutes, numeric minutes, and explicit s/m/h duration units', () => {
    const entries = parsePollScheduleJson(
      JSON.stringify({
        '0 1 * * *': '1h',
        '0 8 * * *': 30,
        '30 13 * * 0,6': '10m',
        '0 18 * * *': '300s',
      }),
      'POLL_SCHEDULE',
    );
    expect(entries).toEqual([
      { cron: '0 1 * * *', intervalSec: 3600 },
      { cron: '0 8 * * *', intervalSec: 1800 },
      { cron: '30 13 * * 0,6', intervalSec: 600 },
      { cron: '0 18 * * *', intervalSec: 300 },
    ]);
  });

  it('resolves the user personal schedule accurately across weekdays, weekends, and midnight rollover in Asia/Shanghai', () => {
    const rules = compilePollSchedule(
      parsePollScheduleJson(USER_PERSONAL_SCHEDULE_JSON, 'POLL_SCHEDULE'),
    );
    const tz = 'Asia/Shanghai';

    // Monday 2026-12-14 00:30 CST -> still in previous day's 18:00~01:00 evening slot (5 min), next transition 01:00 (60 min)
    const mon0030 = resolvePollScheduleAt(rules, Date.parse('2026-12-14T00:30:00+08:00'), tz);
    expect(mon0030?.activeRule.cron).toBe('0 18 * * *');
    expect(mon0030?.activeRule.intervalSec).toBe(300);
    expect(mon0030?.nextTransitionMs).toBe(Date.parse('2026-12-14T01:00:00+08:00'));
    expect(mon0030?.nextRule?.intervalSec).toBe(3600);

    // Monday 2026-12-14 01:00 CST -> 01:00~08:00 late night slot (60 min), next transition 08:00 (30 min)
    const mon0100 = resolvePollScheduleAt(rules, Date.parse('2026-12-14T01:00:00+08:00'), tz);
    expect(mon0100?.activeRule.cron).toBe('0 1 * * *');
    expect(mon0100?.activeRule.intervalSec).toBe(3600);
    expect(mon0100?.nextTransitionMs).toBe(Date.parse('2026-12-14T08:00:00+08:00'));

    // Monday 2026-12-14 10:00 CST -> 08:00~13:30 morning slot (30 min); weekday 13:30 is also 30 min so next interval change is 18:00 (5 min)
    const mon1000 = resolvePollScheduleAt(rules, Date.parse('2026-12-14T10:00:00+08:00'), tz);
    expect(mon1000?.activeRule.cron).toBe('0 8 * * *');
    expect(mon1000?.activeRule.intervalSec).toBe(1800);
    expect(mon1000?.nextTransitionMs).toBe(Date.parse('2026-12-14T18:00:00+08:00'));
    expect(mon1000?.nextRule?.intervalSec).toBe(300);

    // Monday 2026-12-14 14:00 CST -> weekday afternoon slot (30 min), next transition 18:00 (5 min)
    const mon1400 = resolvePollScheduleAt(rules, Date.parse('2026-12-14T14:00:00+08:00'), tz);
    expect(mon1400?.activeRule.cron).toBe('30 13 * * 1-5');
    expect(mon1400?.activeRule.intervalSec).toBe(1800);
    expect(mon1400?.nextTransitionMs).toBe(Date.parse('2026-12-14T18:00:00+08:00'));

    // Saturday 2026-12-12 13:20 CST -> morning slot (30 min), next transition is 13:30 weekend slot (10 min)!
    const sat1320 = resolvePollScheduleAt(rules, Date.parse('2026-12-12T13:20:00+08:00'), tz);
    expect(sat1320?.activeRule.cron).toBe('0 8 * * *');
    expect(sat1320?.activeRule.intervalSec).toBe(1800);
    expect(sat1320?.nextTransitionMs).toBe(Date.parse('2026-12-12T13:30:00+08:00'));
    expect(sat1320?.nextRule?.intervalSec).toBe(600);

    // Saturday 2026-12-12 14:00 CST -> weekend afternoon slot (10 min), next transition 18:00 (5 min)
    const sat1400 = resolvePollScheduleAt(rules, Date.parse('2026-12-12T14:00:00+08:00'), tz);
    expect(sat1400?.activeRule.cron).toBe('30 13 * * 0,6');
    expect(sat1400?.activeRule.intervalSec).toBe(600);
    expect(sat1400?.nextTransitionMs).toBe(Date.parse('2026-12-12T18:00:00+08:00'));

    // Sunday 2026-12-13 15:00 CST -> weekend afternoon slot (10 min)
    const sun1500 = resolvePollScheduleAt(rules, Date.parse('2026-12-13T15:00:00+08:00'), tz);
    expect(sun1500?.activeRule.cron).toBe('30 13 * * 0,6');
    expect(sun1500?.activeRule.intervalSec).toBe(600);

    // Sunday 2026-12-13 21:00 CST -> evening slot (5 min), next transition Monday 01:00 (60 min)
    const sun2100 = resolvePollScheduleAt(rules, Date.parse('2026-12-13T21:00:00+08:00'), tz);
    expect(sun2100?.activeRule.cron).toBe('0 18 * * *');
    expect(sun2100?.activeRule.intervalSec).toBe(300);
    expect(sun2100?.nextTransitionMs).toBe(Date.parse('2026-12-14T01:00:00+08:00'));
  });

  it('prefers more specific rules when two rules fire at the same minute', () => {
    const rules = compilePollSchedule(
      parsePollScheduleJson(
        JSON.stringify({
          '30 13 * * *': '30',
          '30 13 * * 0,6': '10',
        }),
        'POLL_SCHEDULE',
      ),
    );
    const sat1400 = resolvePollScheduleAt(
      rules,
      Date.parse('2026-12-12T14:00:00+08:00'),
      'Asia/Shanghai',
    );
    expect(sat1400?.activeRule.cron).toBe('30 13 * * 0,6');
    expect(sat1400?.activeRule.intervalSec).toBe(600);
  });

  it('formats intervals cleanly in Chinese', () => {
    expect(formatIntervalChinese(3600)).toBe('1 小时');
    expect(formatIntervalChinese(1800)).toBe('30 分钟');
    expect(formatIntervalChinese(120)).toBe('2 分钟');
    expect(formatIntervalChinese(90)).toBe('1 分 30 秒');
    expect(formatIntervalChinese(45)).toBe('45 秒');
  });
});
