import { Component, effect, inject, input, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { TranslocoPipe, TranslocoService } from '@jsverse/transloco';
import { finalize } from 'rxjs/operators';
import { formatCop } from '../../../core/format/format';
import { toApiError, type ApiErrorInfo } from '../../../core/http/api-error';
import { LanguageService, type AppLanguage } from '../../../core/i18n/language.service';
import { AuctionsService } from '../auctions.service';

/**
 * Authenticated bid form for the live room (§5.1). The POST only submits the
 * amount; the accepted bid reaches every client through the SSE `bid` event.
 */
@Component({
  selector: 'app-live-bid-form',
  imports: [FormsModule, TranslocoPipe],
  templateUrl: './live-bid-form.component.html',
  styleUrl: './live-bid-form.component.scss',
})
export class LiveBidFormComponent {
  private readonly auctionsService = inject(AuctionsService);
  private readonly transloco = inject(TranslocoService);
  private readonly languageService = inject(LanguageService);

  readonly auctionId = input.required<string>();
  readonly nextBidPrice = input.required<number>();

  protected amount = '';
  protected readonly submitting = signal(false);
  protected readonly bidError = signal<ApiErrorInfo | null>(null);

  private initializedFor: string | null = null;

  constructor() {
    effect(() => {
      const auctionId = this.auctionId();
      if (this.initializedFor === auctionId) return;
      this.initializedFor = auctionId;
      this.amount = this.nextBidPrice() > 0 ? String(this.nextBidPrice()) : '';
      this.bidError.set(null);
    });
  }

  protected formatPrice(amount: number): string {
    return formatCop(amount, this.currentLang());
  }

  protected errorMessage(): string {
    const error = this.bidError();
    if (!error) return '';
    const params = this.errorParams(error);
    return params
      ? this.transloco.translate(`errors.${error.code}`, params)
      : this.transloco.translate(`errors.${error.code}`);
  }

  protected onSubmit(): void {
    if (this.submitting()) return;
    const amount = Number(this.amount);

    if (!Number.isInteger(amount) || amount <= 0) {
      this.bidError.set({ code: 'BID_INVALID_AMOUNT', status: 0 });
      return;
    }
    if (amount < this.nextBidPrice()) {
      this.bidError.set({
        code: 'BID_TOO_LOW',
        status: 0,
        params: { min: this.nextBidPrice() },
      });
      return;
    }

    this.submitting.set(true);
    this.bidError.set(null);
    this.auctionsService
      .placeBid(this.auctionId(), amount)
      .pipe(finalize(() => this.submitting.set(false)))
      .subscribe({
        next: () => {
          this.amount = '';
        },
        error: (err) => this.bidError.set(toApiError(err)),
      });
  }

  private errorParams(error: ApiErrorInfo): Record<string, unknown> | undefined {
    if (error.code === 'BID_TOO_LOW' && typeof error.params?.['min'] === 'number') {
      return { min: formatCop(Number(error.params['min']), this.currentLang()) };
    }
    return error.params;
  }

  private currentLang(): AppLanguage {
    return this.languageService.currentLang();
  }
}
