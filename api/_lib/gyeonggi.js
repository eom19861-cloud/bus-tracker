// Shared Gyeonggi arrival fetch helpers for serverless collectors

export function keyAttemptsFromEnv() {
  const key = (process.env.SERVICE_KEY || '').trim();
  if (!key) return [];
  const looksEncoded = key.includes('%');
  return looksEncoded
    ? [
        { mode: 'encoding-as-is', part: key },
        { mode: 'decoding-encoded', part: encodeURIComponent(key) },
      ]
    : [
        { mode: 'decoding-encoded', part: encodeURIComponent(key) },
        { mode: 'raw-as-is', part: key },
      ];
}

function authHeader(data) {
  return data?.OpenAPI_ServiceResponse?.cmmMsgHeader || null;
}

function isRateLimit(authErr) {
  const code = String(authErr?.returnReasonCode || '');
  const msg = String(authErr?.errMsg || authErr?.returnAuthMsg || '');
  return code === '22' || /LIMITED_NUMBER_OF_SERVICE_REQUESTS/i.test(msg);
}

function etaSeconds(item, which) {
  const sec = Number(item[`predictTimeSec${which}`]);
  if (Number.isFinite(sec) && sec >= 0) return sec;
  const min = Number(item[`predictTime${which}`]);
  if (Number.isFinite(min) && min >= 0) return min * 60;
  return null;
}

// remainSeatCnt1/2 는 "그 차량의 남은 좌석수"다. 값이 없거나 숫자가 아니면 null 로 둔다.
function seatCount(raw, which) {
  const value = raw[`remainSeatCnt${which}`];
  if (value == null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/**
 * 도착예정 API 항목 하나를 앱이 쓰는 형태로 바꾼다.
 * (테스트에서 좌석수 파싱을 확인할 수 있도록 내보낸다.)
 */
export function normalizeItem(raw) {
  return {
    routeId: String(raw.routeId ?? ''),
    routeName: raw.routeName || String(raw.routeId ?? ''),
    flag: raw.flag || null,
    etaSec1: etaSeconds(raw, 1),
    etaSec2: etaSeconds(raw, 2),
    plateNo1: raw.plateNo1 || null,
    plateNo2: raw.plateNo2 || null,
    remainSeat1: seatCount(raw, 1),
    remainSeat2: seatCount(raw, 2),
  };
}

async function fetchArrivalRaw(stationId, keyPart) {
  const url = `https://apis.data.go.kr/6410000/busarrivalservice/v2/getBusArrivalListv2`
    + `?serviceKey=${keyPart}`
    + `&stationId=${encodeURIComponent(stationId)}`
    + `&format=json`;
  const r = await fetch(url);
  const text = await r.text();
  let data;
  try { data = JSON.parse(text); }
  catch { return { error: 'JSON 아님', raw: text.slice(0, 500) }; }
  return { data };
}

export async function fetchStationArrivalsServer(stationId, routeIdSet = null) {
  const attempts = keyAttemptsFromEnv();
  if (!attempts.length) {
    return { arrivals: [], error: 'SERVICE_KEY 없음' };
  }

  let lastAuthError = null;
  let data = null;
  for (const attempt of attempts) {
    const result = await fetchArrivalRaw(stationId, attempt.part);
    if (result.error) return { arrivals: [], error: result.error };
    const authErr = authHeader(result.data);
    if (!authErr) {
      data = result.data;
      lastAuthError = null;
      break;
    }
    lastAuthError = authErr;
    if (isRateLimit(authErr)) break;
  }

  if (lastAuthError) {
    return {
      arrivals: [],
      error: lastAuthError.returnAuthMsg || lastAuthError.errMsg || 'API 인증 오류',
      rateLimited: isRateLimit(lastAuthError),
    };
  }

  const list = data?.response?.msgBody?.busArrivalList || [];
  const items = (Array.isArray(list) ? list : [list])
    .filter(Boolean)
    .map(normalizeItem)
    .filter((item) => !routeIdSet?.size || routeIdSet.has(item.routeId));

  return { arrivals: items };
}

// ── 퇴근 좌석수(출발 좌석) 수집용 ────────────────────────────────────────────
// 회사 정류장에서 버스가 문을 닫고 떠나는 순간의 잔여 좌석은 도착예정 API 로는 알 수 없다.
// (도착예정 API 는 "그 정류장에 오기 전" 차량의 좌석만 준다.)
// 그래서 버스위치정보 API 에서 그 차량이 회사 정류장 순번 이상에 있는 것을 보고 잔여 좌석을 읽는다.
//
// 호출량: 정류소 순번은 노선당 6시간 캐시, 위치는 60초 캐시(수집 주기 90초보다 짧다)라
// 차량이 회사 정류장을 지나는 몇 분 동안만 노선당 1회씩 조회된다.
const routeStationCache = new Map(); // routeId -> { at, byStationId }
const busLocationCache = new Map(); // routeId -> { at, buses }
const ROUTE_STATION_TTL_MS = 6 * 60 * 60 * 1000;
const BUS_LOCATION_TTL_MS = 60 * 1000;

async function requestJson(url) {
  const attempts = keyAttemptsFromEnv();
  if (!attempts.length) return { error: 'SERVICE_KEY 없음' };
  let lastAuthError = null;
  for (const attempt of attempts) {
    const r = await fetch(url(attempt.part));
    const text = await r.text();
    let data;
    try { data = JSON.parse(text); }
    catch { return { error: 'JSON 아님', raw: text.slice(0, 300) }; }
    const authErr = authHeader(data);
    if (!authErr) return { data };
    lastAuthError = authErr;
    if (isRateLimit(authErr)) break;
  }
  return {
    error: lastAuthError?.returnAuthMsg || lastAuthError?.errMsg || 'API 인증 오류',
    rateLimited: isRateLimit(lastAuthError),
  };
}

/**
 * 노선에서 정류장의 순번(stationSeq)을 찾는다.
 * @returns {Promise<number|null>}
 */
export async function fetchStationSeqOnRoute(routeId, stationId) {
  const key = String(routeId);
  const hit = routeStationCache.get(key);
  let byStationId = hit && Date.now() - hit.at < ROUTE_STATION_TTL_MS ? hit.byStationId : null;
  if (!byStationId) {
    const res = await requestJson((part) =>
      `https://apis.data.go.kr/6410000/busrouteservice/v2/getBusRouteStationListv2`
      + `?serviceKey=${part}&routeId=${encodeURIComponent(routeId)}&format=json`
    );
    if (res.error) return null;
    const list = res.data?.response?.msgBody?.busRouteStationList || [];
    byStationId = {};
    for (const s of (Array.isArray(list) ? list : [list])) {
      if (s?.stationId == null || s?.stationSeq == null) continue;
      byStationId[String(s.stationId)] = Number(s.stationSeq);
    }
    routeStationCache.set(key, { at: Date.now(), byStationId });
  }
  const seq = byStationId[String(stationId)];
  return Number.isFinite(seq) ? seq : null;
}

/**
 * 노선의 차량 위치 목록(차량번호·현재 정류소 순번·잔여 좌석).
 * @returns {Promise<{buses: Array<{plateNo: string, stationSeq: number|null, stationId: string|null, remainSeatCnt: number|null}>, error?: string}>}
 */
export async function fetchBusLocationsServer(routeId) {
  const key = String(routeId);
  const hit = busLocationCache.get(key);
  if (hit && Date.now() - hit.at < BUS_LOCATION_TTL_MS) return { buses: hit.buses, cached: true };

  const res = await requestJson((part) =>
    `https://apis.data.go.kr/6410000/buslocationservice/v2/getBusLocationListv2`
    + `?serviceKey=${part}&routeId=${encodeURIComponent(routeId)}&format=json`
  );
  if (res.error) return { buses: [], error: res.error, rateLimited: !!res.rateLimited };

  const list = res.data?.response?.msgBody?.busLocationList || [];
  const buses = (Array.isArray(list) ? list : [list]).filter(Boolean).map((b) => {
    const seq = Number(b.stationSeq);
    const seats = Number(b.remainSeatCnt);
    return {
      plateNo: b.plateNo ? String(b.plateNo) : null,
      stationSeq: Number.isFinite(seq) ? seq : null,
      stationId: b.stationId != null ? String(b.stationId) : null,
      remainSeatCnt: Number.isFinite(seats) && seats >= 0 ? seats : null,
    };
  });
  busLocationCache.set(key, { at: Date.now(), buses });
  return { buses };
}
