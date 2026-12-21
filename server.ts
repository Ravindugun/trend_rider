import 'dotenv/config';
import express from 'express';
import fs from 'fs';
import path from 'path';
import { BotEngine } from './server/botEngine';
import { createApiRouter } from './server/routes';

const PORT = Number(process.env.PORT) || 3000;
const isProd = process.env.NODE_ENV === 'production';

async function bootstrap(): Promise<void> {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '256kb' }));

  const engine = new BotEngine();
  engine.startLoop();

  // Mount backend API routes — keys remain strictly inside Node.js process.env
  app.use('/api', createApiRouter(engine));

  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    if (fs.existsSync(distDir)) {
      app.use(express.static(distDir));
      app.get('*', (_req, res) => {
        res.sendFile(path.resolve(distDir, 'index.html'));
      });
    }
  }

  const server = app.listen(PORT, '0.0.0.0', () => {
    console.log(`[Trend Rider] Server running on http://localhost:${PORT} (env=${process.env.BYBIT_ENV ?? 'demo'})`);
  });

  const shutdown = () => {
    engine.stopLoop();
    server.close(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

bootstrap().catch((err) => {
  console.error('[Trend Rider] Fatal startup error:', err);
  process.exit(1);
});
