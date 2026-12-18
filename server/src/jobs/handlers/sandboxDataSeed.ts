// Author: Preston Lee

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import axios from 'axios';
import type { JobHandler } from '../types.js';
import { summarizeBatchResponse, type FhirBatchBundle } from '../../hapi/batch.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const BUNDLE_TIMEOUT_MS = 180_000;
const SYNTHEA_IDENTIFIER_SYSTEM = 'https://github.com/synthetichealth/synthea';

interface PatientSeedDefinition {
  label: string;
  patientFileName: string;
}

const PATIENT_SEED_DEFS: PatientSeedDefinition[] = [
  { label: 'Pediatric', patientFileName: 'patient_1_pediatric.json' },
  { label: 'Young Adult', patientFileName: 'patient_2_young_adult.json' },
  { label: 'Chronic Adult', patientFileName: 'patient_3_chronic_adult.json' },
  { label: 'Geriatric', patientFileName: 'patient_4_geriatric.json' },
];

function resolveSeedDir(versionFolder: string): string {
  const candidates = [
    path.resolve(__dirname, '../../data/seed', versionFolder),
    path.resolve(__dirname, '../../../src/data/seed', versionFolder),
    path.resolve(process.cwd(), 'src/data/seed', versionFolder),
    path.resolve(process.cwd(), 'server/src/data/seed', versionFolder),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error(`Seed data directory not found for ${versionFolder}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function patientIdentifier(bundle: unknown): string | undefined {
  if (!isRecord(bundle) || !Array.isArray(bundle['entry'])) return undefined;
  for (const entry of bundle['entry']) {
    if (!isRecord(entry) || !isRecord(entry['resource']) || entry['resource']['resourceType'] !== 'Patient') continue;
    const identifiers = entry['resource']['identifier'];
    if (!Array.isArray(identifiers)) continue;
    for (const identifier of identifiers) {
      if (!isRecord(identifier)) continue;
      if (identifier['system'] === SYNTHEA_IDENTIFIER_SYSTEM && typeof identifier['value'] === 'string' && identifier['value']) {
        return identifier['value'];
      }
    }
  }
  return undefined;
}

async function patientAlreadySeeded(tenantUrl: string, identifier: string): Promise<boolean> {
  const response = await axios.get(`${tenantUrl}/Patient`, {
    params: { identifier: `${SYNTHEA_IDENTIFIER_SYSTEM}|${identifier}`, _count: 1 },
    headers: { Accept: 'application/fhir+json' },
    timeout: 30_000,
    validateStatus: () => true,
  });
  if (response.status < 200 || response.status >= 300) {
    throw new Error(`Unable to check existing seed Patient (${response.status}).`);
  }
  const entries = isRecord(response.data) && Array.isArray(response.data['entry']) ? response.data['entry'] : [];
  return entries.some((entry) => isRecord(entry) && isRecord(entry['resource']) && entry['resource']['resourceType'] === 'Patient');
}

async function postBundle(
  tenantUrl: string,
  bundle: unknown,
  label: string,
): Promise<void> {
  const response = await axios.post(tenantUrl, bundle, {
    headers: { 'Content-Type': 'application/fhir+json', Accept: 'application/fhir+json' },
    timeout: BUNDLE_TIMEOUT_MS,
    validateStatus: () => true,
  });

  if (response.status >= 200 && response.status < 300) {
    if (!isRecord(response.data) || response.data['resourceType'] !== 'Bundle') {
      throw new Error(`${label}: FHIR server returned HTTP ${response.status} without a Bundle response.`);
    }
    const summary = summarizeBatchResponse(response.data as FhirBatchBundle);
    if (summary.failed > 0) {
      throw new Error(`${label}: ${summary.errors.slice(0, 3).join(' | ')}`);
    }
    return;
  }

  const diagnostics =
    response.data?.issue?.map((i: { diagnostics?: string }) => i.diagnostics).filter(Boolean).join('; ') ||
    `HTTP ${response.status}`;
  throw new Error(`${label}: ${diagnostics}`);
}

export const sandboxDataSeedHandler: JobHandler = async (ctx) => {
  const input = (ctx.job.input as Record<string, any>) || {};
  const sandboxId = input.sandboxId || ctx.job.sandboxId;

  if (!sandboxId) {
    throw new Error('Sandbox ID is required for data seeding.');
  }

  const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(sandboxId);
  const sandbox = await ctx.prisma.sandbox.findFirst({
    where: isUuid ? { OR: [{ id: sandboxId }, { sandboxId }] } : { sandboxId },
  });

  if (!sandbox) {
    throw new Error(`Sandbox '${sandboxId}' not found.`);
  }

  const fhirVersion = (sandbox.fhirVersion || 'R4').toUpperCase();
  const versionFolder = fhirVersion === 'R5' ? 'r5' : 'r4';
  const seedDir = resolveSeedDir(versionFolder);
  const tenantUrl = `${ctx.hapiClient.getHapiBaseUrl(sandbox.fhirVersion)}/${sandbox.sandboxId}`;

  await ctx.updateProgress(10, `Preparing ${fhirVersion} synthetic seed data for sandbox '${sandbox.sandboxId}'...`);

  const dependenciesPath = path.join(seedDir, 'dependencies.json');
  if (!fs.existsSync(dependenciesPath)) {
    throw new Error(`Missing seed dependencies file: ${dependenciesPath}`);
  }

  await ctx.updateProgress(20, 'Importing Organizations, Locations, and Practitioners...');
  const dependenciesBundle = JSON.parse(fs.readFileSync(dependenciesPath, 'utf8'));
  await postBundle(tenantUrl, dependenciesBundle, 'dependencies.json');

  let totalResourcesSeeded = dependenciesBundle?.entry?.length || 0;
  let patientsSeeded = 0;
  let patientsSkipped = 0;
  const patientErrors: string[] = [];

  for (let idx = 0; idx < PATIENT_SEED_DEFS.length; idx++) {
    if (ctx.signal.aborted || (await ctx.isCancelled())) {
      throw new Error('Job was cancelled.');
    }

    const def = PATIENT_SEED_DEFS[idx];
    const patientFilePath = path.join(seedDir, def.patientFileName);
    if (!fs.existsSync(patientFilePath)) {
      patientErrors.push(`Seed file missing: ${def.patientFileName}`);
      continue;
    }

    const patientBundle = JSON.parse(fs.readFileSync(patientFilePath, 'utf8'));
    const entryCount = patientBundle?.entry?.length || 0;
    const identifier = patientIdentifier(patientBundle);

    const percent = 30 + Math.round((idx / PATIENT_SEED_DEFS.length) * 65);
    await ctx.updateProgress(
      percent,
      `Seeding Patient ${idx + 1}/${PATIENT_SEED_DEFS.length}: ${def.label} (${entryCount} resources)...`,
    );

    try {
      if (identifier && await patientAlreadySeeded(tenantUrl, identifier)) {
        patientsSkipped += 1;
        continue;
      }
      await postBundle(tenantUrl, patientBundle, def.patientFileName);
      patientsSeeded += 1;
      totalResourcesSeeded += entryCount;
    } catch (err: any) {
      console.warn(`[DataSeed] ${err?.message || err}`);
      patientErrors.push(err?.message || String(err));
    }
  }

  if (patientErrors.length > 0 || (patientsSeeded === 0 && patientsSkipped === 0)) {
    throw new Error(
      patientErrors.length > 0
        ? `Patient seeding failed for ${patientErrors.length} bundle(s). Sample errors: ${patientErrors.slice(0, 3).join(' | ')}`
        : 'No patient seed bundles were imported.',
    );
  }

  await ctx.updateProgress(
    100,
    patientsSkipped > 0
      ? `Data seeding completed. ${patientsSeeded} patient bundles imported, ${patientsSkipped} already present.`
      : `Data seeding completed. ${patientsSeeded} patient bundles imported successfully.`,
  );

  return {
    sandboxId: sandbox.sandboxId,
    fhirVersion,
    totalResourcesSeeded,
    patientsSeeded,
    patientsSkipped,
    seededAt: new Date().toISOString(),
  };
};
