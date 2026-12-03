import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  kstHour,
  kstMinuteOfDay,
  kstDayOfWeek,
  collectionRoleAt,
  collectionWindowLabel,
  COLLECTION_WINDOWS,
} from './collection-window.mjs';

// KST 벽시계 문자열 → 타임스탬프
const kst = (hhmmss) => Date.parse(`2026-11-25T${hhmmss}+09:00`);

test('kstHour converts UTC to KST', () => {
  assert.equal(kstHour(Date.parse('2026-11-25T20:00:00Z')), 5); // KST 05:00
  assert.equal(kstHour(Date.parse('2026-11-25T07:00:00Z')), 16); // KST 16:00
  assert.equal(kstHour(Date.parse('2026-11-25T15:00:00Z')), 0); // KST 자정
});

test('kstMinuteOfDay counts minutes from KST midnight', () => {
  assert.equal(kstMinuteOfDay(kst('00:00:00')), 0);
  assert.equal(kstMinuteOfDay(kst('05:30:00')), 330);
  assert.equal(kstMinuteOfDay(kst('16:00:00')), 960);
  assert.equal(kstMinuteOfDay(kst('23:59:59')), 1439);
});

test('home window is 05:30 ~ 06:59 KST only', () => {
  assert.equal(collectionRoleAt(kst('05:00:00')), null);
  assert.equal(collectionRoleAt(kst('05:29:00')), null);
  assert.equal(collectionRoleAt(kst('05:29:59')), null);
  assert.equal(collectionRoleAt(kst('05:30:00')), 'home');
  assert.equal(collectionRoleAt(kst('06:30:00')), 'home');
  assert.equal(collectionRoleAt(kst('06:59:00')), 'home');
  assert.equal(collectionRoleAt(kst('06:59:59')), 'home');
  assert.equal(collectionRoleAt(kst('07:00:00')), null);
});

test('work window is 16:00 ~ 18:59 KST only', () => {
  assert.equal(collectionRoleAt(kst('15:59:00')), null);
  assert.equal(collectionRoleAt(kst('15:59:59')), null);
  assert.equal(collectionRoleAt(kst('16:00:00')), 'work');
  assert.equal(collectionRoleAt(kst('17:30:00')), 'work');
  assert.equal(collectionRoleAt(kst('18:00:00')), 'work');
  assert.equal(collectionRoleAt(kst('18:59:00')), 'work');
  assert.equal(collectionRoleAt(kst('18:59:59')), 'work');
  assert.equal(collectionRoleAt(kst('19:00:00')), null);
});

test('other hours are outside the collection windows', () => {
  for (const hhmm of [
    '00:00:00',
    '04:59:00',
    '07:01:00',
    '09:00:00',
    '12:00:00',
    '15:00:00',
    '19:01:00',
    '21:00:00',
    '23:59:00',
  ]) {
    assert.equal(collectionRoleAt(kst(hhmm)), null, hhmm);
  }
});

test('window labels describe the half-open ranges', () => {
  assert.deepEqual(COLLECTION_WINDOWS.map(collectionWindowLabel), [
    '05:30-07:00 KST home',
    '16:00-19:00 KST work',
  ]);
});

test('weekends are never collected', () => {
  // 2026-11-28 토, 2026-11-29 일
  const sat = (t) => Date.parse(`2026-11-28T${t}+09:00`);
  const sun = (t) => Date.parse(`2026-11-29T${t}+09:00`);
  assert.equal(kstDayOfWeek(sat('05:30:00')), 6);
  assert.equal(kstDayOfWeek(sun('16:00:00')), 0);
  for (const t of ['05:30:00', '06:30:00', '16:00:00', '18:00:00']) {
    assert.equal(collectionRoleAt(sat(t)), null, `sat ${t}`);
    assert.equal(collectionRoleAt(sun(t)), null, `sun ${t}`);
  }
  // 같은 시각의 평일은 수집한다.
  assert.equal(kstDayOfWeek(kst('05:30:00')), 3); // 2026-11-25 수
  assert.equal(collectionRoleAt(kst('05:30:00')), 'home');
});
