import express, { Express, NextFunction, Request, Response } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { rateLimit } from 'express-rate-limit';
import path from 'path';
import { apiRouter } from './routes/api';
import { AppConfig, loadConfig } from './config';
import { callDetectAnomaly } from './grpc/client';
import { createPoolFromEnv, PgMonitorRepository } from './monitor/repository';
import { createMonitorService, MonitorService } from './monitor/service';

export const BODY_LIMIT = '256kb';

export interface AppDeps {
  /** Monitor service; null when no database is configured. Built from env if omitted. */
  monitor?: MonitorService | null;
}

function defaultMonitor(config: AppConfig): MonitorService | null {
  const pool = createPoolFromEnv();
  if (!pool) return null;
  return createMonitorService({
    repo: new PgMonitorRepository(pool),
    detect: callDetectAnomaly,
    params: {
      minMeasurements: config.monitorMinMeasurements,
      zThreshold: config.monitorZThreshold,
      baselineDays: config.monitorBaselineDays,
      maxNetworks: config.monitorMaxNetworks,
    },
    cacheTtlMs: config.monitorCacheTtlMs,
  });
}

export function createApp(overrides: Partial<AppConfig> = {}, deps: AppDeps = {}): Express {
  const config: AppConfig = { ...loadConfig(), ...overrides };
  const app = express();
  app.locals.config = config;
  app.locals.monitor = deps.monitor === undefined ? defaultMonitor(config) : deps.monitor;

  // Security headers. The dashboard loads its fonts from Google Fonts and sets
  // a few initial widths via style attributes; everything else is same-origin.
  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          'style-src': ["'self'", 'https://fonts.googleapis.com'],
          'style-src-attr': ["'unsafe-inline'"],
          'font-src': ["'self'", 'https://fonts.gstatic.com'],
          // Served over plain HTTP in development and behind proxies.
          'upgrade-insecure-requests': null,
        },
      },
    })
  );

  // Cross-origin access only for explicitly configured origins.
  app.use(
    cors({
      origin: config.corsAllowedOrigins.length > 0 ? config.corsAllowedOrigins : false,
      methods: ['GET', 'POST'],
    })
  );

  app.use(express.json({ limit: BODY_LIMIT }));
  app.use(express.urlencoded({ extended: false, limit: BODY_LIMIT }));

  // Static files for web UI dashboard
  const publicDir = path.resolve(__dirname, '../public');
  app.use(express.static(publicDir));

  // REST API Routes (rate limited per client IP)
  app.use(
    '/api',
    rateLimit({
      windowMs: config.rateLimitWindowMs,
      limit: config.rateLimitMax,
      standardHeaders: 'draft-8',
      legacyHeaders: false,
      message: { success: false, error: 'Too many requests, please try again later.' },
    }),
    apiRouter
  );

  // Root fallback serves dashboard index.html if exists
  app.get('/', (_req, res) => {
    res.sendFile(path.join(publicDir, 'index.html'));
  });

  app.use(errorHandler);

  return app;
}

/**
 * Final error handler: JSON responses only, never stack traces or internal
 * messages. Client errors keep their status; anything else becomes a 500 and
 * is logged server-side.
 */
function errorHandler(err: any, _req: Request, res: Response, next: NextFunction) {
  if (res.headersSent) return next(err);

  const status: number =
    Number.isInteger(err?.status) && err.status >= 400 && err.status < 500 ? err.status : 500;

  let message: string;
  if (err?.type === 'entity.parse.failed') {
    message = 'Malformed JSON body.';
  } else if (status === 413) {
    message = `Request body too large (limit ${BODY_LIMIT}).`;
  } else if (status < 500) {
    message = 'Bad request.';
  } else {
    console.error('[gateway] Unhandled error:', err);
    message = 'Internal server error.';
  }

  res.status(status).json({ success: false, error: message });
}
