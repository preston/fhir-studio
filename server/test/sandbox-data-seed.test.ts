import assert from 'node:assert/strict';
import fs from 'node:fs';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import express from 'express';
import type { Server } from 'node:http';
import {
  extractDependencyReferenceMap,
  prepareDependenciesBundle,
  rewriteSeedReferences,
  sandboxDataSeedHandler,
} from '../src/jobs/handlers/sandboxDataSeed.js';
import type { JobExecutionContext } from '../src/jobs/types.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SEED_ROOT = path.resolve(__dirname, '../src/data/seed');

test('prepareDependenciesBundle converts PUT entries into identifier-based conditional POSTs without id', () => {
  const raw = {
    resourceType: 'Bundle',
    type: 'batch',
    entry: [
      {
        fullUrl: 'urn:uuid:loc-1',
        resource: {
          resourceType: 'Location',
          id: 'loc-1',
          identifier: [{ system: 'https://github.com/synthetichealth/synthea', value: 'loc-1' }],
          name: 'Clinic A',
        },
        request: { method: 'PUT', url: 'Location/loc-1' },
      },
      {
        fullUrl: 'urn:uuid:prac-1',
        resource: {
          resourceType: 'Practitioner',
          id: 'prac-1',
          identifier: [{ system: 'http://hl7.org/fhir/sid/us-npi', value: '9999885798' }],
        },
        request: { method: 'PUT', url: 'Practitioner/prac-1' },
      },
    ],
  };

  const prepared = prepareDependenciesBundle(raw);
  assert.equal(prepared.bundle.type, 'batch');
  assert.equal(prepared.bundle.entry?.length, 2);
  assert.deepEqual(prepared.entries, [
    { index: 0, resourceType: 'Location', originalRef: 'Location/loc-1' },
    { index: 1, resourceType: 'Practitioner', originalRef: 'Practitioner/prac-1' },
  ]);

  const [locEntry, pracEntry] = prepared.bundle.entry!;
  assert.equal(locEntry.request?.method, 'POST');
  assert.equal(locEntry.request?.url, 'Location');
  assert.equal(
    locEntry.request?.ifNoneExist,
    new URLSearchParams({ identifier: 'https://github.com/synthetichealth/synthea|loc-1' }).toString(),
  );
  assert.equal('id' in (locEntry.resource || {}), false);

  assert.equal(pracEntry.request?.method, 'POST');
  assert.equal(pracEntry.request?.url, 'Practitioner');
  assert.equal(
    pracEntry.request?.ifNoneExist,
    new URLSearchParams({ identifier: 'http://hl7.org/fhir/sid/us-npi|9999885798' }).toString(),
  );
  assert.equal('id' in (pracEntry.resource || {}), false);
});

test('extractDependencyReferenceMap reads IDs from resource bodies and relative/absolute locations', () => {
  const prepared = [
    { index: 0, resourceType: 'Location', originalRef: 'Location/old-1' },
    { index: 1, resourceType: 'Organization', originalRef: 'Organization/old-2' },
    { index: 2, resourceType: 'Practitioner', originalRef: 'Practitioner/old-3' },
  ];

  const refMap = extractDependencyReferenceMap(prepared, {
    resourceType: 'Bundle',
    type: 'batch-response',
    entry: [
      { resource: { resourceType: 'Location', id: '101' }, response: { status: '201 Created' } },
      { response: { status: '200 OK', location: 'Organization/202/_history/1' } },
      { response: { status: '201 Created', location: 'https://hapi.example/fhir/tenant/Practitioner/303/_history/1' } },
    ],
  });

  assert.equal(refMap.get('Location/old-1'), 'Location/101');
  assert.equal(refMap.get('Organization/old-2'), 'Organization/202');
  assert.equal(refMap.get('Practitioner/old-3'), 'Practitioner/303');

  assert.throws(
    () => extractDependencyReferenceMap(prepared, { resourceType: 'Bundle', type: 'batch-response', entry: [] }),
    /expected 3 batch response entries/,
  );
  assert.throws(
    () =>
      extractDependencyReferenceMap(
        [{ index: 0, resourceType: 'Location', originalRef: 'Location/old-1' }],
        { resourceType: 'Bundle', type: 'batch-response', entry: [{ response: { status: '200 OK' } }] },
      ),
    /unable to resolve FHIR ID/,
  );
});

test('rewriteSeedReferences updates only matching Reference.reference fields', () => {
  const refMap = new Map([['Organization/old-org', 'Organization/42']]);
  const input = {
    resourceType: 'Patient',
    identifier: [{ system: 'https://github.com/synthetichealth/synthea', value: 'Organization/old-org' }],
    managingOrganization: { reference: 'Organization/old-org', display: 'Hospital' },
    generalPractitioner: [{ reference: 'urn:uuid:keep-me' }, { reference: '#contained' }],
  };

  const rewritten = rewriteSeedReferences(input, refMap);
  assert.equal(rewritten.managingOrganization.reference, 'Organization/42');
  assert.equal(rewritten.identifier[0].value, 'Organization/old-org');
  assert.deepEqual(rewritten.generalPractitioner, [{ reference: 'urn:uuid:keep-me' }, { reference: '#contained' }]);
  assert.equal(input.managingOrganization.reference, 'Organization/old-org');
});

test('bundled r4 and r5 seed files have conditional POST dependencies and rewrite cleanly', () => {
  for (const version of ['r4', 'r5']) {
    const depRaw = JSON.parse(fs.readFileSync(path.join(SEED_ROOT, version, 'dependencies.json'), 'utf8'));
    const prepared = prepareDependenciesBundle(depRaw);
    assert.ok(prepared.entries.length > 0);
    for (const entry of prepared.bundle.entry || []) {
      assert.equal(entry.request?.method, 'POST');
      assert.ok(entry.request?.ifNoneExist?.startsWith('identifier='));
      assert.equal('id' in (entry.resource || {}), false);
    }

    const fakeMap = new Map<string, string>();
    prepared.entries.forEach((item, idx) => {
      if (item.originalRef) fakeMap.set(item.originalRef, `${item.resourceType}/srv-${idx + 1}`);
    });

    for (const file of [
      'patient_1_pediatric.json',
      'patient_2_young_adult.json',
      'patient_3_chronic_adult.json',
      'patient_4_geriatric.json',
    ]) {
      const patient = JSON.parse(fs.readFileSync(path.join(SEED_ROOT, version, file), 'utf8'));
      const rewrittenText = JSON.stringify(rewriteSeedReferences(patient, fakeMap));
      for (const oldRef of fakeMap.keys()) {
        assert.equal(rewrittenText.includes(`"reference":"${oldRef}"`), false, `${version}/${file} kept ${oldRef}`);
      }
    }
  }
});

test('sandboxDataSeedHandler seeds multiple partitions with globally unique FHIR IDs and is idempotent', async () => {
  let nextId = 1000;
  // Mirrors HAPI default partitioning: idx_res_type_fhir_id is unique across all partitions.
  const globalIds = new Set<string>();
  const tenantResources = new Map<string, Map<string, Record<string, unknown>>>();
  const tenantByIdentifier = new Map<string, Map<string, string>>();
  const seenPatientRefs = new Map<string, Set<string>>();

  const ensureTenant = (tenant: string) => {
    if (!tenantResources.has(tenant)) tenantResources.set(tenant, new Map());
    if (!tenantByIdentifier.has(tenant)) tenantByIdentifier.set(tenant, new Map());
    if (!seenPatientRefs.has(tenant)) seenPatientRefs.set(tenant, new Set());
  };

  // Pre-seed one legacy dependency in `alpha` using its original Synthea UUID (like an already-seeded sandbox).
  const r4Deps = JSON.parse(fs.readFileSync(path.join(SEED_ROOT, 'r4/dependencies.json'), 'utf8'));
  const legacyLoc = r4Deps.entry[0].resource;
  ensureTenant('alpha');
  const legacyRef = `Location/${legacyLoc.id}`;
  globalIds.add(legacyRef);
  tenantResources.get('alpha')!.set(legacyRef, { ...legacyLoc });
  tenantByIdentifier
    .get('alpha')!
    .set(`Location|${legacyLoc.identifier[0].system}|${legacyLoc.identifier[0].value}`, legacyRef);

  const app = express();
  app.use(express.json({ type: '*/*', limit: '20mb' }));

  app.get('/fhir/:tenant/Patient', (req, res) => {
    const tenant = String(req.params.tenant);
    ensureTenant(tenant);
    const token = String(req.query['identifier'] || '');
    const match = tenantByIdentifier.get(tenant)!.get(`Patient|${token}`);
    res.json({
      resourceType: 'Bundle',
      type: 'searchset',
      entry: match ? [{ resource: tenantResources.get(tenant)!.get(match) }] : [],
    });
  });

  app.post('/fhir/:tenant', (req, res) => {
    const tenant = String(req.params.tenant);
    ensureTenant(tenant);
    const body = req.body as {
      type?: string;
      entry?: Array<{
        resource?: {
          resourceType?: string;
          id?: string;
          identifier?: Array<{ system?: string; value?: string }>;
          [key: string]: unknown;
        };
        request?: { method?: string; url?: string; ifNoneExist?: string };
      }>;
    };
    if (body.type === 'batch') {
      assert.equal(req.headers['prefer'], 'return=representation');
    } else if (body.type === 'transaction') {
      assert.equal(req.headers['prefer'], undefined);
    }
    const responseEntries: Array<Record<string, unknown>> = [];

    for (const entry of body.entry || []) {
      const method = entry.request?.method;
      const resource = entry.resource || {};
      const resourceType = String(resource.resourceType || '');
      if (method === 'PUT') {
        const ref = String(entry.request?.url || '');
        if (globalIds.has(ref) && !tenantResources.get(tenant)!.has(ref)) {
          responseEntries.push({
            response: {
              status: '409 Conflict',
              outcome: { resourceType: 'OperationOutcome', issue: [{ diagnostics: 'duplicate idx_res_type_fhir_id' }] },
            },
          });
          continue;
        }
        globalIds.add(ref);
        tenantResources.get(tenant)!.set(ref, resource);
        responseEntries.push({ resource, response: { status: '201 Created', location: `${ref}/_history/1` } });
        continue;
      }

      if (method === 'POST') {
        const ifNoneExist = entry.request?.ifNoneExist;
        if (ifNoneExist) {
          const token = new URLSearchParams(ifNoneExist).get('identifier') || '';
          const existingRef = tenantByIdentifier.get(tenant)!.get(`${resourceType}|${token}`);
          if (existingRef) {
            responseEntries.push({
              resource: tenantResources.get(tenant)!.get(existingRef),
              response: { status: '200 OK', location: `${existingRef}/_history/1` },
            });
            continue;
          }
        }

        const assignedId = String(nextId++);
        const ref = `${resourceType}/${assignedId}`;
        assert.equal(globalIds.has(ref), false);
        globalIds.add(ref);
        const stored = { ...resource, id: assignedId };
        tenantResources.get(tenant)!.set(ref, stored);
        for (const ident of Array.isArray(resource.identifier) ? resource.identifier : []) {
          if (ident?.system && ident?.value) {
            tenantByIdentifier.get(tenant)!.set(`${resourceType}|${ident.system}|${ident.value}`, ref);
          }
        }
        if (body.type === 'transaction') {
          const raw = JSON.stringify(resource);
          for (const m of raw.matchAll(/"reference":"((?:Location|Organization|Practitioner)\/[^"]+)"/g)) {
            seenPatientRefs.get(tenant)!.add(m[1]);
          }
        }
        responseEntries.push({
          resource: stored,
          response: { status: '201 Created', location: `${ref}/_history/1` },
        });
      }
    }

    res.json({
      resourceType: 'Bundle',
      type: `${body.type || 'batch'}-response`,
      entry: responseEntries,
    });
  });

  const server: Server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/fhir`;

  const runSeed = async (sandboxId: string) => {
    const ctx = {
      job: { id: `job-${sandboxId}`, sandboxId, input: { sandboxId } },
      prisma: {
        sandbox: {
          findFirst: async () => ({ id: `uuid-${sandboxId}`, sandboxId, fhirVersion: 'R4' }),
        },
      },
      hapiClient: { getHapiBaseUrl: () => baseUrl },
      signal: new AbortController().signal,
      isCancelled: async () => false,
      updateProgress: async () => undefined,
    } as unknown as JobExecutionContext;
    const result = await sandboxDataSeedHandler(ctx);
    assert.ok(result && typeof result === 'object');
    return result;
  };

  try {
    const firstAlpha = await runSeed('alpha');
    assert.equal(firstAlpha.patientsSeeded, 4);
    assert.equal(firstAlpha.patientsSkipped, 0);
    const alphaCountAfterFirst = tenantResources.get('alpha')!.size;

    const firstBeta = await runSeed('beta');
    assert.equal(firstBeta.patientsSeeded, 4);
    assert.equal(firstBeta.patientsSkipped, 0);

    // Re-seeding alpha reuses the legacy UUID and all 33 dependencies + skips all 4 patients.
    const secondAlpha = await runSeed('alpha');
    assert.equal(secondAlpha.patientsSeeded, 0);
    assert.equal(secondAlpha.patientsSkipped, 4);
    assert.equal(tenantResources.get('alpha')!.size, alphaCountAfterFirst);

    // Every dependency reference inside beta's patient bundles resolves inside beta (never leaking to alpha).
    assert.ok(seenPatientRefs.get('beta')!.size > 0);
    for (const ref of seenPatientRefs.get('beta')!) {
      assert.equal(tenantResources.get('beta')!.has(ref), true, `beta patient referenced missing ${ref}`);
      assert.equal(tenantResources.get('alpha')!.has(ref), false, `beta patient referenced alpha's ${ref}`);
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
