// Author: Preston Lee

import { Component, OnInit, inject, signal, computed, effect, untracked } from '@angular/core';
import { CommonModule } from '@angular/common';
import { HttpErrorResponse } from '@angular/common/http';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute } from '@angular/router';
import { SandboxService } from '../core/services/sandbox.service.js';
import { FhirService, type FhirBundle, type FhirOperationOutcome, type FhirOperationOutcomeIssue } from '../core/services/fhir.service.js';
import { CodeEditorComponent } from '../shared/code-editor/code-editor.component.js';
import {
  HAPI_DEFAULT_PARTITION_NAME,
  isHapiNonPartitionableResourceType,
  type FhirCapabilityStatement,
  type FhirCapabilityStatementResource,
  type FhirCapabilityStatementSearchParam,
} from '@fhir-studio/core';
import { ToastService } from '../core/services/toast.service.js';

export interface FreetextOption {
  key: string;
  label: string;
  description?: string;
  type?: string;
}

const IMPORT_EDITOR_LIMIT_BYTES = 256 * 1024;

interface BundleEntryFailure {
  status: string;
  diagnostics: string;
  location?: string;
}

interface BundleExecutionSummary {
  successful: number;
  failed: number;
  failures: BundleEntryFailure[];
  truncatedFailures: number;
}

interface BundlePreview {
  type: string;
  count: number;
  types: Array<{ resourceType: string; count: number }>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function parseJsonObject(raw: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err: unknown) {
    throw new Error(err instanceof Error ? err.message : 'Invalid JSON');
  }
  if (!isRecord(parsed)) {
    throw new Error('JSON must be an object.');
  }
  return parsed;
}

function isOperationOutcome(value: unknown): value is FhirOperationOutcome {
  return isRecord(value) && value['resourceType'] === 'OperationOutcome' && Array.isArray(value['issue']) && value['issue'].length > 0;
}

function extractFhirErrorOutcome(err: unknown, fallback: string): FhirOperationOutcome {
  const body = err instanceof HttpErrorResponse ? err.error : undefined;
  if (isOperationOutcome(body)) return body;
  const record = isRecord(body) ? body : null;
  const message =
    (typeof record?.['error'] === 'string' && record['error']) ||
    (typeof record?.['message'] === 'string' && record['message']) ||
    (err instanceof HttpErrorResponse && err.message) ||
    (err instanceof Error && err.message) ||
    fallback;
  return {
    resourceType: 'OperationOutcome',
    issue: [{ severity: 'error', code: 'exception', diagnostics: message }],
  };
}

function formatFhirError(err: unknown, fallback: string): string {
  const parts = extractFhirErrorOutcome(err, fallback).issue
    .map((issue) => issue.diagnostics || issue.details?.text || issue.code)
    .filter((part): part is string => !!part);
  return parts.join('; ') || fallback;
}

function executableBundleError(value: Record<string, unknown>): string | null {
  if (value['resourceType'] !== 'Bundle') return 'JSON must be a FHIR Bundle.';
  const type = value['type'];
  if (type !== 'batch' && type !== 'transaction') {
    const label = typeof type === 'string' && type ? type : 'missing';
    return `Bundle type "${label}" is not executable. Use batch or transaction. document and collection Bundles can be stored with New Resource and resource type Bundle.`;
  }
  if (!Array.isArray(value['entry'])) return 'Bundle is missing an entry array.';
  return null;
}

function outcomeDiagnostics(resource: unknown): string | undefined {
  if (!isRecord(resource) || resource['resourceType'] !== 'OperationOutcome' || !Array.isArray(resource['issue'])) return undefined;
  const texts = resource['issue']
    .map((issue) => {
      if (!isRecord(issue)) return undefined;
      if (typeof issue['diagnostics'] === 'string' && issue['diagnostics']) return issue['diagnostics'];
      const details = issue['details'];
      return isRecord(details) && typeof details['text'] === 'string' ? details['text'] : undefined;
    })
    .filter((text): text is string => !!text);
  return texts.length > 0 ? texts.join('; ') : undefined;
}

function summarizeBundleResponse(bundle: FhirBundle): BundleExecutionSummary {
  let successful = 0;
  let failed = 0;
  const failures: BundleEntryFailure[] = [];
  for (const entry of bundle.entry ?? []) {
    const status = entry.response?.status ?? '';
    const code = parseInt(status, 10);
    if (Number.isFinite(code) && code >= 200 && code < 300) {
      successful += 1;
      continue;
    }
    failed += 1;
    if (failures.length < 50) {
      failures.push({
        status: status || 'unknown',
        diagnostics:
          outcomeDiagnostics(entry.response?.outcome) ||
          outcomeDiagnostics(entry.resource) ||
          'No diagnostics returned.',
        location: entry.response?.location || entry.fullUrl,
      });
    }
  }
  return { successful, failed, failures, truncatedFailures: Math.max(0, failed - failures.length) };
}

function summaryOutcome(summary: BundleExecutionSummary): FhirOperationOutcome {
  const issue: FhirOperationOutcomeIssue[] = summary.failures.map((failure) => ({
    severity: 'error',
    code: 'processing',
    diagnostics: `${failure.status}: ${failure.diagnostics}`,
    ...(failure.location ? { location: [failure.location] } : {}),
  }));
  if (issue.length === 0) {
    issue.push({ severity: 'error', code: 'processing', diagnostics: 'Bundle execution failed.' });
  }
  return { resourceType: 'OperationOutcome', issue };
}

function bundlePreview(value: Record<string, unknown>): BundlePreview | null {
  if (value['resourceType'] !== 'Bundle') return null;
  const entries = Array.isArray(value['entry']) ? value['entry'] : [];
  const counts = new Map<string, number>();
  for (const entry of entries) {
    const resource = isRecord(entry) && isRecord(entry['resource']) ? entry['resource'] : null;
    const resourceType = typeof resource?.['resourceType'] === 'string' ? resource['resourceType'] : 'Unknown';
    counts.set(resourceType, (counts.get(resourceType) ?? 0) + 1);
  }
  return {
    type: typeof value['type'] === 'string' ? value['type'] : 'unknown',
    count: entries.length,
    types: [...counts.entries()]
      .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
      .map(([resourceType, count]) => ({ resourceType, count })),
  };
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

const STANDARD_GLOBAL_SEARCH_PARAMS: FhirCapabilityStatementSearchParam[] = [
  { name: '_id', type: 'token', documentation: 'Logical id of the resource' },
  { name: '_lastUpdated', type: 'date', documentation: 'When the resource version was last changed' },
  { name: '_tag', type: 'token', documentation: 'Tags applied to the resource' },
  { name: '_profile', type: 'uri', documentation: 'Profiles this resource claims to conform to' },
  { name: '_security', type: 'token', documentation: 'Security labels applied to the resource' },
  { name: '_content', type: 'string', documentation: 'Search across all textual and coded content in the resource' },
  { name: '_text', type: 'string', documentation: 'Search narrative XHTML div text content' },
];

@Component({
  selector: 'app-data-manager',
  standalone: true,
  imports: [CommonModule, FormsModule, CodeEditorComponent],
  templateUrl: './data-manager.component.html',
  styleUrl: './data-manager.component.scss',
})
export class DataManagerComponent implements OnInit {
  private readonly toast = inject(ToastService);
  private readonly route = inject(ActivatedRoute);
  public readonly sandboxService = inject(SandboxService);
  private readonly fhirService = inject(FhirService);

  // Metadata & CapabilityStatement State
  public readonly capabilityStatement = signal<FhirCapabilityStatement | null>(null);
  public readonly loadingMetadata = signal<boolean>(false);
  public readonly selectedResourceType = signal<string>('Patient');

  // Search Parameter Controls
  public readonly freetextParam = signal<string>('_content');
  public readonly freetextValue = signal<string>('');
  public readonly dynamicParams = signal<Record<string, string>>({});
  public readonly customParamKey = signal<string>('');
  public readonly customParamValue = signal<string>('');
  public readonly searchCount = signal<number>(20);
  public readonly searchPage = signal<number>(1);
  public readonly searchSort = signal<string>('');
  public readonly isParamsExpanded = signal<boolean>(false);
  public readonly paramFilterQuery = signal<string>('');
  public readonly copiedPreview = signal<boolean>(false);

  // Results & UI State
  public readonly queryResults = signal<Record<string, any>[]>([]);
  public readonly totalResults = signal<number>(0);
  public readonly loading = signal<boolean>(false);
  public readonly validating = signal<boolean>(false);
  public readonly rawBundleJson = signal<string | null>(null);

  // Resource Detail & Editor
  public readonly selectedResource = signal<Record<string, any> | null>(null);
  public readonly editedJson = signal<string>('');
  public readonly isNewResource = signal<boolean>(false);
  public readonly validationOutcome = signal<FhirOperationOutcome | null>(null);
  public readonly diagnosticsMode = signal<'validation' | 'operation'>('validation');
  public readonly errorMessage = signal<string | null>(null);
  public readonly showImportModal = signal(false);
  public readonly importJson = signal('');
  public readonly importBundle = signal<Record<string, unknown> | null>(null);
  public readonly importFileName = signal<string | null>(null);
  public readonly importFileBytes = signal(0);
  public readonly importLargeFile = signal(false);
  public readonly importError = signal<string | null>(null);
  public readonly importing = signal(false);
  public readonly saving = signal(false);
  public readonly importSummary = signal<BundleExecutionSummary | null>(null);
  public readonly importOutcome = signal<FhirOperationOutcome | null>(null);

  // Computed Properties Driven by Server Metadata
  public readonly availableResourceTypes = computed<string[]>(() => {
    const cs = this.capabilityStatement();
    const resources = cs?.rest?.[0]?.resource;
    if (resources && resources.length > 0) {
      const types = resources.map((r) => r.type).filter(Boolean);
      return Array.from(new Set(types)).sort();
    }
    return [];
  });

  /** Clinical / partitionable types stored in the active sandbox HAPI tenant. */
  public readonly sandboxResourceTypes = computed<string[]>(() =>
    this.availableResourceTypes().filter((t) => !isHapiNonPartitionableResourceType(t)),
  );

  /**
   * Conformance/terminology types that HAPI forces into the shared DEFAULT partition
   * (HAPI-1318). Gateway search/write for these targets DEFAULT, not the sandbox tenant.
   */
  public readonly sharedResourceTypes = computed<string[]>(() =>
    this.availableResourceTypes().filter((t) => isHapiNonPartitionableResourceType(t)),
  );

  public readonly isSharedPartitionQuery = computed<boolean>(() =>
    isHapiNonPartitionableResourceType(this.selectedResourceType()),
  );

  /** HAPI URL-tenant name the gateway will hit for the current resource type. */
  public readonly activePartitionName = computed<string>(() => {
    const sandbox = this.sandboxService.activeSandbox();
    if (!sandbox) return '';
    return this.isSharedPartitionQuery() ? HAPI_DEFAULT_PARTITION_NAME : sandbox.sandboxId;
  });

  public readonly currentResourceCapability = computed<FhirCapabilityStatementResource | null>(() => {
    const cs = this.capabilityStatement();
    const type = this.selectedResourceType();
    const resources = cs?.rest?.[0]?.resource;
    return resources?.find((r) => r.type === type) || null;
  });

  public readonly supportedSearchParams = computed<FhirCapabilityStatementSearchParam[]>(() => {
    const resCap = this.currentResourceCapability();
    const params: FhirCapabilityStatementSearchParam[] = [];
    const seen = new Set<string>();

    if (resCap?.searchParam && resCap.searchParam.length > 0) {
      for (const sp of resCap.searchParam) {
        if (!seen.has(sp.name)) {
          seen.add(sp.name);
          params.push(sp);
        }
      }
    }

    // Add standard global params if not already present
    for (const gp of STANDARD_GLOBAL_SEARCH_PARAMS) {
      if (!seen.has(gp.name)) {
        seen.add(gp.name);
        params.push(gp);
      }
    }

    return params;
  });

  public readonly filteredSearchParams = computed<FhirCapabilityStatementSearchParam[]>(() => {
    const q = this.paramFilterQuery().trim().toLowerCase();
    const all = this.supportedSearchParams();
    if (!q) return all;
    return all.filter(
      (p) =>
        p.name.toLowerCase().includes(q) ||
        (p.type && p.type.toLowerCase().includes(q)) ||
        (p.documentation && p.documentation.toLowerCase().includes(q)),
    );
  });

  public readonly supportedFreetextOptions = computed<FreetextOption[]>(() => {
    const type = this.selectedResourceType();
    const allParams = this.supportedSearchParams();
    const options: FreetextOption[] = [
      { key: '_content', label: 'Full Text (_content)', description: 'Search all textual, coded, and narrative fields in resource' },
      { key: '_text', label: 'Narrative Text (_text)', description: 'Search narrative XHTML text' },
    ];

    const stringOrTextParams = allParams.filter(
      (p) =>
        p.name !== '_content' &&
        p.name !== '_text' &&
        (p.type === 'string' ||
          p.type === 'token' ||
          ['name', 'family', 'given', 'code', 'title', 'description', 'identifier', 'address', 'telecom', 'subject:Patient.name'].includes(p.name)),
    );

    for (const p of stringOrTextParams) {
      options.push({
        key: p.name,
        label: `${p.name} (${p.type || 'string'})`,
        description: p.documentation || `Search ${type} by ${p.name}`,
        type: p.type,
      });
    }

    return options;
  });

  public readonly topQuickParams = computed<FhirCapabilityStatementSearchParam[]>(() => {
    const all = this.supportedSearchParams();
    const preferredNames = ['name', 'code', 'status', 'identifier', 'subject', 'patient', 'date', 'category', 'type'];
    const matches: FhirCapabilityStatementSearchParam[] = [];

    for (const name of preferredNames) {
      const found = all.find((p) => p.name === name);
      if (found && !matches.includes(found)) {
        matches.push(found);
      }
    }

    // Fill up to 5 params
    for (const p of all) {
      if (matches.length >= 6) break;
      if (!p.name.startsWith('_') && !matches.includes(p)) {
        matches.push(p);
      }
    }

    return matches;
  });

  public readonly activeFilterCount = computed<number>(() => {
    let count = 0;
    if (this.freetextValue().trim()) count++;
    for (const val of Object.values(this.dynamicParams())) {
      if (val && val.trim()) count++;
    }
    if (this.customParamKey().trim() && this.customParamValue().trim()) count++;
    return count;
  });

  public readonly totalPages = computed<number>(() => {
    const total = this.totalResults();
    const perPage = this.searchCount();
    if (total <= 0 || perPage <= 0) return 1;
    return Math.max(1, Math.ceil(total / perPage));
  });

  public readonly resultRangeLabel = computed<string>(() => {
    const total = this.totalResults();
    if (total === 0) return '0 results';
    const perPage = this.searchCount();
    const page = Math.min(this.searchPage(), this.totalPages());
    const start = (page - 1) * perPage + 1;
    const end = Math.min(page * perPage, total);
    return `${start}–${end} of ${total}`;
  });

  public readonly previewUrl = computed<string>(() => {
    const current = this.sandboxService.activeSandbox();
    if (!current) return '';

    const params = new URLSearchParams();
    params.set('_count', String(this.searchCount()));
    const offset = (Math.max(1, this.searchPage()) - 1) * this.searchCount();
    if (offset > 0) {
      params.set('_offset', String(offset));
    }

    if (this.searchSort().trim()) {
      params.set('_sort', this.searchSort().trim());
    }

    const ftVal = this.freetextValue().trim();
    const ftKey = this.freetextParam().trim();
    if (ftVal && ftKey) {
      params.set(ftKey, ftVal);
    }

    for (const [key, val] of Object.entries(this.dynamicParams())) {
      if (val && val.trim()) {
        params.set(key, val.trim());
      }
    }

    const cKey = this.customParamKey().trim();
    const cVal = this.customParamValue().trim();
    if (cKey && cVal) {
      params.set(cKey, cVal);
    }

    const queryStr = params.toString();
    return `/api/sandboxes/${current.sandboxId}/fhir/${current.fhirVersion.toLowerCase()}/${this.selectedResourceType()}${queryStr ? '?' + queryStr : ''}`;
  });

  public readonly supportsCreate = computed<boolean>(() => {
    const resCap = this.currentResourceCapability();
    if (!resCap || !resCap.interaction) return true;
    return resCap.interaction.some((i) => i.code === 'create');
  });

  public readonly supportsUpdate = computed<boolean>(() => {
    const resCap = this.currentResourceCapability();
    if (!resCap || !resCap.interaction) return true;
    return resCap.interaction.some((i) => i.code === 'update');
  });

  public readonly supportsDelete = computed<boolean>(() => {
    const resCap = this.currentResourceCapability();
    if (!resCap || !resCap.interaction) return true;
    return resCap.interaction.some((i) => i.code === 'delete');
  });

  public readonly isExecutableBundle = computed<boolean>(() => {
    if (!this.isNewResource()) return false;
    const raw = this.editedJson();
    const trimmed = raw.trim();
    if (!trimmed.startsWith('{') || !/"resourceType"\s*:\s*"Bundle"/.test(trimmed)) return false;
    try {
      return executableBundleError(parseJsonObject(raw)) === null;
    } catch {
      return false;
    }
  });

  public readonly importPreview = computed<BundlePreview | null>(() => {
    const bundle = this.importBundle();
    return bundle ? bundlePreview(bundle) : null;
  });

  public readonly importExecutable = computed<boolean>(() => {
    const bundle = this.importBundle();
    return !!bundle && executableBundleError(bundle) === null;
  });

  public readonly importTypeBadges = computed<Array<{ resourceType: string; count: number }>>(() =>
    (this.importPreview()?.types ?? []).slice(0, 12),
  );

  public readonly importTypeOverflow = computed<number>(() =>
    Math.max(0, (this.importPreview()?.types.length ?? 0) - this.importTypeBadges().length),
  );

  private metadataLoadId = 0;
  private queryLoadId = 0;
  private mutationLoadId = 0;
  private importReadId = 0;
  private lastSandboxId: string | null | undefined = undefined;

  constructor() {
    effect(() => {
      const active = this.sandboxService.activeSandbox();
      untracked(() => {
        const sandboxId = active?.sandboxId ?? null;
        if (sandboxId === this.lastSandboxId) return;
        this.lastSandboxId = sandboxId;
        this.resetSandboxState();
        if (active) this.loadMetadata(active.sandboxId, active.fhirVersion);
      });
    });
  }

  private resetSandboxState(): void {
    this.metadataLoadId += 1;
    this.queryLoadId += 1;
    this.mutationLoadId += 1;
    this.importReadId += 1;
    this.capabilityStatement.set(null);
    this.queryResults.set([]);
    this.totalResults.set(0);
    this.rawBundleJson.set(null);
    this.selectedResource.set(null);
    this.editedJson.set('');
    this.isNewResource.set(false);
    this.validationOutcome.set(null);
    this.loading.set(false);
    this.loadingMetadata.set(false);
    this.validating.set(false);
    this.saving.set(false);
    this.errorMessage.set(null);
    this.freetextValue.set('');
    this.dynamicParams.set({});
    this.customParamKey.set('');
    this.customParamValue.set('');
    this.searchSort.set('');
    this.searchPage.set(1);
    this.showImportModal.set(false);
    this.resetImport();
  }

  ngOnInit(): void {
    const querySandbox = this.route.snapshot.queryParamMap.get('sandbox');
    if (this.sandboxService.sandboxes().length === 0) {
      this.sandboxService.getSandboxes().subscribe({
        next: (res) => {
          if (querySandbox && res?.sandboxes) {
            this.sandboxService.selectSandbox(querySandbox);
          }
        },
      });
    } else if (querySandbox) {
      this.sandboxService.selectSandbox(querySandbox);
    }
  }

  public loadMetadata(sandboxId: string, version: string, forceRefresh = false): void {
    const loadId = ++this.metadataLoadId;
    this.loadingMetadata.set(true);
    this.fhirService.getCapabilityStatement(sandboxId, version, forceRefresh).subscribe({
      next: (cs) => {
        if (loadId !== this.metadataLoadId) return;
        this.capabilityStatement.set(cs);
        this.loadingMetadata.set(false);
        const sandboxTypes = this.sandboxResourceTypes();
        const allTypes = this.availableResourceTypes();
        const preferred = sandboxTypes.length > 0 ? sandboxTypes : allTypes;
        if (preferred.length > 0 && !preferred.includes(this.selectedResourceType())) {
          this.selectedResourceType.set(preferred.includes('Patient') ? 'Patient' : preferred[0]);
        }
        this.executeQuery();
      },
      error: () => {
        if (loadId !== this.metadataLoadId) return;
        this.capabilityStatement.set(null);
        this.loadingMetadata.set(false);
        this.queryResults.set([]);
        this.totalResults.set(0);
        this.rawBundleJson.set(null);
        this.errorMessage.set('Failed to load FHIR capability statement.');
      },
    });
  }

  public onResourceTypeChange(type: string): void {
    this.selectedResourceType.set(type);
    this.dynamicParams.set({});
    this.customParamKey.set('');
    this.customParamValue.set('');
    this.freetextValue.set('');
    this.searchPage.set(1);

    // Set intelligent default free-text parameter based on resource type
    if (type === 'Patient' || type === 'Practitioner' || type === 'Person') {
      this.freetextParam.set('name');
    } else if (type === 'Observation' || type === 'Condition' || type === 'Procedure' || type === 'DiagnosticReport') {
      this.freetextParam.set('code');
    } else {
      this.freetextParam.set('_content');
    }

    this.executeQuery();
  }

  public onSearchCountChange(count: number): void {
    this.searchCount.set(count);
    this.searchPage.set(1);
    this.executeQuery();
  }

  public setPage(page: number): void {
    const total = this.totalPages();
    if (page < 1 || page > total || page === this.searchPage()) return;
    this.searchPage.set(page);
    this.executeQuery();
  }

  public setDynamicParam(name: string, value: string): void {
    const current = { ...this.dynamicParams() };
    if (!value || !value.trim()) {
      delete current[name];
    } else {
      current[name] = value;
    }
    this.dynamicParams.set(current);
  }

  public removeDynamicParam(name: string): void {
    const current = { ...this.dynamicParams() };
    delete current[name];
    this.dynamicParams.set(current);
  }

  public clearAllFilters(): void {
    this.freetextValue.set('');
    this.dynamicParams.set({});
    this.customParamKey.set('');
    this.customParamValue.set('');
    this.searchSort.set('');
    this.searchPage.set(1);
    this.executeQuery();
  }

  /** Run a fresh query from page 1 (filter / search changes). */
  public runQueryFromStart(): void {
    this.searchPage.set(1);
    this.executeQuery();
  }

  public executeQuery(preserveSelection = false): void {
    const current = this.sandboxService.activeSandbox();
    if (!current) return;

    const loadId = ++this.queryLoadId;
    const sandboxId = current.sandboxId;
    this.loading.set(true);
    if (!preserveSelection) {
      this.selectedResource.set(null);
      this.validationOutcome.set(null);
      this.errorMessage.set(null);
    }

    const page = Math.max(1, this.searchPage());
    const count = this.searchCount();
    const params: Record<string, string | number> = {
      _count: count,
    };

    const offset = (page - 1) * count;
    if (offset > 0) {
      params['_offset'] = offset;
    }

    if (this.searchSort().trim()) {
      params['_sort'] = this.searchSort().trim();
    }

    const ftVal = this.freetextValue().trim();
    const ftKey = this.freetextParam().trim();
    if (ftVal && ftKey) {
      params[ftKey] = ftVal;
    }

    for (const [key, val] of Object.entries(this.dynamicParams())) {
      if (val && val.trim()) {
        params[key] = val.trim();
      }
    }

    const cKey = this.customParamKey().trim();
    const cVal = this.customParamValue().trim();
    if (cKey && cVal) {
      params[cKey] = cVal;
    }

    this.fhirService
      .search(
        current.sandboxId,
        current.fhirVersion,
        this.selectedResourceType(),
        params,
      )
      .subscribe({
        next: (bundle) => {
          if (loadId !== this.queryLoadId || this.sandboxService.activeSandbox()?.sandboxId !== sandboxId) return;
          this.rawBundleJson.set(JSON.stringify(bundle, null, 2));
          const entries = bundle.entry ?? [];
          const total = bundle.total ?? entries.length;
          this.totalResults.set(total);
          this.queryResults.set(entries.flatMap((entry) => entry.resource ? [entry.resource as Record<string, any>] : []));

          // Clamp page if total shrank (e.g. after deletes / filter changes).
          const maxPage = Math.max(1, Math.ceil(total / count) || 1);
          if (page > maxPage) {
            this.searchPage.set(maxPage);
            if (maxPage !== page) {
              this.executeQuery(preserveSelection);
              return;
            }
          }

          this.loading.set(false);
        },
        error: (err) => {
          if (loadId !== this.queryLoadId || this.sandboxService.activeSandbox()?.sandboxId !== sandboxId) return;
          this.queryResults.set([]);
          this.totalResults.set(0);
          this.rawBundleJson.set(null);
          this.errorMessage.set(formatFhirError(err, 'FHIR query failed.'));
          this.loading.set(false);
        },
      });
  }

  public inspectResource(res: Record<string, any>): void {
    this.validating.set(false);
    this.selectedResource.set(res);
    this.isNewResource.set(false);
    this.validationOutcome.set(null);
    this.editedJson.set(JSON.stringify(res, null, 2));
  }

  public initNewResource(): void {
    this.validating.set(false);
    this.isNewResource.set(true);
    this.validationOutcome.set(null);
    const template = {
      resourceType: this.selectedResourceType(),
    };
    this.selectedResource.set(template);
    this.editedJson.set(JSON.stringify(template, null, 2));
  }

  public formatJson(): void {
    try {
      const parsed = parseJsonObject(this.editedJson());
      this.editedJson.set(JSON.stringify(parsed, null, 2));
      this.errorMessage.set(null);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Invalid JSON format';
      this.errorMessage.set(`Cannot format invalid JSON: ${msg}`);
    }
  }

  public async copyPreviewUrl(): Promise<void> {
    const url = this.previewUrl();
    if (!url) return;
    try {
      await navigator.clipboard.writeText(url);
      this.copiedPreview.set(true);
      setTimeout(() => this.copiedPreview.set(false), 2000);
    } catch {
      this.toast.error('Could not copy the FHIR search URL. Select and copy it manually.');
    }
  }

  public validateCurrentResource(): void {
    const current = this.sandboxService.activeSandbox();
    if (!current) return;

    try {
      const parsed = parseJsonObject(this.editedJson());
      const loadId = ++this.mutationLoadId;
      const sandboxId = current.sandboxId;
      const selected = this.selectedResource();
      this.errorMessage.set(null);
      this.validating.set(true);
      this.validationOutcome.set(null);
      this.diagnosticsMode.set('validation');
      const resourceType = typeof parsed['resourceType'] === 'string' ? parsed['resourceType'] : this.selectedResourceType();

      this.fhirService
        .validateResource(
          current.sandboxId,
          current.fhirVersion,
          resourceType,
          parsed,
        )
        .subscribe({
          next: (outcome) => {
            if (loadId !== this.mutationLoadId || this.sandboxService.activeSandbox()?.sandboxId !== sandboxId) return;
            if (this.selectedResource() !== selected) {
              this.validating.set(false);
              return;
            }
            this.validating.set(false);
            this.validationOutcome.set(outcome);
            const issues = outcome.issue || [];
            const errors = issues.filter((i) => i.severity === 'error' || i.severity === 'fatal');
            if (errors.length === 0) {
              this.toast.success(`Validation passed: Conforms to FHIR ${current?.fhirVersion} constraints.`);
            } else {
              this.errorMessage.set(`Validation found ${errors.length} issue(s). See diagnostic details below.`);
            }
          },
          error: (err: unknown) => {
            if (loadId !== this.mutationLoadId || this.sandboxService.activeSandbox()?.sandboxId !== sandboxId) return;
            if (this.selectedResource() !== selected) {
              this.validating.set(false);
              return;
            }
            this.validating.set(false);
            this.diagnosticsMode.set('validation');
            this.validationOutcome.set(extractFhirErrorOutcome(err, 'Validation request failed.'));
          },
        });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Invalid JSON format';
      this.errorMessage.set(`Invalid JSON syntax: ${msg}`);
    }
  }

  public saveResource(): void {
    const current = this.sandboxService.activeSandbox();
    if (!current || this.saving()) return;

    let parsed: Record<string, unknown>;
    try {
      parsed = parseJsonObject(this.editedJson());
      this.errorMessage.set(null);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Invalid JSON format';
      this.errorMessage.set(`Invalid JSON syntax: ${msg}`);
      return;
    }

    const resourceType = typeof parsed['resourceType'] === 'string' ? parsed['resourceType'] : this.selectedResourceType();
    const loadId = ++this.mutationLoadId;
    const sandboxId = current.sandboxId;
    this.validating.set(false);
    this.saving.set(true);
    if (this.isNewResource() && executableBundleError(parsed) === null) {
      this.loading.set(true);
      this.fhirService.postTransaction(current.sandboxId, current.fhirVersion, parsed).subscribe({
        next: (bundle) => {
          if (loadId !== this.mutationLoadId || this.sandboxService.activeSandbox()?.sandboxId !== sandboxId) return;
          this.saving.set(false);
          this.errorMessage.set(null);
          const summary = summarizeBundleResponse(bundle);
          if (summary.failed > 0) {
            this.diagnosticsMode.set('operation');
            this.validationOutcome.set(summaryOutcome(summary));
            this.errorMessage.set(
              `Bundle completed with ${summary.failed} failed ${summary.failed === 1 ? 'entry' : 'entries'} (${summary.successful} succeeded).`,
            );
            this.loading.set(false);
            this.executeQuery(true);
            return;
          }
          this.toast.success(`Bundle executed: ${summary.successful} ${summary.successful === 1 ? 'entry' : 'entries'} succeeded.`);
          this.validationOutcome.set(null);
          this.errorMessage.set(null);
          this.executeQuery();
        },
        error: (err: unknown) => {
          if (loadId !== this.mutationLoadId || this.sandboxService.activeSandbox()?.sandboxId !== sandboxId) return;
          this.saving.set(false);
          this.diagnosticsMode.set('operation');
          this.validationOutcome.set(extractFhirErrorOutcome(err, 'Bundle execution failed.'));
          this.errorMessage.set(formatFhirError(err, 'Bundle execution failed.'));
          this.loading.set(false);
        },
      });
      return;
    }

    this.loading.set(true);
    if (this.isNewResource()) {
      this.fhirService
        .createResource(
          current.sandboxId,
          current.fhirVersion,
          resourceType,
          parsed,
        )
        .subscribe({
          next: (saved) => {
            if (loadId !== this.mutationLoadId || this.sandboxService.activeSandbox()?.sandboxId !== sandboxId) return;
            this.saving.set(false);
            this.errorMessage.set(null);
            this.toast.success(`Resource ${saved['resourceType']}/${saved['id']} created successfully.`);
            this.inspectResource(saved);
            this.executeQuery(true);
          },
          error: (err: unknown) => {
            if (loadId !== this.mutationLoadId || this.sandboxService.activeSandbox()?.sandboxId !== sandboxId) return;
            this.saving.set(false);
            this.diagnosticsMode.set('operation');
            this.validationOutcome.set(extractFhirErrorOutcome(err, 'Create failed.'));
            this.errorMessage.set(formatFhirError(err, 'Create failed.'));
            this.loading.set(false);
          },
        });
      return;
    }

    const id = typeof parsed['id'] === 'string' ? parsed['id'].trim() : '';
    if (!id) {
      this.saving.set(false);
      this.loading.set(false);
      this.errorMessage.set('Resource id is required to update.');
      return;
    }
    this.fhirService
      .updateResource(
        current.sandboxId,
        current.fhirVersion,
        resourceType,
        id,
        parsed,
      )
      .subscribe({
        next: (saved) => {
          if (loadId !== this.mutationLoadId || this.sandboxService.activeSandbox()?.sandboxId !== sandboxId) return;
          this.saving.set(false);
          this.errorMessage.set(null);
          this.toast.success(`Resource ${saved['resourceType']}/${saved['id']} updated.`);
          this.inspectResource(saved);
          this.executeQuery(true);
        },
        error: (err: unknown) => {
          if (loadId !== this.mutationLoadId || this.sandboxService.activeSandbox()?.sandboxId !== sandboxId) return;
          this.saving.set(false);
          this.diagnosticsMode.set('operation');
          this.validationOutcome.set(extractFhirErrorOutcome(err, 'Update failed.'));
          this.errorMessage.set(formatFhirError(err, 'Update failed.'));
          this.loading.set(false);
        },
      });
  }

  public deleteResource(res: Record<string, any>): void {
    const current = this.sandboxService.activeSandbox();
    if (!current) return;
    if (confirm(`Are you sure you want to delete ${res['resourceType']}/${res['id']}?`)) {
      const loadId = ++this.mutationLoadId;
      const sandboxId = current.sandboxId;
      this.validating.set(false);
      this.fhirService
        .deleteResource(
          current.sandboxId,
          current.fhirVersion,
          res['resourceType'],
          res['id'],
        )
        .subscribe({
          next: () => {
            if (loadId !== this.mutationLoadId || this.sandboxService.activeSandbox()?.sandboxId !== sandboxId) return;
            this.toast.success(`Resource ${res['resourceType']}/${res['id']} deleted.`);
            this.selectedResource.set(null);
            this.executeQuery();
          },
          error: (err: unknown) => {
            if (loadId !== this.mutationLoadId || this.sandboxService.activeSandbox()?.sandboxId !== sandboxId) return;
            this.errorMessage.set(formatFhirError(err, 'Delete failed.'));
          },
        });
    }
  }

  public formatByteSize(bytes: number): string {
    return formatBytes(bytes);
  }

  public openImportModal(): void {
    this.resetImport();
    this.showImportModal.set(true);
  }

  public closeImportModal(): void {
    if (this.importing()) return;
    this.showImportModal.set(false);
  }

  public onImportJsonChange(value: string): void {
    this.importReadId += 1;
    if (!value.trim()) {
      if (this.importLargeFile()) return;
      this.importJson.set('');
      this.importBundle.set(null);
      this.importError.set(null);
      this.importSummary.set(null);
      this.importOutcome.set(null);
      this.importFileBytes.set(0);
      return;
    }
    const bytes = new TextEncoder().encode(value).length;
    this.importSummary.set(null);
    this.importOutcome.set(null);
    this.importFileBytes.set(bytes);
    if (bytes > IMPORT_EDITOR_LIMIT_BYTES) {
      this.keepLargeImport(value, bytes, this.importFileName() || 'Pasted JSON');
      return;
    }
    this.importJson.set(value);
    this.importLargeFile.set(false);
    this.importFileName.set(null);
    try {
      const parsed = parseJsonObject(value);
      this.importBundle.set(parsed);
      this.importError.set(executableBundleError(parsed));
    } catch (err: unknown) {
      this.importBundle.set(null);
      this.importError.set(err instanceof Error ? err.message : 'Invalid JSON.');
    }
  }

  public async onImportFileSelected(event: Event): Promise<void> {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    this.importSummary.set(null);
    this.importOutcome.set(null);
    const readId = ++this.importReadId;
    let text: string;
    try {
      text = await file.text();
    } catch {
      if (readId !== this.importReadId) return;
      this.importBundle.set(null);
      this.importError.set('Could not read that file.');
      return;
    }
    if (readId !== this.importReadId) return;
    let parsed: Record<string, unknown>;
    try {
      parsed = parseJsonObject(text);
    } catch (err: unknown) {
      this.importBundle.set(null);
      this.importFileName.set(file.name);
      this.importFileBytes.set(file.size);
      this.importError.set(err instanceof Error ? err.message : 'Invalid JSON.');
      if (file.size > IMPORT_EDITOR_LIMIT_BYTES) {
        this.importLargeFile.set(true);
        this.importJson.set('');
        return;
      }
      this.importLargeFile.set(false);
      this.importJson.set(text);
      return;
    }
    if (file.size > IMPORT_EDITOR_LIMIT_BYTES) {
      this.importBundle.set(parsed);
      this.importFileName.set(file.name);
      this.importFileBytes.set(file.size);
      this.importError.set(executableBundleError(parsed));
      this.importLargeFile.set(true);
      this.importJson.set('');
      return;
    }
    const pretty = JSON.stringify(parsed, null, 2);
    const prettyBytes = new TextEncoder().encode(pretty).length;
    if (prettyBytes > IMPORT_EDITOR_LIMIT_BYTES) {
      this.importBundle.set(parsed);
      this.importFileName.set(file.name);
      this.importFileBytes.set(file.size);
      this.importError.set(executableBundleError(parsed));
      this.importLargeFile.set(true);
      this.importJson.set('');
      return;
    }
    this.importLargeFile.set(false);
    this.importBundle.set(parsed);
    this.importFileName.set(file.name);
    this.importFileBytes.set(file.size);
    this.importError.set(executableBundleError(parsed));
    this.importJson.set(pretty);
  }

  public clearImportFile(): void {
    this.importReadId += 1;
    this.importLargeFile.set(false);
    this.importFileName.set(null);
    this.importFileBytes.set(0);
    this.importBundle.set(null);
    this.importJson.set('');
    this.importError.set(null);
    this.importSummary.set(null);
    this.importOutcome.set(null);
  }

  public importBundleNow(): void {
    const current = this.sandboxService.activeSandbox();
    const bundle = this.importBundle();
    if (!current || !bundle || this.importing() || executableBundleError(bundle)) return;
    const loadId = ++this.mutationLoadId;
    const sandboxId = current.sandboxId;
    this.importing.set(true);
    this.importSummary.set(null);
    this.importOutcome.set(null);
    this.importError.set(null);
    this.fhirService.postTransaction(current.sandboxId, current.fhirVersion, bundle).subscribe({
      next: (response) => {
        if (loadId !== this.mutationLoadId || this.sandboxService.activeSandbox()?.sandboxId !== sandboxId) return;
        const summary = summarizeBundleResponse(response);
        this.importSummary.set(summary);
        this.importing.set(false);
        if (summary.failed === 0) {
          this.toast.success(`Imported ${summary.successful} ${summary.successful === 1 ? 'entry' : 'entries'}.`);
        } else {
          this.toast.error(`Bundle import finished with ${summary.failed} failed ${summary.failed === 1 ? 'entry' : 'entries'}.`);
        }
        this.executeQuery();
      },
      error: (err: unknown) => {
        if (loadId !== this.mutationLoadId || this.sandboxService.activeSandbox()?.sandboxId !== sandboxId) return;
        this.importing.set(false);
        this.importOutcome.set(extractFhirErrorOutcome(err, 'Bundle import failed.'));
      },
    });
  }

  private keepLargeImport(raw: string, bytes: number, fileName: string): void {
    this.importLargeFile.set(true);
    this.importFileName.set(fileName);
    this.importFileBytes.set(bytes);
    this.importJson.set('');
    try {
      const parsed = parseJsonObject(raw);
      this.importBundle.set(parsed);
      this.importError.set(executableBundleError(parsed));
    } catch (err: unknown) {
      this.importBundle.set(null);
      this.importError.set(err instanceof Error ? err.message : 'Invalid JSON.');
    }
  }

  private resetImport(): void {
    this.importReadId += 1;
    this.importJson.set('');
    this.importBundle.set(null);
    this.importFileName.set(null);
    this.importFileBytes.set(0);
    this.importLargeFile.set(false);
    this.importError.set(null);
    this.importing.set(false);
    this.importSummary.set(null);
    this.importOutcome.set(null);
  }
}
