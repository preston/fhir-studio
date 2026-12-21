// Author: Preston Lee

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import axios from 'axios';
import type { JobHandler } from '../types.js';
import { summarizeBatchResponse, type FhirBatchBundle, type FhirBatchRequestEntry } from '../../hapi/batch.js';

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

export interface PreparedDependencyEntry {
  index: number;
  resourceType: string;
  originalRef?: string;
}

export interface PreparedDependenciesBundle {
  bundle: FhirBatchBundle;
  entries: PreparedDependencyEntry[];
}

function firstIdentifierToken(resource: Record<string, unknown>): string | undefined {
  const identifiers = resource['identifier'];
  if (!Array.isArray(identifiers)) return undefined;
  for (const identifier of identifiers) {
    if (!isRecord(identifier)) continue;
    const system = identifier['system'];
    const value = identifier['value'];
    if (typeof system === 'string' && system && typeof value === 'string' && value) {
      return `${system}|${value}`;
    }
  }
  return undefined;
}

function sourceDependencyId(
  resource: Record<string, unknown>,
  requestUrl: unknown,
  resourceType: string,
): string | undefined {
  if (typeof resource['id'] === 'string' && resource['id']) {
    return resource['id'];
  }
  if (typeof requestUrl === 'string') {
    const cleaned = requestUrl.split('?')[0].replace(/\/+$/, '');
    const prefix = `${resourceType}/`;
    if (cleaned.startsWith(prefix) && cleaned.length > prefix.length) {
      return cleaned.slice(prefix.length);
    }
  }
  return undefined;
}

/**
 * Convert `dependencies.json` from client-assigned `PUT Type/<id>` entries into
 * server-assigned conditional creates (`POST Type` with `ifNoneExist`).
 *
 * Without `database_partition_mode_enabled`, HAPI FHIR enforces `idx_res_type_fhir_id`
 * (`UNIQUE (res_type, fhir_id)`) globally across all partitions, so reusing fixed Synthea
 * IDs in a second sandbox fails even though the tenants are separate partitions.
 * Conditional create keeps seeding idempotent (including for sandboxes already seeded with
 * the original Synthea UUIDs) and assigns distinct server IDs per partition.
 */
export function prepareDependenciesBundle(rawBundle: unknown): PreparedDependenciesBundle {
  const rawEntries = isRecord(rawBundle) && Array.isArray(rawBundle['entry']) ? rawBundle['entry'] : [];
  const bundleEntries: FhirBatchRequestEntry[] = [];
  const preparedEntries: PreparedDependencyEntry[] = [];

  for (let i = 0; i < rawEntries.length; i++) {
    const entry = rawEntries[i];
    if (!isRecord(entry) || !isRecord(entry['resource'])) {
      throw new Error(`dependencies.json: entry ${i} is missing a FHIR resource.`);
    }
    const resource = entry['resource'];
    const resourceType = resource['resourceType'];
    if (typeof resourceType !== 'string' || !resourceType) {
      throw new Error(`dependencies.json: entry ${i} is missing resourceType.`);
    }

    const request = isRecord(entry['request']) ? entry['request'] : undefined;
    const sourceId = sourceDependencyId(resource, request?.['url'], resourceType);
    const { id: _ignoredId, ...resourceWithoutId } = resource;
    const token = firstIdentifierToken(resource);
    const ifNoneExist = token ? new URLSearchParams({ identifier: token }).toString() : undefined;

    bundleEntries.push({
      ...(typeof entry['fullUrl'] === 'string' ? { fullUrl: entry['fullUrl'] } : {}),
      resource: resourceWithoutId as FhirBatchRequestEntry['resource'],
      request: {
        method: 'POST',
        url: resourceType,
        ...(ifNoneExist ? { ifNoneExist } : {}),
      },
    });
    preparedEntries.push({
      index: i,
      resourceType,
      ...(sourceId ? { originalRef: `${resourceType}/${sourceId}` } : {}),
    });
  }

  return {
    bundle: {
      resourceType: 'Bundle',
      type: 'batch',
      entry: bundleEntries,
    },
    entries: preparedEntries,
  };
}

function extractRelativeReference(
  responseEntry: unknown,
  expectedResourceType: string,
): string | undefined {
  if (!isRecord(responseEntry)) return undefined;
  const resource = responseEntry['resource'];
  if (
    isRecord(resource) &&
    resource['resourceType'] === expectedResourceType &&
    typeof resource['id'] === 'string' &&
    resource['id']
  ) {
    return `${expectedResourceType}/${resource['id']}`;
  }

  const response = responseEntry['response'];
  const location = isRecord(response) && typeof response['location'] === 'string'
    ? response['location']
    : undefined;
  if (!location) return undefined;

  const cleaned = location.split('?')[0].split('/_history/')[0].replace(/\/+$/, '');
  const parts = cleaned.split('/').filter(Boolean);
  if (parts.length >= 2 && parts[parts.length - 2] === expectedResourceType) {
    return `${expectedResourceType}/${parts[parts.length - 1]}`;
  }
  return undefined;
}

export function extractDependencyReferenceMap(
  preparedEntries: readonly PreparedDependencyEntry[],
  responseBundle: FhirBatchBundle,
): Map<string, string> {
  const responseEntries = Array.isArray(responseBundle.entry) ? responseBundle.entry : [];
  if (responseEntries.length !== preparedEntries.length) {
    throw new Error(
      `dependencies.json: expected ${preparedEntries.length} batch response entries, got ${responseEntries.length}.`,
    );
  }

  const refMap = new Map<string, string>();
  for (const item of preparedEntries) {
    if (!item.originalRef) continue;
    const resolved = extractRelativeReference(responseEntries[item.index], item.resourceType);
    if (!resolved) {
      throw new Error(`dependencies.json: unable to resolve FHIR ID for ${item.originalRef}.`);
    }
    refMap.set(item.originalRef, resolved);
  }
  return refMap;
}

/**
 * Rewrite `Reference.reference` values matching seeded dependency references to the
 * partition-local IDs returned by HAPI when seeding `dependencies.json`.
 */
export function rewriteSeedReferences<T>(value: T, refMap: ReadonlyMap<string, string>): T {
  if (refMap.size === 0 || value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => rewriteSeedReferences(item, refMap)) as T;
  }
  const out: Record<string, unknown> = {};
  for (const [key, entryValue] of Object.entries(value as Record<string, unknown>)) {
    if (key === 'reference' && typeof entryValue === 'string') {
      out[key] = refMap.get(entryValue) ?? entryValue;
    } else {
      out[key] = rewriteSeedReferences(entryValue, refMap);
    }
  }
  return out as T;
}

async function postBundle(
  tenantUrl: string,
  bundle: unknown,
  label: string,
  options?: { prefer?: string },
): Promise<FhirBatchBundle> {
  const response = await axios.post(tenantUrl, bundle, {
    headers: {
      'Content-Type': 'application/fhir+json',
      Accept: 'application/fhir+json',
      ...(options?.prefer ? { Prefer: options.prefer } : {}),
    },
    timeout: BUNDLE_TIMEOUT_MS,
    validateStatus: () => true,
  });

  if (response.status >= 200 && response.status < 300) {
    if (!isRecord(response.data) || response.data['resourceType'] !== 'Bundle') {
      throw new Error(`${label}: FHIR server returned HTTP ${response.status} without a Bundle response.`);
    }
    const responseBundle = response.data as FhirBatchBundle;
    const summary = summarizeBatchResponse(responseBundle);
    if (summary.failed > 0) {
      throw new Error(`${label}: ${summary.errors.slice(0, 3).join(' | ')}`);
    }
    return responseBundle;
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
  const rawDependenciesBundle = JSON.parse(fs.readFileSync(dependenciesPath, 'utf8'));
  const preparedDependencies = prepareDependenciesBundle(rawDependenciesBundle);
  const dependenciesResponse = await postBundle(tenantUrl, preparedDependencies.bundle, 'dependencies.json', {
    prefer: 'return=representation',
  });
  const dependencyRefMap = extractDependencyReferenceMap(preparedDependencies.entries, dependenciesResponse);

  let totalResourcesSeeded = preparedDependencies.entries.length;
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
      const rewrittenPatientBundle = rewriteSeedReferences(patientBundle, dependencyRefMap);
      await postBundle(tenantUrl, rewrittenPatientBundle, def.patientFileName);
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
