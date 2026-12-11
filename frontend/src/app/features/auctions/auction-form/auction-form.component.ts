import { Component, ElementRef, inject, OnDestroy, OnInit, signal, viewChild } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { TranslocoPipe, TranslocoService } from '@jsverse/transloco';
import { finalize } from 'rxjs/operators';
import { toApiError, type ApiErrorInfo } from '../../../core/http/api-error';
import { formatCop } from '../../../core/format/format';
import { LanguageService, type AppLanguage } from '../../../core/i18n/language.service';
import { RuntimeConfigService } from '../../../core/config/runtime-config.service';
import { AuctionsService, type AuctionFormPayload } from '../auctions.service';
import { AUCTION_CATEGORIES, type Auction, type AuctionCategory } from '../auction.model';

interface FieldError {
  field: string;
  params?: Record<string, unknown>;
}

/** Backend field names → the params shape each translated message expects. */
function normalizeParams(
  field: string,
  params?: Record<string, unknown>,
  lang: AppLanguage = 'es',
): Record<string, unknown> | undefined {
  if (!params) return undefined;
  if (field === 'starting_price' || field === 'min_increment') {
    return {
      min: formatCop(Number(params['min']), lang),
      max: formatCop(Number(params['max']), lang),
    };
  }
  if (field === 'duration_seconds') {
    return {
      minMinutes: Number(params['min']) / 60,
      maxDays: Math.round(Number(params['max']) / 86400),
    };
  }
  return params;
}

function toDatetimeLocal(iso: string): string {
  const d = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

@Component({
  selector: 'app-auction-form',
  imports: [FormsModule, RouterLink, TranslocoPipe],
  templateUrl: './auction-form.component.html',
  styleUrl: './auction-form.component.scss',
})
export class AuctionFormComponent implements OnInit, OnDestroy {
  protected readonly auctionsService = inject(AuctionsService);
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly transloco = inject(TranslocoService);
  private readonly languageService = inject(LanguageService);
  private readonly runtimeConfig = inject(RuntimeConfigService);

  protected readonly categories = AUCTION_CATEGORIES;
  protected readonly editing = signal<Auction | null>(null);
  protected readonly loading = signal(true);
  protected readonly submitting = signal(false);
  protected readonly formError = signal<ApiErrorInfo | null>(null);
  protected readonly fieldErrors = signal<FieldError[]>([]);
  protected readonly photoPreview = signal<string | null>(null);

  protected title = '';
  protected description = '';
  protected category: AuctionCategory | '' = '';
  protected startingPrice = '';
  protected minIncrement = '';
  protected startsAt = '';
  protected durationMinutes = '';
  protected photo: File | null = null;

  private objectUrl: string | null = null;
  private readonly photoInput = viewChild<ElementRef<HTMLInputElement>>('photoInput');

  ngOnInit(): void {
    const id = this.route.snapshot.paramMap.get('id');
    if (!id) {
      this.loading.set(false);
      return;
    }
    this.auctionsService.getById(id).subscribe({
      next: (auction) => {
        this.editing.set(auction);
        this.title = auction.title;
        this.description = auction.description;
        this.category = auction.category;
        this.startingPrice = String(auction.startingPrice);
        this.minIncrement = String(auction.minIncrement);
        this.startsAt = toDatetimeLocal(auction.startsAt);
        this.durationMinutes = String(Math.round(auction.durationSeconds / 60));
        this.photoPreview.set(this.runtimeConfig.resolveAssetUrl(auction.photoUrl));
        this.loading.set(false);
      },
      error: (err) => {
        this.formError.set(toApiError(err));
        this.loading.set(false);
      },
    });
  }

  ngOnDestroy(): void {
    this.revokePreview();
  }

  protected onPhotoSelected(event: Event): void {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0] ?? null;
    this.photo = file;
    this.revokePreview();
    if (file) {
      this.objectUrl = URL.createObjectURL(file);
      this.photoPreview.set(this.objectUrl);
    } else if (this.editing()) {
      this.photoPreview.set(this.runtimeConfig.resolveAssetUrl(this.editing()!.photoUrl));
    } else {
      this.photoPreview.set(null);
    }
    this.clearFieldError('photo');
  }

  /** Clears a newly picked file; in edit mode the stored photo stays. */
  protected onRemovePhoto(): void {
    this.photo = null;
    this.revokePreview();
    const editing = this.editing();
    this.photoPreview.set(
      editing ? this.runtimeConfig.resolveAssetUrl(editing.photoUrl) : null,
    );
    const input = this.photoInput()?.nativeElement;
    if (input) input.value = '';
    this.clearFieldError('photo');
  }

  protected onSubmit(): void {
    this.formError.set(null);
    this.fieldErrors.set([]);

    const isEdit = this.editing() !== null;
    if (!isEdit && !this.photo) {
      this.fieldErrors.set([{ field: 'photo' }]);
      return;
    }
    let startsAtIso = '';
    try {
      if (this.startsAt) startsAtIso = new Date(this.startsAt).toISOString();
    } catch {
      startsAtIso = '';
    }
    const payload: AuctionFormPayload = {
      title: this.title,
      description: this.description,
      category: this.category,
      starting_price: this.startingPrice,
      min_increment: this.minIncrement,
      starts_at: startsAtIso,
      duration_seconds: String(Math.round(Number(this.durationMinutes) * 60)),
    };

    this.submitting.set(true);
    const request = isEdit
      ? this.auctionsService.update(
          this.editing()!.id,
          payload,
          this.photo,
          this.editing()!.photoUrl,
        )
      : this.auctionsService.create(payload, this.photo!);

    request.pipe(finalize(() => this.submitting.set(false))).subscribe({
      next: (auction) => this.router.navigate(['/auctions', auction.id]),
      error: (err) => this.handleError(err),
    });
  }

  protected fieldError(field: string): FieldError | undefined {
    return this.fieldErrors().find((e) => e.field === field);
  }

  protected fieldMessage(field: string): string {
    const error = this.fieldError(field);
    if (!error) return '';
    const lang = this.currentLang();
    const key = `form.errors.${error.field}`;
    const params = normalizeParams(error.field, error.params, lang);
    return params ? this.transloco.translate(key, params) : this.transloco.translate(key);
  }

  protected clearFieldError(field: string): void {
    this.fieldErrors.update((errors) => errors.filter((e) => e.field !== field));
  }

  private handleError(err: unknown): void {
    const apiError = toApiError(err);
    if (apiError.field) {
      this.fieldErrors.set([{ field: apiError.field, params: apiError.params }]);
      // Keep the banner for non-field context too? Field errors render inline.
      this.formError.set(null);
    } else {
      this.formError.set(apiError);
    }
  }

  private revokePreview(): void {
    if (this.objectUrl) {
      URL.revokeObjectURL(this.objectUrl);
      this.objectUrl = null;
    }
  }

  private currentLang(): AppLanguage {
    return this.languageService.currentLang();
  }
}
