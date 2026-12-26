import { loadConfig } from '../config.ts';
import { createLogger } from '../logger.ts';
import { createVercelApp } from '../vercelRuntime.ts';

const log = createLogger();
const { app, shutdown } = createVercelApp({ config: loadConfig(), log });

process.once('SIGTERM', () => {
  void shutdown().catch(() => {});
});

export default app;
