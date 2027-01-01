import path from 'node:path';
import { randomUUID } from 'node:crypto';
import express, { type Express } from 'express';
import compression from 'compression';
import cors from 'cors';
import helmet from 'helmet';
import { ROOT, type AppConfig } from './config.ts';
import { createLogger, requestContext, type Logger } from './logger.ts';
import createRouter from './src/api/routes/index.ts';
import MainController from './src/api/controllers/MainController.ts';
import errorHandler from './src/api/middlewares/errorHandler.ts';
import ApiError from './src/api/utils/ApiError.ts';
import { createUrlService, type UrlService } from './src/api/services/UrlShortenerService.ts';
import { createBlogService, type BlogService } from './src/api/services/BlogService.ts';
import { createGithubService, type GithubService } from './src/api/services/GithubService.ts';
import createUrlRateLimit from './src/api/middlewares/urlRateLimit.ts';
import { createCounter, type RateLimitCounter } from './rateLimitStore.ts';
import createAdmission from './src/api/middlewares/admission.ts';

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      requestId: string;
      dependencySignal: AbortSignal;
      logRoute?: string;
    }
    interface Locals {
      log: Logger;
    }
  }
}

export interface CreateAppOptions {
  config: AppConfig;
  log?: Logger;
  isReady?: () => boolean;
  urlService?: UrlService;
  githubService?: GithubService;
  blogService?: BlogService;
  rateLimitCounter?: RateLimitCounter;
}

/** No listen, dotenv or database connection side effects. */
export function createApp({
  config,
  log = createLogger(),
  isReady = () => false,
  urlService,
  githubService,
  blogService,
  rateLimitCounter,
}: CreateAppOptions): Express {
  const app = express();
  app.disable('x-powered-by');
  // Platform edge proxies (Heroku/Vercel) append the connecting peer at the right of XFF.
  // Trust only the socket hop, never earlier entries.
  app.set('trust proxy', config.rateLimitProxyMode === 'cidr' ? config.trustedProxyCidrs : 1);
  app.locals.log = log;
  app.use((req, res, next) => {
    req.requestId = randomUUID();
    res.setHeader('X-Request-ID', req.requestId);
    const controller = new AbortController();
    req.dependencySignal = controller.signal;
    const started = performance.now();
    res.on('close', () => {
      if (!res.writableEnded) controller.abort();
    });
    res.on('finish', () =>
      log({
        event: 'request',
        requestId: req.requestId,
        method: req.method,
        route: req.logRoute || (req.route ? `${req.baseUrl}${req.route.path}` : 'unmatched'),
        status: res.statusCode,
        durationMs: Math.round(performance.now() - started),
      }),
    );
    requestContext.run(req.requestId, next);
  });
  app.use(helmet());
  app.use(compression());
  // Health endpoints must remain reachable during draining and rate-limit incidents.
  app.get('/health/live', (_req, res) => res.json({ status: 'ok' }));
  app.get('/health/ready', (_req, res) => {
    const ready = isReady();
    res.status(ready ? 200 : 503).json({ status: ready ? 'ready' : 'not_ready' });
  });
  // Allowed browser clients need the admission response even when the router never runs.
  const githubCors = cors({
    methods: ['GET', 'HEAD'],
    origin: [...config.githubAllowedOrigins],
    exposedHeaders: ['Retry-After'],
  });
  app.use('/api/github', (req, res, next) => {
    if (req.method === 'GET' || req.method === 'HEAD') return githubCors(req, res, next);
    next();
  });
  const counter = rateLimitCounter || createCounter(config);
  if (!config.test) app.use(createUrlRateLimit({ config, counter }));
  // Authenticate before parsing; the dedicated credential cannot perform owner operations.
  app.post('/api/admission', ...createAdmission({ config, counter }));
  // Return retirement responses without parsing a legacy request body.
  app.use('/api/gemini', (req, res) => {
    req.logRoute = '/api/gemini/*';
    res.status(410).json({ error: 'Google Gemini API has been retired.' });
  });
  app.use(express.json({ limit: '100kb' }));
  app.use(express.urlencoded({ extended: false, limit: '100kb', parameterLimit: 100 }));
  app.use(
    '/blog-assets',
    (_req, res, next) => {
      // Public blog images are embedded by the separately hosted frontend.
      res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
      next();
    },
    express.static(path.join(ROOT, 'public/blog-assets'), { maxAge: '1h' }),
  );
  app.use(
    '/api',
    createRouter({
      ownerToken: config.ownerToken,
      blogService: blogService || createBlogService({ log }),
      urlService: urlService || createUrlService({ log }),
      githubService:
        githubService ||
        createGithubService({
          baseUrl: config.githubBase,
          timeoutMs: config.githubTimeoutMs,
          token: config.githubToken,
          counter,
          searchMaxPerMinute: config.githubSearchMaxPerMinute,
          repoMaxPerHour: config.githubRepoMaxPerHour,
          maxConcurrent: config.githubMaxConcurrent,
          cacheTtlMs: config.githubCacheTtlMs,
          log,
        }),
    }),
  );
  app.get('/', cors({ methods: ['GET', 'HEAD'] }), MainController.root);
  app.use((_req, _res, next) => next(new ApiError(404, 'NOT_FOUND', 'Not found')));
  app.use(errorHandler);
  return app;
}
