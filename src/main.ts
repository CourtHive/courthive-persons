// NestJS bootstrap for courthive-persons.
//
// Logger config matches CFS so combined log aggregation reads uniformly.
//
// CORS is deliberately NOT enabled — see the note above app.use(json(...)).

import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { json } from 'express';

import { AppModule } from './app.module';
import { loadEnv } from './config/env';

async function bootstrap() {
  const env = loadEnv();
  const app = await NestFactory.create(AppModule, { logger: ['fatal', 'error', 'warn', 'verbose', 'debug'] });

  // NO CORS. This used to be `enableCors({ origin: '*', … })`, which advertised
  // that any web page in the world could read this service — the one holding
  // birthDate, sex and national id for every canonical person. It was never
  // needed: a sweep of every browser-side app in the ecosystem (TMX,
  // courthive-public, the AMS console, epixodic, arena, CourtHive.com) finds
  // zero calls to this service. Every real consumer is a server-side process
  // (CFS, AMS, hiveid, rankings) or a node script, and none of those is subject
  // to CORS at all.
  //
  // Not calling enableCors means no Access-Control-Allow-Origin header is ever
  // sent, so a browser refuses to hand a cross-origin response to script. That
  // is the correct default for an internal service and costs the real callers
  // nothing.
  //
  // Since the C2 fix this is defence in depth rather than the control itself:
  // every route but /health requires an X-Service-Token, and a browser cannot
  // hold that secret safely — a page that had it would be leaking it. So if you
  // ever find yourself wanting CORS here, the question to answer first is why a
  // browser is talking to the person store directly, rather than through a
  // service that can keep a secret.
  //
  // If a genuine same-origin-impossible browser case ever appears, add an
  // EXPLICIT allowlist of origins. Do not restore the wildcard.
  app.use(json({ limit: '8mb' }));
  app.enableShutdownHooks();

  await app.listen(env.port, '0.0.0.0');
  Logger.verbose(`courthive-persons listening on ${await app.getUrl()}`);
  Logger.verbose(`NODE_ENV=${env.nodeEnv}`);

  // Say out loud which of the two auth states this process is in. `loadEnv`
  // has already refused to start on an UNSET token, so reaching the disabled
  // branch means an operator asked for it explicitly — but a service holding
  // birthDate for minors should never be open without saying so on every boot.
  if (env.serviceAuth.disabled) {
    Logger.warn(
      'SERVICE AUTH DISABLED (PERSONS_AUTH_DISABLED=true) — every route except /health is ' +
        'answering unauthenticated. Acceptable for local development only; on any shared host ' +
        'set PERSONS_SERVICE_TOKEN instead.',
    );
  } else {
    Logger.verbose('service auth enabled — X-Service-Token required on all routes except /health');
  }
}

bootstrap();
