// Author: Preston Lee

import 'dotenv/config';
import { defineConfig } from 'prisma/config';

// Runtime and migrate commands require a real database URL.
// `prisma generate` during a fresh `npm install` may run before `.env` exists
// and does not connect, so that one non-production case uses a placeholder.
const databaseUrl =
  process.env['FHIR_STUDIO_SERVER_DATABASE_URL']?.trim() ||
  process.env['DATABASE_URL']?.trim();

const generateOnly = process.env['NODE_ENV'] !== 'production' && process.argv.includes('generate');

if (!databaseUrl && !generateOnly) {
  throw new Error(
    'FHIR_STUDIO_SERVER_DATABASE_URL or DATABASE_URL is required. Copy server/.env.example to server/.env.',
  );
}

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: {
    path: 'prisma/migrations',
    seed: 'tsx src/db/seed.ts',
  },
  datasource: {
    url: databaseUrl || 'postgresql://prisma:prisma@127.0.0.1:5432/prisma_generate',
  },
});
