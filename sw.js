/*
 * bus-tracker 서비스 워커
 *
 * 안드로이드 크롬의 "홈 화면에 추가"(PWA 설치) 조건을 채우기 위한 최소 워커입니다.
 * 실시간 버스 위치·도착 정보(/api/*)와 시간표가 캐시에 남아 낡는 일이 없도록
 * Cache API는 전혀 사용하지 않고, 모든 요청을 네트워크로 그대로 넘깁니다.
 */

self.addEventListener('install', () => {
  // 새 워커가 대기하지 않고 바로 활성화되도록 한다.
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      // 이전 버전이 남긴 캐시가 있으면 모두 지운다(캐시된 낡은 화면 방지).
      const keys = await caches.keys();
      await Promise.all(keys.map((key) => caches.delete(key)));
      await self.clients.claim();
    })()
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;

  // GET 이외(등록, 갱신 등)와 외부 CDN 요청은 워커가 관여하지 않는다.
  if (request.method !== 'GET') return;

  let url;
  try {
    url = new URL(request.url);
  } catch {
    return;
  }
  if (url.origin !== self.location.origin) return;

  // 같은 출처의 요청은 캐시 없이 항상 네트워크에서 받아온다.
  // (HTTP 캐시도 건너뛰어 실시간 데이터가 낡지 않게 한다.)
  event.respondWith(fetch(request, { cache: 'no-store' }));
});
