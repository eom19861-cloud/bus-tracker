// 자동 수집 저장(put) 간격 정책.
//
// Vercel Blob Hobby 는 Advanced Operations 월 2,000건이고, 이 저장소는 안전 상한을 1,500건으로 둔다.
// 그래서 수집기 저장은 기본 5분 쿨타임을 지키되, "확정 시점"처럼 놓치면 다시 만들 수 없는 관측은
// 쿨타임을 건너뛰고 바로 저장한다.
//
// 놓치면 안 되는 관측(bypassMinInterval)
// - justLocked: 이번 관측에서 eta <= 90초로 확정된 순간. 버스가 지나간 뒤에는 그 시각을 다시 못 본다.
// - added: 새 버스가 기록에 추가된 순간.
//
// 2026-12-02 06:01 사고: 05:52:50 에 저장한 뒤 5분 쿨타임이 걸린 사이 버스가 90초 안으로 들어와
// 확정됐지만 저장이 `too-soon` 으로 건너뛰어졌고, 다음 관측에서는 버스가 이미 지나가 기록이 사라졌다.
export const DEFAULT_MIN_WRITE_INTERVAL_MS = 5 * 60 * 1000;

/** 이번 저장에 적용할 최소 간격(ms). 0이면 쿨타임 없음. */
export function writeIntervalMs({
  auto = false,
  force = false,
  bypassMinInterval = false,
  minIntervalMs,
} = {}) {
  if (!auto || force) return 0;
  if (bypassMinInterval) return 0;
  const n = Number(minIntervalMs);
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_MIN_WRITE_INTERVAL_MS;
}

/**
 * 자동 저장을 지금 해도 되는지 판단한다.
 * @returns {{allowed: boolean, reason?: string, minIntervalMs: number}}
 */
export function gateAutoWrite({
  now = Date.now(),
  lastAutoWriteAt = 0,
  auto = false,
  force = false,
  bypassMinInterval = false,
  minIntervalMs,
} = {}) {
  const interval = writeIntervalMs({ auto, force, bypassMinInterval, minIntervalMs });
  const last = Number(lastAutoWriteAt) || 0;
  if (interval > 0 && last && now - last < interval) {
    return { allowed: false, reason: 'too-soon', minIntervalMs: interval };
  }
  return { allowed: true, minIntervalMs: interval };
}
