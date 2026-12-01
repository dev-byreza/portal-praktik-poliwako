function getNeonAuthConfig(): { baseUrl: string; host: string } {
  const baseUrl = (
    process.env.NEON_AUTH_BASE_URL ||
    process.env.VITE_NEON_AUTH_URL ||
    ''
  ).replace(/\/+$/, '');
  if (!baseUrl) {
    throw new Error('NEON_AUTH_BASE_URL environment variable is not configured.');
  }
  return {
    baseUrl,
    host: new URL(baseUrl).host,
  };
}

export default async function handler(req: any, res: any) {
  // CORS & Methods
  res.setHeader('Access-Control-Allow-Origin', req.headers.origin || '*');
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, Cookie');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  try {
    const { baseUrl: neonAuthBase, host: neonAuthHost } = getNeonAuthConfig();

    // Extract subpath and all query parameters
    let subpath = '';
    const parsedUrl = new URL(req.url || '', 'http://localhost');
    if (req.query?.__subpath) {
      subpath = '/' + (Array.isArray(req.query.__subpath) ? req.query.__subpath.join('/') : req.query.__subpath);
    } else {
      subpath = parsedUrl.pathname.replace(/^\/api\/auth/, '');
    }

    parsedUrl.searchParams.delete('__subpath');
    const remainingQuery = parsedUrl.searchParams.toString();
    if (remainingQuery) {
      subpath += (subpath.includes('?') ? '&' : '?') + remainingQuery;
    }

    const targetUrl = `${neonAuthBase}${subpath}`;

    // Prepare headers
    const forwardHeaders: Record<string, string> = {};
    for (const [key, value] of Object.entries(req.headers || {})) {
      if (!value) continue;
      const lower = key.toLowerCase();
      if (lower === 'host' || lower === 'x-forwarded-host') {
        forwardHeaders[lower] = neonAuthHost;
      } else if (lower !== 'content-length') {
        forwardHeaders[lower] = String(value);
      }
    }
    forwardHeaders['host'] = neonAuthHost;
    forwardHeaders['x-forwarded-host'] = neonAuthHost;

    // Prepare body
    let body: any = undefined;
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      if (typeof req.body === 'string') {
        body = req.body;
      } else if (req.body && typeof req.body === 'object') {
        body = JSON.stringify(req.body);
      }
    }

    const neonRes = await fetch(targetUrl, {
      method: req.method,
      headers: forwardHeaders,
      body,
      redirect: 'manual',
    });

    res.statusCode = neonRes.status;

    // Forward response headers
    neonRes.headers.forEach((val, key) => {
      const lower = key.toLowerCase();
      if (lower !== 'set-cookie' && lower !== 'transfer-encoding') {
        res.setHeader(key, val);
      }
    });

    const setCookies = typeof (neonRes.headers as any).getSetCookie === 'function'
      ? (neonRes.headers as any).getSetCookie()
      : neonRes.headers.get('set-cookie') ? [neonRes.headers.get('set-cookie')!] : [];

    if (setCookies.length > 0) {
      const cleanCookies = setCookies.map((c: string) =>
        c.replace(/Domain=[^;]+;?\s*/gi, '')
      );
      res.setHeader('Set-Cookie', cleanCookies);
    }

    const data = await neonRes.arrayBuffer();
    return res.end(Buffer.from(data));
  } catch (err: any) {
    console.error('Neon Auth proxy error:', err);
    return res.status(502).json({ error: 'Auth proxy failed: ' + err.message });
  }
}
