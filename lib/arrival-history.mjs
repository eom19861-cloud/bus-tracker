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
//
// 좌석수(2026-12-02 추가)
// - `entry.arrivals` 배열은 손대지 않고, 시각별 좌석수를 보조 맵 `entry.seatDetails` 에 둔다.
//   형태: `seatDetails[타임스탬프] = { arrive, depart, plate }` (arrive = 도착 전 잔여 좌석,
//   depart = 정류장을 떠난 뒤(출발) 잔여 좌석). 값이 없는 쪽은 null.
// - 기록의 시각이 보정되면(arrivals[target] 이 새 시각으로 바뀌면) 그 좌석 정보도 새 시각으로 옮긴다.

export const HISTORY_KEEP_MS = 28 * 24 * 60 * 60 * 1000; // 4주 보관
// 같은 차량의 기록으로 보는 시간 폭. 한 차량이 회차를 돌아 다시 오는 시간(40분 이상)보다 짧게 둔다.
export const PLATE_MATCH_MS = 25 * 60 * 1000;
// 차량 번호가 없는 기록(예전 호출)이나 차량이 처음 밝혀진 기록을 같은 버스로 묶는 시간 폭.
// 5분 배차를 덮지 않도록 짧게 둔다.
const DEFAULT_REPLACE_WINDOW_MS = 2 * 60 * 1000;
const MAX_ARRIVALS = 800;
const MAX_PLATES = 200;
const TIME_EPS_MS = 1000; // 같은 타임스탬프로 보는 오차
const DEPART_MATCH_MS = 2 * 60 * 1000; // 출발 좌석을 붙일 기록을 찾는 시간 폭

function seatNumber(value) {
  if (value == null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

// 저장된 seatDetails 를 { [키]: {arrive, depart, plate} } 형태로 정리한다.
function normalizeSeatDetails(raw) {
  if (!raw || typeof raw !== 'object') return {};
  const out = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!value || typeof value !== 'object') continue;
    const arrive = seatNumber(value.arrive);
    const depart = seatNumber(value.depart);
    if (arrive == null && depart == null) continue;
    out[String(key)] = {
      arrive,
      depart,
      plate: value.plate ? String(value.plate) : '',
    };
  }
  return out;
}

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

  // 좌석 정보는 남아 있는 도착 기록에만 붙여 둔다(기록이 지워지면 좌석도 같이 지운다).
  const seatDetails = normalizeSeatDetails(entry.seatDetails);
  const keptSeats = {};
  for (const [key, detail] of Object.entries(seatDetails)) {
    const t = Number(key);
    if (!Number.isFinite(t) || t < cutoff) continue;
    if (!arrivals.some((x) => Math.abs(x - t) <= TIME_EPS_MS)) continue;
    keptSeats[String(t)] = detail;
  }
  entry.seatDetails = keptSeats;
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
 * @param {number} [obs.arriveSeats] 도착 전 잔여 좌석(도착예정 API remainSeatCnt)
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
    seatDetails: {},
  };
  entry.routeName = routeName || entry.routeName;
  entry.stationName = stationName || entry.stationName;

  const arrivals = toTimestampList(entry.arrivals);
  const plateArrivals =
    entry.plateArrivals && typeof entry.plateArrivals === 'object' ? { ...entry.plateArrivals } : {}
  const seatDetails = normalizeSeatDetails(entry.seatDetails);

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
  const prevT = target >= 0 ? arrivals[target] : null;
  if (target < 0) {
    arrivals.push(t);
    added = true;
  } else if (arrivals[target] !== t) {
    arrivals[target] = t;
    updated = true;
  }
  if (plate) plateArrivals[plate] = t;

  // 시각이 보정되면 그 시각에 붙어 있던 좌석 정보도 같이 옮긴다.
  if (prevT != null && prevT !== t) {
    const moved = seatDetails[String(prevT)];
    if (moved) {
      seatDetails[String(t)] = { ...moved, ...(seatDetails[String(t)] || {}) };
      delete seatDetails[String(prevT)];
    }
  }

  // 도착 전 잔여 좌석은 관측될 때마다 최신값으로 덮어쓴다(도착에 가까울수록 정확하다).
  const arriveSeats = seatNumber(obs.arriveSeats);
  const seatKey = String(t);
  const prevSeat = seatDetails[seatKey];
  if (arriveSeats != null || prevSeat) {
    seatDetails[seatKey] = {
      arrive: arriveSeats != null ? arriveSeats : (prevSeat?.arrive ?? null),
      depart: prevSeat?.depart ?? null,
      plate: plate || prevSeat?.plate || '',
    };
  }

  entry.arrivals = arrivals;
  entry.plateArrivals = plateArrivals;
  entry.seatDetails = seatDetails;
  store[key] = prune(entry, now);
  return { added, updated };
}

/**
 * 정류장을 떠나는 순간의 잔여 좌석(출발 좌석)을 그 도착 기록에 붙인다.
 * 대상 기록은 타임스탬프가 같은 칸이고, 없으면 차량 번호로 2분 안의 칸을 찾는다.
 * @param {object} store state.history
 * @param {{stationId: string, routeId: string, atMs: number, depart: number, arrive?: number|null, plate?: string, now?: number}} obs
 * @returns {{updated: boolean, atMs: number|null, arrive: number|null, depart: number|null}} 붙인 결과
 */
export function recordSeatDetail(store, obs = {}) {
  const { stationId, routeId } = obs;
  if (!store || !stationId || !routeId) return { updated: false, atMs: null, arrive: null, depart: null };

  const now = Number(obs.now) || Date.now();
  const depart = seatNumber(obs.depart);
  const arrive = seatNumber(obs.arrive);
  if (depart == null && arrive == null) return { updated: false, atMs: null, arrive: null, depart: null };

  const entry = store[historyKey(stationId, routeId)];
  if (!entry) return { updated: false, atMs: null, arrive: null, depart: null };

  const arrivals = toTimestampList(entry.arrivals);
  let atMs = Number(obs.atMs);
  if (!Number.isFinite(atMs) || !arrivals.some((x) => Math.abs(x - atMs) <= TIME_EPS_MS)) {
    const plate = obs.plate ? String(obs.plate) : '';
    const byPlate = plate ? Number(entry.plateArrivals?.[plate]) : NaN;
    let candidate = Number.isFinite(byPlate) ? byPlate : null;
    if (candidate == null) {
      candidate = arrivals
        .filter((x) => Math.abs(x - now) <= DEPART_MATCH_MS || (Number.isFinite(atMs) && Math.abs(x - atMs) <= DEPART_MATCH_MS))
        .sort((a, b) => Math.abs(a - (Number.isFinite(atMs) ? atMs : now)) - Math.abs(b - (Number.isFinite(atMs) ? atMs : now)))[0];
    }
    if (!Number.isFinite(candidate)) return { updated: false, atMs: null, arrive: null, depart: null };
    atMs = candidate;
  }

  const seatDetails = normalizeSeatDetails(entry.seatDetails);
  const key = String(atMs);
  const prev = seatDetails[key] || {};
  const next = {
    arrive: arrive != null ? arrive : (prev.arrive ?? null),
    depart: depart != null ? depart : (prev.depart ?? null),
    plate: (obs.plate ? String(obs.plate) : '') || prev.plate || '',
  };
  if (next.arrive == null && next.depart == null) return { updated: false, atMs, arrive: null, depart: null };
  seatDetails[key] = next;
  entry.seatDetails = seatDetails;
  store[historyKey(stationId, routeId)] = prune(entry, now);
  return { updated: true, atMs, arrive: next.arrive, depart: next.depart };
}
