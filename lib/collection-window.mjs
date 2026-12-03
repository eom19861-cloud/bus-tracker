// 수집 시간대(한국 시간) 정책.
// 집 정류장은 아침 출근 시간대에만, 회사 정류장은 저녁 퇴근 시간대에만 관측한다.
// 시간대 밖에서 크론이 불리면(지연·수동 실행 등) 정류장 조회 없이 바로 건너뛴다.

const KST_OFFSET_MS = 9 * 60 * 60 * 1000;

// startMinute / endMinute 는 KST 자정부터 센 분(0~1440). 끝 시각은 포함하지 않는다.
export const COLLECTION_WINDOWS = [
  { role: 'home', startMinute: 5 * 60 + 30, endMinute: 7 * 60 }, // 평일 05:30 ~ 06:59 KST
  { role: 'work', startMinute: 16 * 60, endMinute: 19 * 60 }, // 평일 16:00 ~ 18:59 KST
];

/** 지금의 한국 시각 시(0~23). */
export function kstHour(now = Date.now()) {
  return new Date(now + KST_OFFSET_MS).getUTCHours();
}

/** 지금의 한국 시각 분(0~1439, 자정부터). */
export function kstMinuteOfDay(now = Date.now()) {
  const d = new Date(now + KST_OFFSET_MS);
  return d.getUTCHours() * 60 + d.getUTCMinutes();
}

/** 지금의 한국 요일(0=일 … 6=토). */
export function kstDayOfWeek(now = Date.now()) {
  return new Date(now + KST_OFFSET_MS).getUTCDay();
}

/** 평일(월~금)인지. 수집은 평일 출퇴근만 한다. */
export function isWeekdayKst(now = Date.now()) {
  const dow = kstDayOfWeek(now);
  return dow !== 0 && dow !== 6;
}

function hhmm(minute) {
  const h = String(Math.floor(minute / 60)).padStart(2, '0');
  const m = String(minute % 60).padStart(2, '0');
  return `${h}:${m}`;
}

/** 창 하나를 응답·화면에 쓰는 표기로. 예: '05:30-07:00 KST home' */
export function collectionWindowLabel(window) {
  return `${hhmm(window.startMinute)}-${hhmm(window.endMinute)} KST ${window.role}`;
}

/** 지금 수집해야 할 정류장 role('home' | 'work'). 평일 수집 시간대 밖(주말 포함)이면 null. */
export function collectionRoleAt(now = Date.now()) {
  if (!isWeekdayKst(now)) return null;
  const minute = kstMinuteOfDay(now);
  const window = COLLECTION_WINDOWS.find((w) => minute >= w.startMinute && minute < w.endMinute);
  return window ? window.role : null;
}
