// Author: Preston Lee

import { Component, OnInit, inject, signal, computed, effect, untracked } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { toSignal } from '@angular/core/rxjs-interop';
import { DomSanitizer, type SafeResourceUrl } from '@angular/platform-browser';
import { forkJoin, of } from 'rxjs';
import { SandboxService, type Sandbox } from '../core/services/sandbox.service.js';
import { AuthService } from '../core/services/auth.service.js';
import { FhirService } from '../core/services/fhir.service.js';
import { ApplicationsService, type SmartApplication } from '../core/services/applications.service.js';
import { PersonasService, type UserPersona } from '../core/services/personas.service.js';
import { ScenariosService, type LaunchScenario } from '../core/services/scenarios.service.js';
import { CdsHooksService, type CdsEndpoint } from '../core/services/cds-hooks.service.js';
import type { CdsHookCard } from '@fhir-studio/core';
import { ToastService } from '../core/services/toast.service.js';

export interface PatientSummary {
  id: string;
  name: string;
  gender: string;
  birthDate: string;
  mrn: string;
  age?: number;
}

export interface EncounterSummary {
  id: string;
  class: string;
  status: string;
  periodStart?: string;
  type?: string;
  displayName: string;
}

export interface LocationSummary {
  id: string;
  name: string;
  status: string;
  mode?: string;
  type?: string;
}

export interface SimulatedTimelineEvent {
  step: string;
  time: string;
  detail: string;
  status: 'success' | 'info' | 'pending';
}

interface FhirHumanName {
  given?: string[];
  family?: string;
  text?: string;
  use?: string;
  prefix?: string[];
  suffix?: string[];
}

interface FhirCodeable {
  text?: string;
  coding?: Array<{ display?: string }>;
}

@Component({
  selector: 'app-ehr-simulator',
  standalone: true,
  imports: [CommonModule, FormsModule, RouterLink],
  templateUrl: './ehr-simulator.component.html',
  styleUrls: ['./ehr-simulator.component.scss'],
})
export class EhrSimulatorComponent implements OnInit {
  private readonly route = inject(ActivatedRoute);
  private readonly queryParams = toSignal(this.route.queryParamMap, { initialValue: this.route.snapshot.queryParamMap });
  private readonly sanitizer = inject(DomSanitizer);
  public readonly sandboxService = inject(SandboxService);
  private readonly auth = inject(AuthService);
  private readonly fhirService = inject(FhirService);
  private readonly applicationsService = inject(ApplicationsService);
  private readonly personasService = inject(PersonasService);
  private readonly scenariosService = inject(ScenariosService);
  private readonly cdsHooksService = inject(CdsHooksService);
  private readonly toast = inject(ToastService);
  private scenarioId: string | null = null;
  private needPatientBanner = true;
  private sandboxLoadId = 0;
  private clinicalContextLoadId = 0;
  private encounterLoadId = 0;
  private cdsLoadId = 0;
  private launchLoadId = 0;
  private lastSandboxId: string | null = null;
  private lastScenarioId: string | null | undefined = undefined;

  public readonly applications = signal<SmartApplication[]>([]);
  public readonly personas = signal<UserPersona[]>([]);
  public readonly patients = signal<PatientSummary[]>([]);
  public readonly encounters = signal<EncounterSummary[]>([]);
  public readonly locations = signal<LocationSummary[]>([]);
  public readonly cdsEndpoints = signal<CdsEndpoint[]>([]);
  public readonly loadingPatients = signal<boolean>(false);
  public readonly clinicalLoadError = signal<string | null>(null);

  public readonly selectedApplication = signal<SmartApplication | null>(null);
  public readonly selectedPersona = signal<UserPersona | null>(null);
  public readonly selectedPatient = signal<PatientSummary | null>(null);
  public readonly selectedEncounter = signal<EncounterSummary | null>(null);
  public readonly selectedLocation = signal<LocationSummary | null>(null);

  public readonly patientConditions = signal<string[]>([]);
  public readonly patientAllergies = signal<string[]>([]);

  public readonly activeTab = signal<'application' | 'cds'>('application');
  public readonly launchMode = signal<'iframe' | 'popup'>('iframe');
  public readonly iframeSrc = signal<SafeResourceUrl | null>(null);
  public readonly rawLaunchUrl = signal<string | null>(null);
  public readonly activeLaunchToken = signal<string | null>(null);
  public readonly launching = signal<boolean>(false);

  public readonly showPatientModal = signal<boolean>(false);
  public readonly patientSearchQuery = signal<string>('');
  public readonly showEncounterModal = signal<boolean>(false);
  public readonly showLocationModal = signal<boolean>(false);

  public readonly showInspectorModal = signal<boolean>(false);
  public readonly inspectorActiveTab = signal<'jwt' | 'timeline' | 'network'>('jwt');
  public readonly simulatedIdTokenPayload = signal<Record<string, unknown>>({});
  public readonly simulatedTimelineEvents = signal<SimulatedTimelineEvent[]>([]);

  public readonly selectedCdsHook = signal<string>('patient-view');
  public readonly customCdsServiceUrl = signal<string>('');
  public readonly cdsCards = signal<CdsHookCard[]>([]);
  public readonly evaluatingCds = signal<boolean>(false);

  public readonly filteredPatients = computed(() => {
    const q = this.patientSearchQuery().toLowerCase().trim();
    const list = this.patients();
    if (!q) return list;
    return list.filter(
      (p) =>
        p.name.toLowerCase().includes(q) ||
        p.mrn.toLowerCase().includes(q) ||
        p.id.toLowerCase().includes(q),
    );
  });

  constructor() {
    effect(() => {
      const active = this.sandboxService.activeSandbox();
      const params = this.queryParams();
      untracked(() => {
        if (active) {
          const scenarioId = params.get('sandbox') === active.sandboxId ? params.get('scenario') : null;
          if (active.sandboxId === this.lastSandboxId && scenarioId === this.lastScenarioId) return;
          this.lastSandboxId = active.sandboxId;
          this.lastScenarioId = scenarioId;
          this.onActiveSandboxChanged(active, scenarioId);
        } else {
          this.lastSandboxId = null;
          this.lastScenarioId = undefined;
          this.clearLaunchContext();
        }
      });
    });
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

  public onActiveSandboxChanged(sandbox: Sandbox, scenarioId: string | null = null): void {
    const loadId = ++this.sandboxLoadId;
    this.clinicalContextLoadId += 1;
    this.scenarioId = scenarioId;
    this.clearSelections();
    this.loadingPatients.set(true);
    this.launching.set(Boolean(scenarioId));

    forkJoin({
      applications: this.applicationsService.getSandboxApplications(sandbox.sandboxId),
      personas: this.personasService.getPersonas(sandbox.sandboxId),
      scenarios: scenarioId ? this.scenariosService.getScenarios(sandbox.sandboxId) : of({ scenarios: [] }),
    }).subscribe({
      next: ({ applications, personas, scenarios }) => {
        if (loadId !== this.sandboxLoadId) return;
        this.applications.set(applications.applications);
        this.personas.set(personas.personas);
        this.selectedApplication.set(applications.applications[0] || null);
        this.selectedPersona.set(personas.personas[0] || null);

        if (scenarioId) {
          const scenario = scenarios.scenarios.find((item) => item.id === scenarioId);
          if (!scenario) {
            this.toast.error('The launch scenario is unavailable in this sandbox.');
            this.scenarioId = null;
            this.launching.set(false);
          } else if (!this.applyScenario(scenario)) {
            this.scenarioId = null;
            this.launching.set(false);
          }
        }

        this.loadFhirPatients(sandbox, loadId);
        if (this.selectedPatient()?.id) {
          this.loadFhirEncounters(sandbox, loadId, this.selectedPatient()?.id);
        }
        this.loadFhirLocations(sandbox, loadId);
        if (this.scenarioId) this.launchApplication();
      },
      error: (err) => {
        if (loadId !== this.sandboxLoadId) return;
        this.launching.set(false);
        this.loadingPatients.set(false);
        this.applications.set([]);
        this.personas.set([]);
        this.toast.error(err?.error?.error || 'Failed to load launch configuration.');
      },
    });

    this.cdsHooksService.getEndpoints(sandbox.sandboxId).subscribe({
      next: (res) => {
        if (loadId !== this.sandboxLoadId) return;
        this.cdsEndpoints.set(res?.endpoints || []);
      },
      error: () => {
        if (loadId !== this.sandboxLoadId) return;
        this.cdsEndpoints.set([]);
      },
    });
  }

  private clearLaunchContext(): void {
    this.sandboxLoadId += 1;
    this.clinicalContextLoadId += 1;
    this.encounterLoadId += 1;
    this.launchLoadId += 1;
    this.scenarioId = null;
    this.needPatientBanner = true;
    this.clearSelections();
    this.launching.set(false);
  }

  private clearSelections(): void {
    this.cdsLoadId += 1;
    this.encounterLoadId += 1;
    this.launchLoadId += 1;
    this.evaluatingCds.set(false);
    this.applications.set([]);
    this.personas.set([]);
    this.clinicalLoadError.set(null);
    this.needPatientBanner = true;
    this.selectedApplication.set(null);
    this.selectedPersona.set(null);
    this.selectedPatient.set(null);
    this.selectedEncounter.set(null);
    this.selectedLocation.set(null);
    this.patientConditions.set([]);
    this.patientAllergies.set([]);
    this.patients.set([]);
    this.encounters.set([]);
    this.locations.set([]);
    this.cdsEndpoints.set([]);
    this.cdsCards.set([]);
    this.patientSearchQuery.set('');
    this.customCdsServiceUrl.set('');
    this.loadingPatients.set(false);
    this.iframeSrc.set(null);
    this.rawLaunchUrl.set(null);
    this.activeLaunchToken.set(null);
    this.simulatedIdTokenPayload.set({});
    this.simulatedTimelineEvents.set([]);
    this.showPatientModal.set(false);
    this.showEncounterModal.set(false);
    this.showLocationModal.set(false);
    this.showInspectorModal.set(false);
  }

  private applyScenario(scenario: LaunchScenario): boolean {
    const application = scenario.applicationId
      ? this.applications().find((item) => item.id === scenario.applicationId)
      : this.applications()[0];
    const persona = scenario.userPersonaId
      ? this.personas().find((item) => item.id === scenario.userPersonaId)
      : this.personas()[0];
    this.selectedApplication.set(application || null);
    this.selectedPersona.set(persona || null);
    if (!application) {
      this.toast.error('The scenario application is unavailable. Select an available application.');
      return false;
    }
    if (scenario.userPersonaId && !persona) {
      this.toast.error('The scenario persona is unavailable. Select an available persona.');
      return false;
    }
    this.selectedPatient.set(scenario.patientFhirId ? {
      id: scenario.patientFhirId,
      name: scenario.patientName || scenario.patientFhirId,
      gender: '',
      birthDate: '',
      mrn: '',
    } : null);
    this.selectedEncounter.set(scenario.encounterFhirId ? {
      id: scenario.encounterFhirId,
      class: '',
      status: '',
      displayName: scenario.encounterFhirId,
    } : null);
    this.selectedLocation.set(scenario.locationFhirId ? {
      id: scenario.locationFhirId,
      name: scenario.locationFhirId,
      status: '',
    } : null);
    this.patientConditions.set([]);
    this.patientAllergies.set([]);
    this.needPatientBanner = scenario.needPatientBanner !== false;
    const sandbox = this.sandboxService.activeSandbox();
    if (sandbox && scenario.patientFhirId) this.loadClinicalContext(sandbox, scenario.patientFhirId);
    return true;
  }

  public loadFhirPatients(sandbox: Sandbox, loadId = this.sandboxLoadId): void {
    this.loadingPatients.set(true);
    this.clinicalLoadError.set(null);
    this.fhirService.search(sandbox.sandboxId, sandbox.fhirVersion, 'Patient', { _count: 20 }).subscribe({
      next: (bundle) => {
        if (loadId !== this.sandboxLoadId) return;
        const mapped = (bundle.entry ?? []).flatMap((entry) => {
          const patient = this.mapPatient(entry.resource);
          return patient ? [patient] : [];
        });
        this.patients.set(mapped);
        this.loadingPatients.set(false);
        const current = this.selectedPatient();
        const match = current ? mapped.find((item) => item.id === current.id) : undefined;
        if (this.scenarioId) {
          if (match) this.selectedPatient.set(match);
          return;
        }
        const patient = mapped[0] ?? null;
        this.selectedPatient.set(patient);
        if (patient) {
          this.loadClinicalContext(sandbox, patient.id);
          this.loadFhirEncounters(sandbox, loadId, patient.id);
        } else {
          this.patientConditions.set([]);
          this.patientAllergies.set([]);
          this.loadFhirEncounters(sandbox, loadId);
        }
      },
      error: () => {
        if (loadId !== this.sandboxLoadId) return;
        this.loadingPatients.set(false);
        this.clinicalLoadError.set('Unable to load patients from this sandbox.');
        if (!this.scenarioId) {
          this.patients.set([]);
          this.selectedPatient.set(null);
          this.patientConditions.set([]);
          this.patientAllergies.set([]);
        }
      },
    });
  }

  public loadFhirEncounters(
    sandbox: Sandbox,
    loadId = this.sandboxLoadId,
    patientId?: string,
    onSettled?: () => void,
  ): void {
    const encounterLoadId = ++this.encounterLoadId;
    const params: Record<string, string | number> = { _count: 10 };
    if (patientId) params['patient'] = patientId;
    this.fhirService.search(sandbox.sandboxId, sandbox.fhirVersion, 'Encounter', params).subscribe({
      next: (bundle) => {
        if (loadId !== this.sandboxLoadId || encounterLoadId !== this.encounterLoadId) return;
        const mapped = (bundle.entry ?? []).flatMap((entry) => {
          const encounter = this.mapEncounter(entry.resource);
          return encounter ? [encounter] : [];
        });
        this.encounters.set(mapped);
        const current = this.selectedEncounter();
        const match = current ? mapped.find((item) => item.id === current.id) : undefined;
        if (this.scenarioId) {
          if (match) this.selectedEncounter.set(match);
        } else {
          this.selectedEncounter.set(mapped[0] ?? null);
        }
        onSettled?.();
      },
      error: () => {
        if (loadId !== this.sandboxLoadId || encounterLoadId !== this.encounterLoadId) return;
        if (!this.scenarioId) {
          this.encounters.set([]);
          this.selectedEncounter.set(null);
        }
        onSettled?.();
      },
    });
  }

  public loadFhirLocations(sandbox: Sandbox, loadId = this.sandboxLoadId): void {
    this.fhirService.search(sandbox.sandboxId, sandbox.fhirVersion, 'Location', { _count: 10 }).subscribe({
      next: (bundle) => {
        if (loadId !== this.sandboxLoadId) return;
        const mapped = (bundle.entry ?? []).flatMap((entry) => {
          const location = this.mapLocation(entry.resource);
          return location ? [location] : [];
        });
        this.locations.set(mapped);
        const current = this.selectedLocation();
        const match = current ? mapped.find((item) => item.id === current.id) : undefined;
        if (this.scenarioId) {
          if (match) this.selectedLocation.set(match);
          return;
        }
        this.selectedLocation.set(mapped[0] ?? null);
      },
      error: () => {
        if (loadId !== this.sandboxLoadId) return;
        if (!this.scenarioId) {
          this.locations.set([]);
          this.selectedLocation.set(null);
        }
      },
    });
  }

  public selectPatient(patient: PatientSummary): void {
    this.selectedPatient.set(patient);
    this.selectedEncounter.set(null);
    this.resetCdsCards();
    this.showPatientModal.set(false);
    const active = this.sandboxService.activeSandbox();
    if (active) {
      this.loadClinicalContext(active, patient.id);
      this.loadFhirEncounters(active, this.sandboxLoadId, patient.id, () => {
        if (this.selectedApplication()) this.launchApplication();
      });
      return;
    }
    if (this.selectedApplication()) {
      this.launchApplication();
    }
  }

  public selectEncounter(encounter: EncounterSummary): void {
    this.selectedEncounter.set(encounter);
    this.resetCdsCards();
    this.showEncounterModal.set(false);
    if (this.selectedApplication()) {
      this.launchApplication();
    }
  }

  public selectLocation(location: LocationSummary): void {
    this.selectedLocation.set(location);
    this.resetCdsCards();
    this.showLocationModal.set(false);
    if (this.selectedApplication()) {
      this.launchApplication();
    }
  }

  public compareSandboxes(left: Sandbox | null, right: Sandbox | null): boolean {
    return left?.sandboxId === right?.sandboxId;
  }

  public authHasDataManager(): boolean {
    return this.auth.hasPermission('data_manager');
  }

  private resetCdsCards(): void {
    this.cdsLoadId += 1;
    this.cdsCards.set([]);
    this.evaluatingCds.set(false);
  }

  public selectCdsEndpoint(url: string): void {
    this.customCdsServiceUrl.set(url);
  }

  public loadClinicalContext(sandbox: Sandbox, patientId: string): void {
    const sandboxLoadId = this.sandboxLoadId;
    const contextLoadId = ++this.clinicalContextLoadId;
    this.clinicalLoadError.set(null);
    this.patientConditions.set([]);
    this.patientAllergies.set([]);
    const current = () => sandboxLoadId === this.sandboxLoadId && contextLoadId === this.clinicalContextLoadId;

    this.fhirService.search(sandbox.sandboxId, sandbox.fhirVersion, 'Condition', { patient: patientId }).subscribe({
      next: (bundle) => {
        if (!current()) return;
        this.patientConditions.set((bundle.entry ?? []).flatMap((entry) => {
          const display = this.codeDisplay(entry.resource, 'Condition');
          return display ? [display] : [];
        }));
      },
      error: () => {
        if (!current()) return;
        this.patientConditions.set([]);
        this.clinicalLoadError.set('Unable to load conditions for the selected patient.');
      },
    });

    this.fhirService.search(sandbox.sandboxId, sandbox.fhirVersion, 'AllergyIntolerance', { patient: patientId }).subscribe({
      next: (bundle) => {
        if (!current()) return;
        this.patientAllergies.set((bundle.entry ?? []).flatMap((entry) => {
          const display = this.codeDisplay(entry.resource, 'AllergyIntolerance');
          return display ? [display] : [];
        }));
      },
      error: () => {
        if (!current()) return;
        this.patientAllergies.set([]);
        this.clinicalLoadError.set('Unable to load allergies for the selected patient.');
      },
    });
  }

  public launchApplication(): void {
    const activeSandbox = this.sandboxService.activeSandbox();
    const application = this.selectedApplication();
    if (!activeSandbox || !application) {
      this.launching.set(false);
      return;
    }

    const loadId = this.sandboxLoadId;
    const launchId = ++this.launchLoadId;
    this.launching.set(true);
    const patient = this.selectedPatient();
    const encounter = this.selectedEncounter();
    const location = this.selectedLocation();
    const persona = this.selectedPersona();
    const fhirContext = [
      { type: 'Patient', id: patient?.id },
      { type: 'Encounter', id: encounter?.id },
      { type: 'Location', id: location?.id },
    ].filter((item): item is { type: string; id: string } => Boolean(item.id))
      .map((item) => ({ type: item.type, reference: `${item.type}/${item.id}` }));

    this.scenariosService
      .createLaunchContext(activeSandbox.sandboxId, {
        patientFhirId: patient?.id || null,
        patientName: patient?.name || null,
        encounterFhirId: encounter?.id || null,
        locationFhirId: location?.id || null,
        userPersonaId: persona?.id || null,
        applicationId: application.id,
        clientId: application.clientId,
        scope: application.scope,
        fhirContext,
        needPatientBanner: this.needPatientBanner,
      })
      .subscribe({
        next: (ctx) => {
          if (loadId !== this.sandboxLoadId || launchId !== this.launchLoadId) return;
          this.activeLaunchToken.set(ctx.launch);
          const launchUrl = new URL(application.launchUri, window.location.origin);
          launchUrl.searchParams.set('iss', ctx.iss);
          launchUrl.searchParams.set('launch', ctx.launch);

          const urlStr = launchUrl.toString();
          this.rawLaunchUrl.set(urlStr);
          this.iframeSrc.set(this.sanitizer.bypassSecurityTrustResourceUrl(urlStr));
          this.launching.set(false);

          this.simulatedIdTokenPayload.set({
            iss: new URL(ctx.iss).origin,
            sub: persona?.personaUserId,
            aud: application.clientId,
            fhirUser: persona ? `${persona.fhirResourceType}/${persona.fhirResourceId}` : undefined,
            patient: patient?.id,
            encounter: encounter?.id,
            location: location?.id,
            fhirContext,
            iat: Math.floor(Date.now() / 1000),
            exp: Math.floor(Date.now() / 1000) + 3600,
          });

          this.simulatedTimelineEvents.set([
            {
              step: '1. Launch Context Minted',
              time: new Date().toLocaleTimeString(),
              detail: `Minted launch token '${ctx.launch.substring(0, 8)}...'${patient ? ` for patient ${patient.id}` : ''}${persona ? ` and practitioner ${persona.personaName}` : ''}`,
              status: 'success',
            },
            {
              step: '2. Application Launch Requested',
              time: new Date().toLocaleTimeString(),
              detail: `Opened ${application.launchUri} with iss=${ctx.iss}`,
              status: 'success',
            },
            {
              step: '3. SMART v2 Discovery',
              time: 'Pending',
              detail: 'The application fetches /.well-known/smart-configuration after it loads.',
              status: 'pending',
            },
            {
              step: '4. OAuth Authorization Code & Token Exchange',
              time: 'Pending',
              detail: `Authorizes with scope: ${application.scope}`,
              status: 'pending',
            },
          ]);

          if (this.launchMode() === 'popup') {
            window.open(urlStr, '_blank', 'noopener,noreferrer');
          }
        },
        error: (err) => {
          if (loadId !== this.sandboxLoadId || launchId !== this.launchLoadId) return;
          console.error('Launch failed:', err);
          this.toast.error(err?.error?.error || err?.message || 'Failed to launch application.');
          this.launching.set(false);
        },
      });
  }

  public evaluateCdsHooks(): void {
    const activeSandbox = this.sandboxService.activeSandbox();
    if (!activeSandbox) return;
    const serviceUrl = this.customCdsServiceUrl() || this.cdsEndpoints()[0]?.url;
    if (!serviceUrl) {
      this.evaluatingCds.set(false);
      return;
    }
    const requestId = ++this.cdsLoadId;
    this.evaluatingCds.set(true);
    this.cdsCards.set([]);

    const patient = this.selectedPatient();
    const encounter = this.selectedEncounter();
    const persona = this.selectedPersona();

    this.cdsHooksService
      .invokeHookProxy(activeSandbox.sandboxId, {
        serviceUrl,
        hook: this.selectedCdsHook(),
        hookInstance: `hook-${Date.now()}`,
        context: {
          userId: persona?.personaUserId,
          patientId: patient?.id,
          encounterId: encounter?.id,
        },
      })
      .subscribe({
        next: (res) => {
          if (requestId !== this.cdsLoadId) return;
          this.cdsCards.set(res?.cards || []);
          this.evaluatingCds.set(false);
        },
        error: (err) => {
          if (requestId !== this.cdsLoadId) return;
          this.cdsCards.set([
            {
              summary: 'CDS Hook Evaluation Error',
              detail: err?.error?.message || err?.message || 'Unable to invoke remote CDS service',
              indicator: 'warning',
              source: { label: 'FHIR Studio Gateway' },
            },
          ]);
          this.evaluatingCds.set(false);
        },
      });
  }

  private mapPatient(resource: unknown): PatientSummary | null {
    if (!resource || typeof resource !== 'object') return null;
    const patient = resource as {
      resourceType?: string;
      id?: string;
      name?: FhirHumanName[];
      gender?: string;
      birthDate?: string;
      identifier?: Array<{ value?: string }>;
    };
    if (patient.resourceType !== 'Patient' || !patient.id) return null;
    const name = patient.name?.find((item) => item.use === 'official') || patient.name?.[0];
    const display = name
      ? (name.text || `${name.prefix?.join(' ') || ''} ${name.given?.join(' ') || ''} ${name.family || ''} ${name.suffix?.join(' ') || ''}`).replace(/\s+/g, ' ').trim()
      : '';
    const birthDate = patient.birthDate || '';
    return {
      id: patient.id,
      name: display || `Patient ${patient.id}`,
      gender: patient.gender || '',
      birthDate,
      mrn: patient.identifier?.[0]?.value || '',
      age: birthDate ? this.calculateAge(birthDate) : undefined,
    };
  }

  private mapEncounter(resource: unknown): EncounterSummary | null {
    if (!resource || typeof resource !== 'object') return null;
    const encounter = resource as {
      resourceType?: string;
      id?: string;
      class?: { code?: string; display?: string } | Array<{ coding?: Array<{ code?: string; display?: string }>; text?: string }>;
      status?: string;
      type?: Array<FhirCodeable>;
    };
    if (encounter.resourceType !== 'Encounter' || !encounter.id) return null;
    const type = encounter.type?.[0]?.text || encounter.type?.[0]?.coding?.[0]?.display || '';
    const encounterClass = Array.isArray(encounter.class)
      ? (encounter.class[0]?.text || encounter.class[0]?.coding?.[0]?.display || encounter.class[0]?.coding?.[0]?.code || '')
      : (encounter.class?.code || encounter.class?.display || '');
    return {
      id: encounter.id,
      class: encounterClass,
      status: encounter.status || '',
      type,
      displayName: type ? `${type} (${encounter.id})` : `Encounter ${encounter.id}`,
    };
  }

  private mapLocation(resource: unknown): LocationSummary | null {
    if (!resource || typeof resource !== 'object') return null;
    const location = resource as {
      resourceType?: string;
      id?: string;
      name?: string;
      status?: string;
      type?: Array<{ text?: string }>;
    };
    if (location.resourceType !== 'Location' || !location.id) return null;
    return {
      id: location.id,
      name: location.name || `Location ${location.id}`,
      status: location.status || '',
      type: location.type?.[0]?.text || '',
    };
  }

  private codeDisplay(resource: unknown, resourceType: string): string | null {
    if (!resource || typeof resource !== 'object') return null;
    const coded = resource as { resourceType?: string; code?: FhirCodeable };
    if (coded.resourceType !== resourceType) return null;
    return coded.code?.text || coded.code?.coding?.[0]?.display || resourceType;
  }

  private calculateAge(dobStr: string): number | undefined {
    const birth = new Date(dobStr);
    if (Number.isNaN(birth.getTime())) return undefined;
    const diffMs = Date.now() - birth.getTime();
    if (diffMs < 0) return undefined;
    const ageDate = new Date(diffMs);
    return ageDate.getUTCFullYear() - 1970;
  }
}
