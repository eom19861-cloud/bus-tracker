// 도착 기록(history)에 관측을 쌓는 순수 로직.
//
// 왜 차량 번호(plate)로 나누나
// - 예전 `recordArrival` 은 시각만 보고 8분 안의 기록을 "같은 버스의 예상 시각 수정"으로 덮어썼다.
//   배차가 5분이면 앞차의 기록이 뒷차의 예상 시각으로 바뀌고, 앞차의 실제 도착 시각은 사라졌다.
//   (2026-12-02 06:01 솔빛마을 M4108 탑승 관측이 05:52:50 기록을 덮어써 서버에 남지 않은 사고)
// - 이제 같은 차량 번호의 최근 기록(PLATE_MATCH_MS 안)만 그 차량의 시각으로 갱신하고,
//   처음 보는 차량은 다른 차량의 기록을 건드리지 않고 새 칸으로 넣는다.
//
// 배열 형식은 그대로 둔다.
// - `entry.arrivals` 는 타임스탬프(ms) 숫자 배열이다. 앱(api/history.js, past-timetable.js)이
//   이 형식을 그대로 읽으므로 유지하고, 차량별 최근 시각은 보조 맵 `entry.plateArrivals` 에 둔다.

export const HISTORY_KEEP_MS = 28 * 24 * 60 * 60 * 1000; // 4주 보관
// 같은 차량의 기록으로 보는 시간 폭. 한 차량이 회차를 돌아 다시 오는 시간(40분 이상)보다 짧게 둔다.
export const PLATE_MATCH_MS = 25 * 60 * 1000;
// 차량 번호가 없는 기록(예전 호출)이나 차량이 처음 밝혀진 기록을 같은 버스로 묶는 시간 폭.
// 5분 배차를 덮지 않도록 짧게 둔다.
const DEFAULT_REPLACE_WINDOW_MS = 2 * 60 * 1000;
const MAX_ARRIVALS = 800;
const MAX_PLATES = 200;
const TIME_EPS_MS = 1000; // 같은 타임스탬프로 보는 오차

export function historyKey(stationId, routeId) {
  return `${stationId}|${routeId}`;
}

function toTimestampList(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.map(Number).filter((x) => Number.isFinite(x));
}

// 오래된 기록과 차량별 보조 맵을 정리해 state 크기를 관리한다.
function prune(entry, now) {
  const cutoff = now - HISTORY_KEEP_MS;
  let arrivals = toTimestampList(entry.arrivals).filter((x) => x >= cutoff).sort((a, b) => a - b);
  if (arrivals.length > MAX_ARRIVALS) arrivals = arrivals.slice(-MAX_ARRIVALS);
  entry.arrivals = arrivals;

  const raw = entry.plateArrivals && typeof entry.plateArrivals === 'object' ? entry.plateArrivals : {};
  let pairs = Object.entries(raw)
    .map(([plate, t]) => [String(plate), Number(t)])
    .filter(([plate, t]) => plate && Number.isFinite(t) && t >= cutoff)
    // 남아 있는 기록을 가리키는 항목만 유지한다.
    .filter(([, t]) => arrivals.some((x) => Math.abs(x - t) <= TIME_EPS_MS));
  if (pairs.length > MAX_PLATES) {
    pairs = pairs.sort((a, b) => b[1] - a[1]).slice(0, MAX_PLATES);
  }
  entry.plateArrivals = Object.fromEntries(pairs);
  return entry;
}

/**
 * 버스 도착 관측을 history 에 기록한다.
 * @param {object} store state.history (키: `정류장|노선`)
 * @param {object} obs
 * @param {string} obs.stationId
 * @param {string} obs.routeId
 * @param {string} [obs.routeName]
 * @param {string} [obs.stationName]
 * @param {number} obs.atMs 관측한 도착 예정 시각(ms)
 * @param {string} [obs.plate] 차량 번호
 * @param {number} [obs.replaceWindowMs] 차량 번호가 없을 때 같은 버스로 볼 시간 폭
 * @param {number} [obs.now] 테스트용 현재 시각
 * @returns {{added: boolean, updated: boolean}} 새 칸이 추가됐는지 / 같은 차량의 시각이 갱신됐는지
 */
export function recordArrival(store, obs = {}) {
  const { stationId, routeId, routeName, stationName } = obs;
  if (!stationId || !routeId) return { added: false, updated: false };

  const now = Number(obs.now) || Date.now();
  const t = Number(obs.atMs) || now;
  const plate = obs.plate ? String(obs.plate) : '';
  const replaceWindowMs =
    Number(obs.replaceWindowMs) > 0 ? Number(obs.replaceWindowMs) : DEFAULT_REPLACE_WINDOW_MS;

  const key = historyKey(stationId, routeId);
  const entry = store[key] || {
    stationId: String(stationId),
    routeId: String(routeId),
    routeName: routeName || String(routeId),
    stationName: stationName || '',
    arrivals: [],
    plateArrivals: {},
  };
  entry.routeName = routeName || entry.routeName;
  entry.stationName = stationName || entry.stationName;

  const arrivals = toTimestampList(entry.arrivals);
  const plateArrivals =
    entry.plateArrivals && typeof entry.plateArrivals === 'object' ? { ...entry.plateArrivals } : {};

  const claimed = Object.values(plateArrivals)
    .map(Number)
    .filter((v) => Number.isFinite(v) && v >= now - PLATE_MATCH_MS);
  const isClaimed = (ts) => claimed.some((c) => Math.abs(c - ts) <= TIME_EPS_MS);

  let target = -1;
  if (plate) {
    // 1) 같은 차량의 최근 기록이 있으면 그 기록만 갱신한다.
    const prev = Number(plateArrivals[plate]);
    if (Number.isFinite(prev) && prev >= now - PLATE_MATCH_MS) {
      target = arrivals.findIndex((x) => Math.abs(x - prev) <= TIME_EPS_MS);
    }
    // 2) 처음 보는 차량은, 아직 차량이 밝혀지지 않은 기록이 짧은 창 안에 있을 때만 그 기록으로 본다.
    //    다른 차량이 차지한 기록은 덮어쓰지 않는다.
    if (target < 0) {
      target = arrivals.findIndex((x) => Math.abs(x - t) < replaceWindowMs && !isClaimed(x));
    }
  } else {
    // 차량 번호 없는 호출(예전 경로)은 짧은 창 안의 기록을 같은 버스로 본다.
    target = arrivals.findIndex((x) => Math.abs(x - t) < replaceWindowMs);
  }

  let added = false;
  let updated = false;
  if (target < 0) {
    arrivals.push(t);
    added = true;
  } else if (arrivals[target] !== t) {
    arrivals[target] = t;
    updated = true;
  }
  if (plate) plateArrivals[plate] = t;

  entry.arrivals = arrivals;
  entry.plateArrivals = plateArrivals;
  store[key] = prune(entry, now);
  return { added, updated };
}
