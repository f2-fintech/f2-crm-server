import * as dns from 'dns';
try {
  dns.setServers(['8.8.8.8', '1.1.1.1', '8.8.4.4']);
} catch (e) {
  // Ignore in case of restricted environment
}

import { ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { SwaggerModule, DocumentBuilder } from '@nestjs/swagger';
import helmet from 'helmet';
import compression from 'compression';
import cookieParser from 'cookie-parser';
import express from 'express';
import { join } from 'path';

import { AppModule } from './app.module';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);

  // Serve static public folder (Login Page)
  app.use(express.static(join(__dirname, '..', 'public')));

  // Global Prefix
  app.setGlobalPrefix('api');

  // Security Middleware
  const httpServer = app.getHttpAdapter().getInstance();
  if (typeof httpServer?.set === 'function') {
    httpServer.set('trust proxy', 1);
  }
  if (typeof httpServer?.disable === 'function') {
    httpServer.disable('x-powered-by');
  }
  app.use(helmet({ contentSecurityPolicy: false }));
  app.use(compression());
  app.use(cookieParser());

  // Increase payload size for large Excel pastes
  app.use(express.json({ limit: '50mb' }));
  app.use(express.urlencoded({ limit: '50mb', extended: true }));

  // Strict CORS Allowlist for Browser Requests
  const defaultAllowedOrigins = [
    'https://f2crm.netlify.app',
    'https://crm.f2fintech.in',
    'http://localhost:3000',
    'http://localhost:3001',
    'http://127.0.0.1:3000',
    'http://127.0.0.1:3001',
  ];
  const envOrigins = [
    ...(process.env.CORS_ORIGINS || '').split(','),
    process.env.FRONTEND_PUBLIC_URL || '',
    process.env.FRONTEND_URL || '',
  ]
    .map((o) => o.trim().replace(/\/+$/, ''))
    .filter(Boolean);
  const allowedOriginSet = new Set([...defaultAllowedOrigins, ...envOrigins]);

  app.enableCors({
    origin: (origin, callback) => {
      if (!origin) return callback(null, true);
      const cleanOrigin = origin.trim().replace(/\/+$/, '');
      if (allowedOriginSet.has(cleanOrigin)) {
        return callback(null, true);
      }
      return callback(new Error(`Origin ${cleanOrigin} not allowed by CORS`), false);
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: [
      'Content-Type',
      'Authorization',
      'Accept',
      'Origin',
      'X-Requested-With',
      'x-webhook-secret',
      'x-hub-signature-256',
    ],
  });

  // Global Validation
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      transform: true,
      forbidNonWhitelisted: true,
      stopAtFirstError: true,
    }),
  );

  // Swagger Documentation Setup (disabled in production unless explicitly enabled)
  const swaggerEnabled =
    process.env.NODE_ENV !== 'production' ||
    process.env.ENABLE_SWAGGER === 'true';
  if (swaggerEnabled) {
    const config = new DocumentBuilder()
      .setTitle('CRM API')
      .setDescription('Enterprise CRM Backend API with Role-Based Access Control')
      .setVersion('1.0.0')
      .addBearerAuth()
      .build();

    const document = SwaggerModule.createDocument(app, config);
    SwaggerModule.setup('api/docs', app, document);
  }

  app.enableShutdownHooks();

  const port = process.env.PORT || 5000;
  await app.listen(port);

  console.log(`🚀 Server Running on : http://localhost:${port}/api`);
  console.log(`🔑 Login Portal at    : http://localhost:${port}/login.html`);
  if (swaggerEnabled) {
    console.log(`📚 Swagger Docs at   : http://localhost:${port}/api/docs`);
  }
}

// Bootstrap application
bootstrap();
