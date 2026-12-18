// Author: Preston Lee

import { Component, OnInit, inject, signal, computed, DestroyRef } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { Subject, of } from 'rxjs';
import { debounceTime, distinctUntilChanged, switchMap, catchError } from 'rxjs/operators';
import { SandboxService, type Sandbox, type SandboxCollaborator } from '../core/services/sandbox.service.js';
import { AuthService } from '../core/services/auth.service.js';
import { FhirReleasesService, type FhirReleaseId } from '../core/services/fhir-releases.service.js';
import { ToastService } from '../core/services/toast.service.js';
import { DeployConfigKeys, readDeployConfigUrl } from '../core/deploy-config.lib.js';
import type { SandboxCollaboratorRole } from '@fhir-studio/core';

export type SandboxSortField = 'name' | 'sandboxId' | 'fhirVersion' | 'createdAt' | 'lastAccessedAt';
export type SandboxAccessFilter = 'all' | 'secured' | 'open';
export type SandboxVisibilityFilter = 'all' | 'PUBLIC' | 'PRIVATE';

@Component({
  selector: 'app-sandboxes-list',
  standalone: true,
  imports: [CommonModule, FormsModule, RouterLink],
  templateUrl: './sandboxes-list.component.html',
  styleUrls: ['./sandboxes-list.component.scss'],
})
export class SandboxesListComponent implements OnInit {
  public readonly sandboxService = inject(SandboxService);
  public readonly auth = inject(AuthService);
  public readonly fhirReleases = inject(FhirReleasesService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly toast = inject(ToastService);

  public readonly sandboxes = this.sandboxService.sandboxes;
  public readonly loading = signal<boolean>(false);
  public readonly errorMessage = signal<string | null>(null);
  public readonly formError = signal<string | null>(null);

  // Search, filter & sort
  public readonly search = signal<string>('');
  public readonly fhirVersionFilter = signal<'all' | FhirReleaseId>('all');
  public readonly accessFilter = signal<SandboxAccessFilter>('all');
  public readonly visibilityFilter = signal<SandboxVisibilityFilter>('all');
  public readonly sortBy = signal<SandboxSortField>('name');
  public readonly sortOrder = signal<'asc' | 'desc'>('asc');

  // Slug validation and auto-generation state
  public readonly slugManuallyEdited = signal<boolean>(false);
  public readonly slugChecking = signal<boolean>(false);
  public readonly slugAvailable = signal<boolean | null>(null);
  public readonly slugValidationMessage = signal<string | null>(null);
  private readonly slugSubject = new Subject<string>();
  private seedPollTimer: ReturnType<typeof setInterval> | null = null;
  private readonly seedPollInFlight = new Set<string>();
  private readonly seedPollFailures = new Map<string, number>();
  private readonly seedPollStopped = new Set<string>();
  private destroyed = false;

  // New Sandbox Form
  public readonly showCreateModal = signal<boolean>(false);
  public newSandbox = {
    name: '',
    sandboxId: '',
    description: '',
    fhirVersion: 'R4' as FhirReleaseId,
    allowOpenAccess: false,
    visibility: 'PRIVATE' as 'PUBLIC' | 'PRIVATE',
    seedData: false,
  };

  // Collaborator Modal
  public readonly showCollaboratorModal = signal<boolean>(false);
  public readonly selectedSandboxForCollab = signal<Sandbox | null>(null);
  public newCollaboratorEmail = '';
  public newCollaboratorRole: Exclude<SandboxCollaboratorRole, 'OWNER'> = 'READ_WRITE';

  // Sandbox Settings Modal
  public readonly showSettingsModal = signal<boolean>(false);
  public readonly selectedSandboxForSettings = signal<Sandbox | null>(null);
  public readonly settingsAccessEndpoint = computed(() => {
    const sandbox = this.selectedSandboxForSettings();
    if (!sandbox) return '';
    const baseUrl = readDeployConfigUrl(DeployConfigKeys.PUBLIC_API_BASE_URL);
    return `${baseUrl}/api/sandboxes/${sandbox.sandboxId}/fhir/${sandbox.fhirVersion.toLowerCase()}`;
  });
  public readonly savingSettings = signal<boolean>(false);
  public settingsForm = {
    name: '',
    description: '',
    allowOpenAccess: false,
    visibility: 'PRIVATE' as 'PUBLIC' | 'PRIVATE',
  };

  public readonly enabledReleases = this.fhirReleases.enabledReleases;

  public readonly filteredSandboxes = computed(() => {
    let list = this.sandboxes();
    const query = this.search().trim().toLowerCase();
    const fhirFilter = this.fhirVersionFilter();
    const access = this.accessFilter();
    const visibility = this.visibilityFilter();

    if (query) {
      list = list.filter((s) => {
        const name = s.name.toLowerCase();
        const slug = s.sandboxId.toLowerCase();
        const desc = (s.description || '').toLowerCase();
        return name.includes(query) || slug.includes(query) || desc.includes(query);
      });
    }

    if (fhirFilter !== 'all') {
      list = list.filter((s) => s.fhirVersion === fhirFilter);
    }

    if (access === 'secured') {
      list = list.filter((s) => !s.allowOpenAccess);
    } else if (access === 'open') {
      list = list.filter((s) => s.allowOpenAccess);
    }

    if (visibility !== 'all') {
      list = list.filter((s) => s.visibility === visibility);
    }

    const field = this.sortBy();
    const order = this.sortOrder() === 'asc' ? 1 : -1;

    return [...list].sort((a, b) => {
      let valA: string | number = '';
      let valB: string | number = '';

      switch (field) {
        case 'name':
          valA = a.name.toLowerCase();
          valB = b.name.toLowerCase();
          break;
        case 'sandboxId':
          valA = a.sandboxId.toLowerCase();
          valB = b.sandboxId.toLowerCase();
          break;
        case 'fhirVersion':
          valA = a.fhirVersion;
          valB = b.fhirVersion;
          break;
        case 'createdAt':
          valA = a.createdAt || '';
          valB = b.createdAt || '';
          break;
        case 'lastAccessedAt':
          valA = a.lastAccessedAt || '';
          valB = b.lastAccessedAt || '';
          break;
      }

      if (valA < valB) return -1 * order;
      if (valA > valB) return 1 * order;
      return 0;
    });
  });

  public readonly hasActiveFilters = computed(
    () =>
      this.search().trim().length > 0 ||
      this.fhirVersionFilter() !== 'all' ||
      this.accessFilter() !== 'all' ||
      this.visibilityFilter() !== 'all',
  );

  constructor() {
    this.slugSubject
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        debounceTime(250),
        distinctUntilChanged(),
        switchMap((rawSlug) => {
          const cleaned = this.slugify(rawSlug);
          if (!cleaned) {
            this.slugChecking.set(false);
            this.slugAvailable.set(null);
            this.slugValidationMessage.set(null);
            return of(null);
          }

          if (cleaned.length < 2) {
            this.slugChecking.set(false);
            this.slugAvailable.set(false);
            this.slugValidationMessage.set('Sandbox ID must be at least 2 characters long.');
            return of(null);
          }

          this.slugChecking.set(true);
          return this.sandboxService.checkSlugAvailability(cleaned).pipe(
            catchError((err) =>
              of({
                available: false,
                slug: cleaned,
                reason: err?.error?.error || 'Failed to check availability.',
              }),
            ),
          );
        }),
      )
      .subscribe((res) => {
        this.slugChecking.set(false);
        if (res) {
          this.slugAvailable.set(res.available);
          this.slugValidationMessage.set(
            res.reason || (res.available ? 'Sandbox ID is available.' : 'Sandbox ID is unavailable.'),
          );
        }
      });
    this.destroyRef.onDestroy(() => {
      this.destroyed = true;
      this.stopSeedPolling();
    });
  }

  ngOnInit(): void {
    this.fhirReleases.ensureLoaded().subscribe({
      next: () => {
        const enabled = this.fhirReleases.enabledReleases();
        if (enabled.length > 0 && !enabled.includes(this.newSandbox.fhirVersion)) {
          this.newSandbox.fhirVersion = enabled[0];
        }
      },
    });
    this.loadSandboxes();
  }

  public loadSandboxes(): void {
    this.loading.set(true);
    this.sandboxService.getSandboxes().subscribe({
      next: () => {
        if (this.destroyed) return;
        this.errorMessage.set(null);
        this.loading.set(false);
        this.seedPollStopped.clear();
        this.syncSeedPolling();
        const selected = this.selectedSandboxForCollab();
        if (selected) {
          const updated = this.sandboxes().find(sandbox => sandbox.id === selected.id);
          this.selectedSandboxForCollab.set(updated || null);
        }
      },
      error: (err) => {
        if (this.destroyed) return;
        this.errorMessage.set(err?.error?.error || 'Failed to load sandboxes.');
        this.loading.set(false);
      },
    });
  }

  private syncSeedPolling(): void {
    if (this.destroyed) return;
    const active = this.sandboxes().some((sandbox) =>
      (sandbox.seedJob?.status === 'queued' || sandbox.seedJob?.status === 'in_progress')
      && !this.seedPollStopped.has(sandbox.sandboxId),
    );
    if (!active) {
      this.stopSeedPolling();
      return;
    }
    if (this.seedPollTimer) return;
    this.seedPollTimer = setInterval(() => this.pollSeedJobs(), 4000);
  }

  private stopSeedPolling(): void {
    if (!this.seedPollTimer) return;
    clearInterval(this.seedPollTimer);
    this.seedPollTimer = null;
  }

  private pollSeedJobs(): void {
    const active = this.sandboxes().filter((sandbox) =>
      (sandbox.seedJob?.status === 'queued' || sandbox.seedJob?.status === 'in_progress')
      && !this.seedPollStopped.has(sandbox.sandboxId),
    );
    if (active.length === 0) {
      this.stopSeedPolling();
      return;
    }
    for (const sandbox of active) {
      if (this.seedPollInFlight.has(sandbox.sandboxId)) continue;
      const previous = sandbox.seedJob?.status;
      this.seedPollInFlight.add(sandbox.sandboxId);
      this.sandboxService.getSeedJob(sandbox.sandboxId).subscribe({
        next: (res) => {
          this.seedPollInFlight.delete(sandbox.sandboxId);
          this.seedPollFailures.delete(sandbox.sandboxId);
          if (this.destroyed) return;
          this.sandboxService.updateSandboxSeedJob(sandbox.sandboxId, res.seedJob);
          const nextStatus = res.seedJob?.status;
          if ((previous === 'queued' || previous === 'in_progress') && nextStatus === 'completed') {
            this.toast.success(`Synthetic data finished loading for '${sandbox.name}'.`);
          } else if ((previous === 'queued' || previous === 'in_progress') && nextStatus === 'failed') {
            this.toast.error(res.seedJob?.error || `Synthetic data failed to load for '${sandbox.name}'.`);
          } else if ((previous === 'queued' || previous === 'in_progress') && nextStatus === 'cancelled') {
            this.toast.error(`Synthetic data seeding was cancelled for '${sandbox.name}'.`);
          }
          this.syncSeedPolling();
        },
        error: (err) => {
          this.seedPollInFlight.delete(sandbox.sandboxId);
          const status = err?.status;
          if (status === 401 || status === 403 || status === 404) {
            this.seedPollFailures.delete(sandbox.sandboxId);
            this.sandboxService.updateSandboxSeedJob(sandbox.sandboxId, null);
            if (status === 404) this.loadSandboxes();
            this.syncSeedPolling();
            return;
          }
          const failures = (this.seedPollFailures.get(sandbox.sandboxId) ?? 0) + 1;
          this.seedPollFailures.set(sandbox.sandboxId, failures);
          if (failures >= 3) {
            this.seedPollFailures.delete(sandbox.sandboxId);
            this.seedPollStopped.add(sandbox.sandboxId);
            this.toast.error(`Unable to refresh synthetic data status for '${sandbox.name}'.`);
            this.syncSeedPolling();
          }
        },
      });
    }
  }

  public resetFilters(): void {
    this.search.set('');
    this.fhirVersionFilter.set('all');
    this.accessFilter.set('all');
    this.visibilityFilter.set('all');
    this.sortBy.set('name');
    this.sortOrder.set('asc');
  }

  public toggleSortOrder(): void {
    this.sortOrder.update((o) => (o === 'asc' ? 'desc' : 'asc'));
  }

  public slugify(value: string): string {
    return (value || '')
      .toLowerCase()
      .trim()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-+|-+$/g, '');
  }

  public onNameChange(): void {
    if (!this.slugManuallyEdited()) {
      const suggested = this.slugify(this.newSandbox.name);
      this.newSandbox.sandboxId = suggested;
      this.slugSubject.next(suggested);
    }
  }

  public onSlugInput(event: Event): void {
    const input = event.target as HTMLInputElement;
    const val = input.value.toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/-+/g, '-');
    if (input.value !== val) {
      input.value = val;
    }
    this.newSandbox.sandboxId = val;
    this.slugManuallyEdited.set(val.length > 0);
    this.slugSubject.next(val);
  }

  public onSlugBlur(): void {
    const clean = this.slugify(this.newSandbox.sandboxId);
    this.newSandbox.sandboxId = clean;
    if (clean) {
      this.slugSubject.next(clean);
    }
  }

  public resetSlugToSuggested(): void {
    this.slugManuallyEdited.set(false);
    const suggested = this.slugify(this.newSandbox.name);
    this.newSandbox.sandboxId = suggested;
    this.slugSubject.next(suggested);
  }

  public openCreateModal(): void {
    this.formError.set(null);
    const defaultRelease = this.fhirReleases.enabledReleases()[0] || 'R4';
    this.newSandbox = {
      name: '',
      sandboxId: '',
      description: '',
      fhirVersion: defaultRelease,
      allowOpenAccess: false,
      visibility: 'PRIVATE',
      seedData: false,
    };
    this.slugManuallyEdited.set(false);
    this.slugChecking.set(false);
    this.slugAvailable.set(null);
    this.slugValidationMessage.set(null);
    this.showCreateModal.set(true);
  }

  public createSandbox(): void {
    this.formError.set(null);
    const cleanSlug = this.slugify(this.newSandbox.sandboxId);
    this.newSandbox.sandboxId = cleanSlug;

    if (!this.newSandbox.name.trim() || !cleanSlug) {
      this.formError.set('Name and Sandbox ID slug are required.');
      return;
    }

    if (this.slugAvailable() === false) {
      this.formError.set(this.slugValidationMessage() || 'Sandbox ID is not available.');
      return;
    }

    this.loading.set(true);
    this.sandboxService
      .createSandbox({
        ...this.newSandbox,
        sandboxId: cleanSlug,
      })
      .subscribe({
        next: () => {
          this.showCreateModal.set(false);
          const seeded = this.newSandbox.seedData;
          this.toast.success(
            seeded
              ? `Sandbox '${this.newSandbox.name}' created. Synthetic seed data is loading asynchronously and may take a few minutes to appear.`
              : `Sandbox '${this.newSandbox.name}' created.`,
          );
          this.loadSandboxes();
        },
        error: (err) => {
          this.toast.error(err?.error?.error || 'Failed to create sandbox.');
          this.loading.set(false);
        },
      });
  }

  // Sandbox Settings Methods
  public openSettingsModal(sandbox: Sandbox): void {
    this.formError.set(null);
    this.selectedSandboxForSettings.set(sandbox);
    this.settingsForm = {
      name: sandbox.name,
      description: sandbox.description || '',
      allowOpenAccess: sandbox.allowOpenAccess,
      visibility: sandbox.visibility || 'PRIVATE',
    };
    this.showSettingsModal.set(true);
  }

  public saveSandboxSettings(): void {
    this.formError.set(null);
    const selected = this.selectedSandboxForSettings();
    if (!selected) return;

    if (!this.settingsForm.name.trim()) {
      this.formError.set('Sandbox name cannot be empty.');
      return;
    }

    this.savingSettings.set(true);
    this.sandboxService
      .updateSandbox(selected.sandboxId, {
        name: this.settingsForm.name.trim(),
        description: this.settingsForm.description.trim() || undefined,
        allowOpenAccess: this.settingsForm.allowOpenAccess,
        visibility: this.settingsForm.visibility,
      })
      .subscribe({
        next: (res) => {
          this.savingSettings.set(false);
          this.showSettingsModal.set(false);
          this.toast.success(`Settings for '${res.sandbox.name}' updated successfully.`);
          this.loadSandboxes();
        },
        error: (err) => {
          this.savingSettings.set(false);
          this.toast.error(err?.error?.error || 'Failed to update sandbox settings.');
        },
      });
  }

  public resetPartition(sandbox: Sandbox): void {
    if (confirm(`Are you sure you want to reset all FHIR data in sandbox '${sandbox.name}'?`)) {
      this.sandboxService.resetSandbox(sandbox.sandboxId).subscribe({
        next: (res) => {
          this.toast.success(res.message);
        },
        error: (err) => {
          this.toast.error(err?.error?.error || 'Failed to reset partition.');
        },
      });
    }
  }

  public deleteSandbox(sandbox: Sandbox): void {
    if (confirm(`Are you sure you want to permanently delete sandbox '${sandbox.name}'?`)) {
      this.sandboxService.deleteSandbox(sandbox.sandboxId).subscribe({
        next: (res) => {
          this.toast.info(
            res.message ||
              `Sandbox '${sandbox.name}' will be deleted asynchronously and may not disappear immediately.`,
            'Sandbox deletion queued',
            { durationMs: 8000 },
          );
          if (this.showSettingsModal()) {
            this.showSettingsModal.set(false);
          }
        },
        error: (err) => {
          this.toast.error(err?.error?.error || 'Failed to delete sandbox.');
        },
      });
    }
  }

  public seedSandbox(sandbox: Sandbox): void {
    if (!this.canManageAccess(sandbox)) return;
    this.sandboxService.seedSandbox(sandbox.sandboxId).subscribe({
      next: (res) => {
        this.sandboxService.updateSandboxSeedJob(sandbox.sandboxId, res.seedJob);
        this.syncSeedPolling();
        this.toast.success(`Synthetic data seeding started for '${sandbox.name}'.`);
      },
      error: (err) => {
        this.toast.error(err?.error?.error || `Unable to start synthetic data seeding for '${sandbox.name}'.`);
      },
    });
  }

  public canManageAccess(sandbox: Sandbox): boolean {
    const userId = this.auth.currentUser()?.id;
    if (!userId || !this.auth.hasPermission('sandboxes_shared')) return false;
    return sandbox.createdByUserId === userId || this.auth.isGlobalAdmin() ||
      !!sandbox.collaborators?.some(collaborator =>
        collaborator.userId === userId && (collaborator.role === 'MANAGE' || collaborator.role === 'OWNER'),
      );
  }

  public canManageAdministrators(sandbox: Sandbox): boolean {
    return this.canManageAccess(sandbox) &&
      (sandbox.createdByUserId === this.auth.currentUser()?.id || this.auth.isGlobalAdmin());
  }

  public canManageCollaborator(sandbox: Sandbox, collaborator: SandboxCollaborator): boolean {
    return this.canManageAccess(sandbox) &&
      ((collaborator.role !== 'MANAGE' && collaborator.role !== 'OWNER') || this.canManageAdministrators(sandbox));
  }

  public openCollaboratorsModal(sandbox: Sandbox): void {
    if (!this.canManageAccess(sandbox)) return;
    this.selectedSandboxForCollab.set(sandbox);
    this.newCollaboratorEmail = '';
    this.newCollaboratorRole = 'READ_WRITE';
    this.showCollaboratorModal.set(true);
  }

  public addCollaborator(): void {
    const selected = this.selectedSandboxForCollab();
    if (!selected || !this.newCollaboratorEmail || !this.canManageAccess(selected)) return;
    if (this.newCollaboratorRole === 'MANAGE' && !this.canManageAdministrators(selected)) return;
    this.sandboxService
      .addCollaborator(
        selected.sandboxId,
        this.newCollaboratorEmail,
        this.newCollaboratorRole,
      )
      .subscribe({
        next: () => {
          this.toast.success(`Collaborator ${this.newCollaboratorEmail} added.`);
          this.newCollaboratorEmail = '';
          this.loadSandboxes();
          this.showCollaboratorModal.set(false);
        },
        error: (err) => {
          this.toast.error(err?.error?.error || 'Failed to add collaborator.');
        },
      });
  }

  public removeCollaborator(sandbox: Sandbox, userId: string): void {
    const collaborator = sandbox.collaborators?.find(member => member.userId === userId);
    if (!collaborator || !this.canManageCollaborator(sandbox, collaborator)) return;
    this.sandboxService.removeCollaborator(sandbox.sandboxId, userId).subscribe({
      next: () => {
        this.toast.success(`Collaborator removed from '${sandbox.name}'.`);
        this.loadSandboxes();
      },
      error: (err) => {
        this.toast.error(err?.error?.error || 'Failed to remove collaborator.');
      },
    });
  }
}
