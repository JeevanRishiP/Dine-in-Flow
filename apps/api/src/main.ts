import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import {
  FastifyAdapter,
  NestFastifyApplication,
} from '@nestjs/platform-fastify';
import { SwaggerModule, DocumentBuilder } from '@nestjs/swagger';
import { ZodValidationPipe } from 'nestjs-zod';
import pino from 'pino';
import { AppModule } from './app.module.js';
import { getConfig, resolveAllowedCorsOrigins, resolveTrustProxy, toFastifyTrustProxy } from './config/config.js';
import { getRedis } from './common/redis/redis.client.js';
import {
  buildRateLimitKey,
  evaluateRateLimit,
  resolveRateLimitRule,
} from './common/utils/rate-limit.utils.js';

const MAX_WEBHOOK_BYTES = 1_048_576; // 1 MiB cap for webhook raw payloads
const MAX_BODY_BYTES = 524_288; // 512 KiB default body limit
const MAX_PHOTO_UPLOAD_BYTES = 15_728_640; // 15 MiB limit reserved strictly for menu photo uploads

async function bootstrap(): Promise<void> {
  const config = getConfig();

  // Pino logger with centralized PII redaction
  // ARCH §4: "pino with request id; no PII"
  const logger = pino({
    level: config.NODE_ENV === 'production' ? 'info' : 'debug',
    redact: {
      paths: [
        'req.headers.authorization',
        'req.headers.cookie',
        'body.password',
        'body.otp',
        'body.token',
        'body.refreshToken',
        'body.phone',
        'body.email',
        'body.phone_e164',
      ],
      censor: '[REDACTED]',
    },
    serializers: {
      req(req: { id: string; method: string; url: string }) {
        return {
          id: req.id,
          method: req.method,
          url: req.url,
        };
      },
    },
  });

  const app = await NestFactory.create<NestFastifyApplication>(
    AppModule,
    new FastifyAdapter({
      logger: false, // We use pino directly below
      trustProxy: toFastifyTrustProxy(
        resolveTrustProxy(config.TRUST_PROXY, config.TRUST_PROXY_HOPS, config.NODE_ENV),
      ),
      bodyLimit: MAX_BODY_BYTES,
    }),
  );

  // Global validation pipe via nestjs-zod
  app.useGlobalPipes(new ZodValidationPipe());

  const allowedOrigins = resolveAllowedCorsOrigins(config);
  if (config.NODE_ENV === 'production' && allowedOrigins.length === 0) {
    throw new Error('ALLOWED_ORIGINS / ALLOWED_CORS_ORIGINS must be configured in production');
  }
  const corsOrigins = config.NODE_ENV === 'production' ? allowedOrigins : true;

  // CORS — explicit allowlist in production (unified with KDS WebSocket gateway)
  app.enableCors({
    origin: corsOrigins,
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Request-Id', 'Idempotency-Key', 'X-Org-Id'],
  });

  // Security headers + distributed Redis rate limiting + bounded rawBody webhook capture
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Fastify instance hooks
  const fastifyInstance = app.getHttpAdapter().getInstance() as any;

  // Elevate bodyLimit to 15 MiB strictly for menu photo upload routes
  fastifyInstance.addHook(
    'onRoute',
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Fastify routeOptions hook
    (routeOptions: any) => {
      const routeUrl = typeof routeOptions?.url === 'string' ? routeOptions.url : '';
      const methods = Array.isArray(routeOptions?.method) ? routeOptions.method : [routeOptions?.method];
      if (
        methods.includes('POST') &&
        routeUrl.includes('/console/menu/items/') &&
        routeUrl.endsWith('/photo')
      ) {
        routeOptions.bodyLimit = MAX_PHOTO_UPLOAD_BYTES;
      }
    },
  );

  fastifyInstance.addHook(
    'onSend',
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Fastify onSend signature
    (req: any, reply: any, payload: any, done: any) => {
      reply.header('X-Content-Type-Options', 'nosniff');
      reply.header('X-Frame-Options', 'DENY');
      reply.header('Referrer-Policy', 'no-referrer');
      reply.header('Permissions-Policy', 'camera=(self), microphone=(), geolocation=()');
      reply.header('X-DNS-Prefetch-Control', 'off');
      const reqUrl = typeof req?.url === 'string' ? req.url : '';
      if (!reqUrl.startsWith('/v1/docs')) {
        reply.header('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
      }
      if (config.NODE_ENV === 'production') {
        reply.header('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
      }
      done(null, payload);
    },
  );

  fastifyInstance.addHook(
    'onRequest',
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Fastify onRequest signature
    async (req: any, reply: any) => {
      // Seamlessly map /api/v1/* and /health to NestJS /v1/* routes
      if (typeof req.url === 'string') {
        if (req.url === '/health' || req.url.startsWith('/health?')) {
          req.url = req.url.replace('/health', '/v1/health');
          if (req.raw) req.raw.url = req.url;
        } else if (req.url.startsWith('/api/v1/')) {
          req.url = req.url.replace('/api/v1/', '/v1/');
          if (req.raw) req.raw.url = req.url;
        }
      }

      const url = typeof req.url === 'string' ? req.url : '';
      const method = typeof req.method === 'string' ? req.method : 'GET';
      const rule = resolveRateLimitRule(url, method);
      if (!rule) return;
      if (config.NODE_ENV !== 'production' && (config.DISABLE_RATE_LIMIT === 'true' || process.env['DISABLE_RATE_LIMIT'] === 'true')) return;

      const ip = String(req.ip || 'unknown');
      const authHeader = typeof req.headers?.authorization === 'string' ? req.headers.authorization : undefined;
      const cookieHeader = typeof req.headers?.cookie === 'string' ? req.headers.cookie : undefined;
      const key = buildRateLimitKey(rule, ip, authHeader, cookieHeader);

      const decision = await evaluateRateLimit({
        rule,
        key,
        getRedisFn: getRedis,
      });

      reply.header('X-RateLimit-Limit', String(decision.limit));
      reply.header('X-RateLimit-Remaining', String(decision.remaining));
      if (!decision.allowed) {
        reply.code(429).header('Content-Type', 'application/problem+json').send({
          title: 'Too many requests',
          status: 429,
          code: 'RATE_LIMITED',
          detail: 'Rate limit exceeded. Please slow down and try again shortly.',
        });
        return reply;
      }
    },
  );

  // OpenAPI — only in non-production
  if (config.OPENAPI_ENABLED || config.NODE_ENV !== 'production') {
    const swaggerConfig = new DocumentBuilder()
      .setTitle('DineFlow API')
      .setDescription('Multi-tenant restaurant dine-in ordering SaaS')
      .setVersion('1.0')
      .addBearerAuth()
      .build();
    const document = SwaggerModule.createDocument(app, swaggerConfig);
    SwaggerModule.setup('v1/docs', app, document);
    logger.info('[BOOT] OpenAPI docs available at /v1/docs');
  }

  // ── Raw body for webhook signature verification (bounded to MAX_WEBHOOK_BYTES) ──
  // Reference: AGENTS §2 rule 9, ARCH §11
  fastifyInstance.addHook(
    'preParsing',
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- raw Fastify hook signature
    (req: any, _reply: any, payload: any, done: any) => {
      if (typeof req.url === 'string' && (req.url.includes('/webhooks') || req.url.includes('/webhook'))) {
        const chunks: Buffer[] = [];
        let totalBytes = 0;
        payload.on('data', (chunk: Buffer) => {
          totalBytes += chunk.length;
          if (totalBytes <= MAX_WEBHOOK_BYTES) {
            chunks.push(chunk);
          }
        });
        payload.on('end', () => {
          if (totalBytes <= MAX_WEBHOOK_BYTES) {
            req.rawBody = Buffer.concat(chunks);
          }
        });
      }
      done(null, payload);
    },
  );

  // API versioning prefix
  app.setGlobalPrefix('v1', { exclude: ['healthz', 'readyz'] });

  // Graceful shutdown
  app.enableShutdownHooks();

  await app.listen(config.PORT, '0.0.0.0');
  logger.info({ port: config.PORT, env: config.NODE_ENV }, '[BOOT] DineFlow API started');
}

bootstrap().catch((err: unknown) => {
  console.error('[FATAL] Bootstrap failed', err);
  process.exit(1);
});

