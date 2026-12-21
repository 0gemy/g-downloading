/**
 * G Downloading resolver - last resort only.
 *
 * The phone asks this Worker for a direct media URL when the phone's own request is refused.
 * Rules, in code and not only in the docs:
 *  - a public link is the only thing it accepts: the request must carry no Cookie, no
 *    Authorization, no token in the query, and the URL must be http(s) on a public host;
 *  - it answers with a media address, never with bytes: nothing is proxied;
 *  - it stores nothing: the only cache is the edge's short-lived one, keyed by the link;
 *  - it refuses anything that looks like a session or a private address (SSRF guard).
 *
 * Deploy: wrangler deploy scripts/resolver-worker.js --name gd-resolver
 */

const UA =
  'Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36';

const BLOCKED_HOSTS = [
  'localhost', '127.', '0.0.0.0', '10.', '192.168.', '169.254.', '::1', 'metadata.google.internal',
];

function isPrivate(host) {
  if (!host) return true;
  const h = host.toLowerCase();
  if (BLOCKED_HOSTS.some((b) => h === b || h.startsWith(b))) return true;
  const m = h.match(/^172\.(\d{1,3})\./);
  if (m && Number(m[1]) >= 16 && Number(m[1]) <= 31) return true;
  return false;
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

function extractMedia(html, pageUrl) {
  const pick = (re) => {
    const m = html.match(re);
    return m ? m[1].replace(/\\u002F/g, '/').replace(/\\\//g, '/') : null;
  };
  const meta = (prop) => {
    const re = new RegExp('<meta[^>]+(?:property|name)=["\']' + prop + '["\'][^>]+content=["\']([^"\']+)["\']', 'i');
    const alt = new RegExp('<meta[^>]+content=["\']([^"\']+)["\'][^>]+(?:property|name)=["\']' + prop + '["\']', 'i');
    return pick(re) || pick(alt);
  };
  const candidates = [
    meta('og:video:secure_url'),
    meta('og:video:url'),
    meta('og:video'),
    pick(/"playAddr":"([^"]+)"/),
    pick(/"contentUrl":"([^"]+)"/),
  ].filter(Boolean);
  for (const c of candidates) {
    try {
      const u = new URL(c, pageUrl);
      if (u.protocol === 'http:' || u.protocol === 'https:') return u.toString();
    } catch (e) {}
  }
  return null;
}

export default {
  async fetch(request) {
    // Never accept session material, from any header or any field.
    if (request.headers.get('cookie') || request.headers.get('authorization')) {
      return json({ error: 'session material is not accepted' }, 400);
    }
    if (request.method !== 'POST' && request.method !== 'GET') return json({ error: 'method' }, 405);

    let target = null;
    if (request.method === 'GET') {
      target = new URL(request.url).searchParams.get('url');
    } else {
      const body = await request.json().catch(() => null);
      if (body && typeof body.url === 'string') target = body.url;
      if (body && (body.cookies || body.headers || body.token)) {
        return json({ error: 'only a public link is accepted' }, 400);
      }
    }
    if (!target) return json({ error: 'url required' }, 400);

    let u;
    try {
      u = new URL(target);
    } catch (e) {
      return json({ error: 'bad url' }, 400);
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return json({ error: 'bad scheme' }, 400);
    if (isPrivate(u.hostname)) return json({ error: 'private host' }, 400);
    const q = u.search.toLowerCase();
    if (q.includes('token=') || q.includes('sessionid') || q.includes('auth=')) {
      return json({ error: 'looks session-bound' }, 400);
    }

    const cache = caches.default;
    const key = new Request('https://resolver.cache/' + encodeURIComponent(u.toString()), { method: 'GET' });
    const hit = await cache.match(key);
    if (hit) return hit;

    const page = await fetch(u.toString(), {
      headers: { 'user-agent': UA, 'accept-language': 'ar,en;q=0.8', accept: 'text/html,*/*' },
      redirect: 'follow',
    }).catch(() => null);
    if (!page) return json({ error: 'fetch failed' }, 502);

    const html = (await page.text()).slice(0, 3_000_000);
    const media = extractMedia(html, u.toString());
    if (!media) return json({ error: 'no media found', status: page.status }, 404);

    let size = null;
    let mime = null;
    const head = await fetch(media, { method: 'HEAD', headers: { 'user-agent': UA } }).catch(() => null);
    if (head && head.ok) {
      size = Number(head.headers.get('content-length')) || null;
      mime = head.headers.get('content-type');
    }

    const res = json({ mediaUrl: media, size, mime, source: u.hostname });
    const cached = new Response(res.body, {
      headers: { ...Object.fromEntries(res.headers), 'cache-control': 'public, max-age=300' },
    });
    await cache.put(key, cached.clone()).catch(() => {});
    return res;
  },
};
