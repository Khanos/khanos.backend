import express from 'express';
import { loadConfig } from './config.ts';
import { createLogger } from './logger.ts';
import { createVercelApp } from './vercelRuntime.ts';

const log = createLogger();
const { app: runtimeApp, shutdown } = createVercelApp({ config: loadConfig(), log });

process.once('SIGTERM', () => {
  void shutdown().catch(() => {});
});

const app = express();
app.disable('x-powered-by');
app.use(runtimeApp);

export default app;
