// Author: Preston Lee

import { Component, OnInit, inject, signal, computed, effect, untracked } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { Router } from '@angular/router';
import { finalize, forkJoin, map, switchMap } from 'rxjs';
import { SandboxService } from '../core/services/sandbox.service.js';
import { ScenariosService, type LaunchScenario } from '../core/services/scenarios.service.js';
import { ApplicationsService, type SmartApplication } from '../core/services/applications.service.js';
import { PersonasService, type UserPersona } from '../core/services/personas.service.js';
import { ToastService } from '../core/services/toast.service.js';
import { FhirResourceSearchInputComponent, type FhirResourceSearchResult } from '../shared/fhir-resource-search-input/fhir-resource-search-input.component.js';

type ScenarioSortField = 'title' | 'createdAt' | 'updatedAt';

@Component({
  selector: 'app-scenarios-manager',
  standalone: true,
  imports: [CommonModule, FormsModule, FhirResourceSearchInputComponent],
  templateUrl: './scenarios-manager.component.html',
})
export class ScenariosManagerComponent implements OnInit {
  private readonly toast = inject(ToastService);
  public readonly sandboxService = inject(SandboxService);
  public readonly scenariosService = inject(ScenariosService);
  public readonly applicationsService = inject(ApplicationsService);
  public readonly personasService = inject(PersonasService);
  private readonly router = inject(Router);

  public readonly scenarios = signal<LaunchScenario[]>([]);
  public readonly applications = signal<SmartApplication[]>([]);
  public readonly personas = signal<UserPersona[]>([]);
  public readonly loading = signal<boolean>(false);
  public readonly errorMessage = signal<string | null>(null);
  public readonly formError = signal<string | null>(null);

  public readonly search = signal('');
  public readonly applicationFilter = signal('all');
  public readonly personaFilter = signal('all');
  public readonly sortBy = signal<ScenarioSortField>('title');
  public readonly sortOrder = signal<'asc' | 'desc'>('asc');

  public readonly filteredScenarios = computed(() => {
    const query = this.search().trim().toLowerCase();
    const application = this.applicationFilter();
    const persona = this.personaFilter();
    const field = this.sortBy();
    const order = this.sortOrder() === 'asc' ? 1 : -1;

    return this.scenarios().filter((scenario) => {
      if (application !== 'all' && (scenario.applicationId || 'default') !== application) return false;
      if (persona !== 'all' && (scenario.userPersonaId || 'default') !== persona) return false;
      if (!query) return true;

      return [
        scenario.title,
        scenario.description,
        scenario.application?.clientName || 'Default Application',
        scenario.userPersona?.personaName || 'Default Practitioner',
        scenario.patientName || scenario.patientFhirId || 'No patient',
        scenario.patientFhirId,
      ].some((value) => value?.toLowerCase().includes(query));
    }).sort((a, b) => {
      const comparison = field === 'title'
        ? a.title.localeCompare(b.title, undefined, { sensitivity: 'base', numeric: true })
        : new Date(a[field]).getTime() - new Date(b[field]).getTime();
      return comparison * order;
    });
  });

  public readonly hasActiveFilters = computed(() =>
    this.search().trim().length > 0 || this.applicationFilter() !== 'all' || this.personaFilter() !== 'all',
  );

  public readonly showScenarioModal = signal<boolean>(false);
  public readonly editingScenarioId = signal<string | null>(null);
  public readonly saving = signal<boolean>(false);
  public readonly launchingScenarioId = signal<string | null>(null);
  public scenarioForm = this.emptyScenarioForm();
  private loadId = 0;

  constructor() {
    effect(() => {
      const active = this.sandboxService.activeSandbox();
      untracked(() => {
        this.closeScenarioModal();
        this.resetFilters();
        if (active) {
          this.loadData(active.sandboxId);
        } else {
          this.loadId += 1;
          this.scenarios.set([]);
          this.applications.set([]);
          this.personas.set([]);
          this.loading.set(false);
          this.errorMessage.set(null);
        }
      });
    });
  }

  ngOnInit(): void {
    if (this.sandboxService.sandboxes().length === 0) {
      this.sandboxService.getSandboxes().subscribe();
    }
  }

  public resetFilters(): void {
    this.search.set('');
    this.applicationFilter.set('all');
    this.personaFilter.set('all');
    this.sortBy.set('title');
    this.sortOrder.set('asc');
  }

  public toggleSortOrder(): void {
    this.sortOrder.update((order) => order === 'asc' ? 'desc' : 'asc');
  }

  public loadData(sandboxId?: string): void {
    const targetId = sandboxId || this.sandboxService.activeSandbox()?.sandboxId;
    if (!targetId) return;

    const loadId = ++this.loadId;
    this.loading.set(true);

    this.scenariosService.getScenarios(targetId).subscribe({
      next: (res) => {
        if (loadId !== this.loadId) return;
        this.scenarios.set(res?.scenarios || []);
        this.errorMessage.set(null);
        this.loading.set(false);
      },
      error: (err) => {
        if (loadId !== this.loadId) return;
        this.scenarios.set([]);
        this.errorMessage.set(err?.error?.error || 'Failed to load launch scenarios.');
        this.loading.set(false);
      },
    });

    this.applicationsService.getSandboxApplications(targetId).subscribe({
      next: (res) => {
        if (loadId !== this.loadId) return;
        this.applications.set(res?.applications || []);
      },
      error: () => {
        if (loadId !== this.loadId) return;
        this.applications.set([]);
      },
    });

    this.personasService.getPersonas(targetId).subscribe({
      next: (res) => {
        if (loadId !== this.loadId) return;
        this.personas.set(res?.personas || []);
      },
      error: () => {
        if (loadId !== this.loadId) return;
        this.personas.set([]);
      },
    });
  }

  private emptyScenarioForm() {
    return {
      title: '',
      description: '',
      applicationId: this.applications()[0]?.id || '',
      userPersonaId: this.personas()[0]?.id || '',
      patientFhirId: '',
      patientName: '',
      encounterFhirId: '',
      intent: '',
    };
  }

  public openCreateScenario(): void {
    this.scenarioForm = this.emptyScenarioForm();
    this.editingScenarioId.set(null);
    this.formError.set(null);
    this.showScenarioModal.set(true);
  }

  public openEditScenario(scenario: LaunchScenario): void {
    this.scenarioForm = {
      title: scenario.title,
      description: scenario.description ?? '',
      applicationId: scenario.applicationId ?? '',
      userPersonaId: scenario.userPersonaId ?? '',
      patientFhirId: scenario.patientFhirId ?? '',
      patientName: scenario.patientName ?? '',
      encounterFhirId: scenario.encounterFhirId ?? '',
      intent: scenario.intent ?? '',
    };
    this.editingScenarioId.set(scenario.id);
    this.formError.set(null);
    this.showScenarioModal.set(true);
  }

  public closeScenarioModal(): void {
    this.showScenarioModal.set(false);
    this.editingScenarioId.set(null);
    this.formError.set(null);
  }

  public selectPatient(patient: FhirResourceSearchResult): void {
    this.scenarioForm.patientFhirId = patient.id;
    this.scenarioForm.patientName = patient.name;
  }

  public saveScenario(): void {
    if (this.saving()) return;
    this.formError.set(null);
    const current = this.sandboxService.activeSandbox();
    if (!current) return;
    const title = this.scenarioForm.title.trim();
    if (!title) {
      this.formError.set('Title is required.');
      return;
    }

    const scenarioId = this.editingScenarioId();
    const data: Partial<LaunchScenario> = {
      title,
      description: this.scenarioForm.description || null,
      applicationId: this.scenarioForm.applicationId || null,
      userPersonaId: this.scenarioForm.userPersonaId || null,
      patientFhirId: this.scenarioForm.patientFhirId || null,
      patientName: this.scenarioForm.patientName || null,
      encounterFhirId: this.scenarioForm.encounterFhirId || null,
      intent: this.scenarioForm.intent || null,
    };
    const request = scenarioId
      ? this.scenariosService.updateScenario(current.sandboxId, scenarioId, data)
      : this.scenariosService.createScenario(current.sandboxId, data);

    this.saving.set(true);
    request.subscribe({
      next: () => {
        this.saving.set(false);
        this.closeScenarioModal();
        this.toast.success(`Scenario '${title}' ${scenarioId ? 'updated' : 'created'} successfully.`);
        if (this.sandboxService.activeSandbox()?.sandboxId === current.sandboxId) {
          this.loadData(current.sandboxId);
        }
      },
      error: (err) => {
        this.saving.set(false);
        this.formError.set(err?.error?.error || `Failed to ${scenarioId ? 'update' : 'create'} scenario.`);
      },
    });
  }

  public runScenario(scenario: LaunchScenario): void {
    const current = this.sandboxService.activeSandbox();
    if (!current) return;
    this.router.navigate(['/ehr-simulator'], {
      queryParams: {
        sandbox: current.sandboxId,
        scenario: scenario.id,
      },
    });
  }

  public launchStandalone(scenario: LaunchScenario): void {
    const sandbox = this.sandboxService.activeSandbox();
    if (!sandbox || this.launchingScenarioId()) return;

    // Open during the click so browsers do not block the tab after the HTTP request.
    const launchWindow = window.open('about:blank', '_blank');
    if (!launchWindow) {
      this.toast.error('Allow pop-ups to launch this scenario in a new tab.');
      return;
    }
    launchWindow.opener = null;
    this.launchingScenarioId.set(scenario.id);

    forkJoin({
      applications: this.applicationsService.getSandboxApplications(sandbox.sandboxId),
      personas: this.personasService.getPersonas(sandbox.sandboxId),
    }).pipe(
      switchMap(({ applications, personas }) => {
        const application = scenario.applicationId
          ? applications.applications.find((item) => item.id === scenario.applicationId)
          : applications.applications[0];
        const persona = scenario.userPersonaId
          ? personas.personas.find((item) => item.id === scenario.userPersonaId)
          : personas.personas[0];
        if (!application) throw new Error('The scenario application is unavailable. Select an available application.');
        if (scenario.userPersonaId && !persona) throw new Error('The scenario persona is unavailable. Select an available persona.');

        const launchUrl = new URL(application.launchUri, window.location.origin);
        return this.scenariosService.createLaunchContext(sandbox.sandboxId, {
          applicationId: application.id,
          clientId: application.clientId,
          scope: application.scope,
          userPersonaId: persona?.id || null,
          patientFhirId: scenario.patientFhirId,
          patientName: scenario.patientName,
          encounterFhirId: scenario.encounterFhirId,
          locationFhirId: scenario.locationFhirId,
          needPatientBanner: scenario.needPatientBanner !== false,
          fhirContext: [
            { type: 'Patient', id: scenario.patientFhirId },
            { type: 'Encounter', id: scenario.encounterFhirId },
            { type: 'Location', id: scenario.locationFhirId },
          ].filter((item) => item.id).map((item) => ({ type: item.type, reference: `${item.type}/${item.id}` })),
        }).pipe(map((context) => {
          launchUrl.searchParams.set('iss', context.iss);
          launchUrl.searchParams.set('launch', context.launch);
          return launchUrl.toString();
        }));
      }),
      finalize(() => this.launchingScenarioId.set(null)),
    ).subscribe({
      next: (url) => {
        if (!launchWindow.closed) launchWindow.location.replace(url);
      },
      error: (err) => {
        launchWindow.close();
        this.toast.error(err?.error?.error || err?.message || 'Failed to launch scenario.');
      },
    });
  }

  public deleteScenario(scenario: LaunchScenario): void {
    const current = this.sandboxService.activeSandbox();
    if (!current) return;
    if (confirm(`Are you sure you want to delete scenario '${scenario.title}'?`)) {
      this.scenariosService.deleteScenario(current.sandboxId, scenario.id).subscribe({
        next: () => {
          this.toast.success(`Scenario '${scenario.title}' deleted.`);
          this.loadData(current.sandboxId);
        },
        error: (err) => {
          this.toast.error(err?.error?.error || 'Failed to delete scenario.');
        },
      });
    }
  }
}
