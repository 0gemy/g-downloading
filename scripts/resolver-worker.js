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

    const cacheKey = 'https://resolver.cache/' + encodeURIComponent(u.toString());
    try {
      const hit = await caches.default.match(new Request(cacheKey));
      if (hit) return hit;
    } catch (e) {}

    // Follow the page ourselves so the Set-Cookie of every hop is kept: the session TikTok hands
    // out on the redirect is what the media address needs. These cookies are the resolver's own
    // anonymous ones; nothing from the phone is ever forwarded here.
    const jar = new Map();
    const takeCookies = (res) => {
      try {
        const list = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
        for (const c of list) {
          const pair = c.split(';')[0];
          const eq = pair.indexOf('=');
          if (eq > 0) jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
        }
      } catch (e) {}
    };
    const cookieHeaderOf = () => (jar.size ? Array.from(jar.entries()).map(([k, v]) => k + '=' + v).join('; ') : null);

    let page = null;
    let current = u.toString();
    for (let hop = 0; hop < 6; hop++) {
      const cookie = cookieHeaderOf();
      let res;
      try {
        res = await fetch(current, {
          headers: {
            'user-agent': UA,
            'accept-language': 'ar,en;q=0.8',
            accept: 'text/html,*/*',
            ...(cookie ? { cookie } : {}),
          },
          redirect: 'manual',
        });
      } catch (e) {
        return json({ error: 'fetch failed' }, 502);
      }
      takeCookies(res);
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get('location');
        if (!loc) { page = res; break; }
        current = new URL(loc, current).toString();
        continue;
      }
      page = res;
      break;
    }
    if (!page) return json({ error: 'too many redirects' }, 502);
    const cookieHeader = cookieHeaderOf();

    const html = (await page.text()).slice(0, 3_000_000);
    const media = extractMedia(html, current);
    if (!media) return json({ error: 'no media found', status: page.status }, 404);

    let size = null;
    let mime = null;
    let mediaStatus = null;
    try {
      const head = await fetch(media, {
        method: 'HEAD',
        headers: {
          'user-agent': UA,
          referer: 'https://' + u.hostname + '/',
          ...(cookieHeader ? { cookie: cookieHeader } : {}),
        },
      });
      mediaStatus = head.status;
      if (head.ok) {
        size = Number(head.headers.get('content-length')) || null;
        mime = head.headers.get('content-type');
      }
    } catch (e) {}

    const tiktok = u.hostname.endsWith('tiktok.com');
    const payload = JSON.stringify({
      mediaUrl: media,
      size,
      mime,
      mediaStatus,
      source: u.hostname,
      cookies: tiktok ? cookieHeader : null,
      referer: 'https://' + u.hostname + '/',
    });
    try {
      await caches.default.put(
        new Request(cacheKey),
        new Response(payload, {
          headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'public, max-age=300' },
        })
      );
    } catch (e) {}
    return new Response(payload, {
      headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
    });
  },
};
