import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';

function neonApiPlugin() {
  const attachMiddleware = (server: any) => {
    server.middlewares.use(async (req: any, res: any, next: any) => {
      if (!req.url?.startsWith('/api/')) return next();

      if (!req.query) {
        const parsed = new URL(req.url, 'http://localhost');
        req.query = Object.fromEntries(parsed.searchParams.entries());
      }

      let body = {};
      if (req.method === 'POST') {
        const buffers = [];
        for await (const chunk of req) buffers.push(chunk);
        const raw = Buffer.concat(buffers).toString('utf8');
        try { body = JSON.parse(raw); } catch {}
      }
      req.body = body;

      const customRes = res;
      customRes.status = (statusCode: number) => {
        res.statusCode = statusCode;
        return customRes;
      };
      customRes.json = (data: any) => {
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(data));
        return customRes;
      };
      customRes.send = (payload: any) => {
        if (!res.getHeader('Content-Type')) {
          res.setHeader(
            'Content-Type',
            typeof payload === 'string' && payload.trimStart().startsWith('{')
              ? 'application/json'
              : 'text/plain; charset=utf-8'
          );
        }
        res.end(typeof payload === 'string' ? payload : JSON.stringify(payload));
        return customRes;
      };

      if (typeof server.ssrLoadModule !== 'function') {
        return next();
      }

      try {
        if (req.url.startsWith('/api/auth')) {
          const { default: handler } = await server.ssrLoadModule('./api/auth.ts');
          return await handler(req, customRes);
        }
        if (req.url.startsWith('/api/student-auth')) {
          const { default: handler } = await server.ssrLoadModule('./api/student-auth.ts');
          return await handler(req, customRes);
        }
        if (req.url.startsWith('/api/instructor-auth')) {
          const { default: handler } = await server.ssrLoadModule('./api/instructor-auth.ts');
          return await handler(req, customRes);
        }
        if (req.url.startsWith('/api/data')) {
          const { default: handler } = await server.ssrLoadModule('./api/data.ts');
          return await handler(req, customRes);
        }
        if (req.url.startsWith('/api/mutate')) {
          const { default: handler } = await server.ssrLoadModule('./api/mutate.ts');
          return await handler(req, customRes);
        }
        if (req.url.startsWith('/api/drive')) {
          const { default: handler } = await server.ssrLoadModule('./api/drive.ts');
          return await handler(req, customRes);
        }
      } catch (err: any) {
        console.error('Neon dev API error:', err);
        return customRes.status(500).json({ error: err.message });
      }
      next();
    });
  };

  return {
    name: 'neon-api-dev-server',
    configureServer: attachMiddleware,
    configurePreviewServer: attachMiddleware,
  };
}

// https://vitejs.dev/config/
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '');

  // Expose server-side Neon & Drive env vars to Vite SSR API handlers in dev mode
  for (const [key, val] of Object.entries(env)) {
    if (val && process.env[key] === undefined) {
      process.env[key] = val;
    }
  }

  const neonAuthTarget =
    env.NEON_AUTH_BASE_URL ||
    env.VITE_NEON_AUTH_URL ||
    'https://ep-polished-paper-bi4u72sl.neonauth.c-5.ap-southeast-1.aws.neon.tech/neondb/auth';

  return {
    plugins: [react(), neonApiPlugin()],
    // The local .env currently stores the publishable key without VITE_.
    // Expose only that public key to the browser; never expose secret keys.
    define: {
      'import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY': JSON.stringify(
        env.VITE_SUPABASE_PUBLISHABLE_KEY || env.SUPABASE_PUBLISHABLE_KEY || ''
      ),
    },
    server: {
      port: 5173,
      host: true,
      proxy: {
        '/api/auth': {
          target: neonAuthTarget,
          changeOrigin: true,
          rewrite: (path) => path.replace(/^\/api\/auth/, ''),
          secure: true,
        },
      },
    },
  };
});

