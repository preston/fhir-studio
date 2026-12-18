import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import express from 'express';
import type { Server } from 'node:http';
import { createHostingRouter, hostingErrorHandler } from '../src/hosted/routes.js';
import { getPrisma, disconnectPrisma } from '../src/db/prisma.js';

const savedEnv = { ...process.env };
let server: Server;
let origin: string;
let root: string;
const userId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

before(async () => {
  root = await mkdtemp(join(tmpdir(), 'fhir-studio-github-setup-'));
  const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  Object.assign(process.env, {
    FHIR_STUDIO_SERVER_DATABASE_URL: 'postgresql://unused:unused@127.0.0.1:1/unused',
    FHIR_STUDIO_HOSTING_ENABLED: 'true',
    FHIR_STUDIO_HOSTING_DOMAIN: 'user.studio.test',
    FHIR_STUDIO_HOSTING_ROOT: root,
    FHIR_STUDIO_HOSTING_STUDIO_ORIGIN: 'https://studio.test',
    FHIR_STUDIO_HOSTING_ANALYTICS_KEY: Buffer.alloc(32, 7).toString('base64'),
    FHIR_STUDIO_HOSTING_ENCRYPTION_KEY: Buffer.alloc(32, 8).toString('base64'),
    FHIR_STUDIO_HOSTING_GITHUB_APP_ID: '1',
    FHIR_STUDIO_HOSTING_GITHUB_CLIENT_ID: 'client',
    FHIR_STUDIO_HOSTING_GITHUB_CLIENT_SECRET: 'secret',
    FHIR_STUDIO_HOSTING_GITHUB_PRIVATE_KEY: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    FHIR_STUDIO_HOSTING_GITHUB_WEBHOOK_SECRET: 'webhook',
    FHIR_STUDIO_HOSTING_GITHUB_SLUG: 'fhir-studio',
    FHIR_STUDIO_SERVER_CORS_ORIGINS: 'https://studio.test',
  });

  const prisma = getPrisma();
  prisma.user.findUnique = (async () => ({ isSuspended: false })) as typeof prisma.user.findUnique;
  prisma.appointment.findMany = (async () => [{
    role: {
      permission_sandboxes_create: false,
      permission_sandboxes_shared: false,
      permission_ehr_simulator: false,
      permission_data_manager: false,
      permission_applications_register: false,
      permission_applications_deployment: true,
      permission_package_import: false,
      permission_knowledge_publish: false,
      permission_global_manage: false,
    },
  }]) as typeof prisma.appointment.findMany;
  prisma.member.findMany = (async () => []) as typeof prisma.member.findMany;
  prisma.gitHubConnection.updateMany = (async () => ({ count: 0 })) as typeof prisma.gitHubConnection.updateMany;

  const app = express();
  app.use((req, _res, next) => {
    req.sessionAuth = {
      sub: userId, ssoRoles: [], userId, sessionId: 'test-session',
      email: 'owner@example.test', displayName: 'Owner', isSuspended: false,
    };
    next();
  });
  app.use(createHostingRouter());
  app.use(hostingErrorHandler);
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  await disconnectPrisma();
  await rm(root, { recursive: true, force: true });
  for (const name of Object.keys(process.env)) if (!(name in savedEnv)) delete process.env[name];
  Object.assign(process.env, savedEnv);
});

test('GET /api/github/setup redirects reconnect and pending errors instead of returning JSON', async () => {
  const prisma = getPrisma();
  const original = prisma.$transaction;
  const tx = {
    $executeRaw: async () => undefined,
    user: prisma.user,
    appointment: prisma.appointment,
    member: prisma.member,
    gitHubConnection: { findUnique: async () => null },
  };
  prisma.$transaction = (async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx)) as typeof original;
  const reconnect = await fetch(`${origin}/api/github/setup`, { redirect: 'manual' });
  assert.equal(reconnect.status, 302);
  assert.match(reconnect.headers.get('location') || '', /\/api\/github\/connect\?returnTo=/);

  prisma.$transaction = (async () => {
    throw new Error('GitHub unavailable');
  }) as typeof original;
  const pending = await fetch(`${origin}/api/github/setup`, { redirect: 'manual' });
  assert.equal(pending.status, 302);
  assert.equal(pending.headers.get('location'), 'https://studio.test/profile/connections?githubSetup=pending');
  prisma.$transaction = original;
});
