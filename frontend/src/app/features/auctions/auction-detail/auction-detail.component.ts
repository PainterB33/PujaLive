import { Component, inject, OnDestroy, OnInit, signal } from '@angular/core';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { TranslocoPipe } from '@jsverse/transloco';
import { Subscription, interval } from 'rxjs';
import { AuthService } from '../../../core/auth/auth.service';
import { toApiError, type ApiErrorInfo } from '../../../core/http/api-error';
import { formatCop, formatDateTime, formatRemaining } from '../../../core/format/format';
import { LanguageService, type AppLanguage } from '../../../core/i18n/language.service';
import { RuntimeConfigService } from '../../../core/config/runtime-config.service';
import { AuctionsService } from '../auctions.service';
import type { AuctionDetail, AuctionStatus } from '../auction.model';

const FINAL_SECONDS = 30;

@Component({
  selector: 'app-auction-detail',
  imports: [RouterLink, TranslocoPipe],
  templateUrl: './auction-detail.component.html',
  styleUrl: './auction-detail.component.scss',
})
export class AuctionDetailComponent implements OnInit, OnDestroy {
  protected readonly auctionsService = inject(AuctionsService);
  protected readonly authService = inject(AuthService);
  private readonly route = inject(ActivatedRoute);
  private readonly languageService = inject(LanguageService);
  private readonly runtimeConfig = inject(RuntimeConfigService);

  protected readonly auction = signal<AuctionDetail | null>(null);
  protected readonly loading = signal(true);
  protected readonly error = signal<ApiErrorInfo | null>(null);
  protected readonly cancelling = signal(false);
  protected readonly confirmCancel = signal(false);

  /** Skew-corrected "now" in epoch ms, refreshed every second (§5.3). */
  private readonly nowSignal = signal(Date.now());
  private clockSub?: Subscription;
  private serverOffsetMs = 0;

  ngOnInit(): void {
    const id = this.route.snapshot.paramMap.get('id');
    if (!id) {
      this.loading.set(false);
      this.error.set({ code: 'NOT_FOUND', status: 404 });
      return;
    }
    this.auctionsService.getById(id).subscribe({
      next: (auction) => {
        // Align the client clock with the server clock at response time.
        this.serverOffsetMs = Date.parse(auction.serverNow) - Date.now();
        this.auction.set(auction);
        this.loading.set(false);
      },
      error: (err) => {
        this.error.set(toApiError(err));
        this.loading.set(false);
      },
    });
    this.clockSub = interval(1000).subscribe(() => {
      this.nowSignal.set(Date.now() + this.serverOffsetMs);
    });
  }

  ngOnDestroy(): void {
    this.clockSub?.unsubscribe();
  }

  protected effectiveStatus(): AuctionStatus {
    const auction = this.auction();
    if (!auction) return 'scheduled';
    const stored = auction.status;
    if (stored === 'cancelled' || stored === 'ended') return stored;
    const now = this.nowSignal();
    if (now < Date.parse(auction.startsAt)) return 'scheduled';
    if (now < Date.parse(auction.closesAt)) return 'live';
    return 'ended';
  }

  protected msUntil(iso: string): number {
    return Date.parse(iso) - this.nowSignal();
  }

  protected remainingLabel(iso: string): string {
    return formatRemaining(this.msUntil(iso));
  }

  protected isFinalStretch(): boolean {
    const auction = this.auction();
    if (!auction || this.effectiveStatus() !== 'live') return false;
    return this.msUntil(auction.closesAt) <= FINAL_SECONDS * 1000;
  }

  protected displayedPrice(): number {
    const auction = this.auction();
    if (!auction) return 0;
    return auction.currentPrice ?? auction.startingPrice;
  }

  protected nextBidPrice(): number {
    const auction = this.auction();
    if (!auction) return 0;
    return (auction.currentPrice ?? auction.startingPrice) + auction.minIncrement;
  }

  protected photoOf(auction: AuctionDetail): string {
    return this.runtimeConfig.resolveAssetUrl(auction.photoUrl);
  }

  protected formatPrice(amount: number): string {
    return formatCop(amount, this.currentLang());
  }

  protected formatDate(iso: string): string {
    return formatDateTime(iso, this.currentLang());
  }

  protected lotNumber(id: string): string {
    return id.replace(/-/g, '').slice(0, 4).toUpperCase();
  }

  protected canManage(): boolean {
    const auction = this.auction();
    const user = this.authService.user();
    return (
      auction !== null &&
      user !== null &&
      this.effectiveStatus() === 'scheduled' &&
      auction.sellerAlias === user.alias
    );
  }

  protected onCancel(): void {
    const auction = this.auction();
    if (!auction || this.cancelling()) return;
    this.cancelling.set(true);
    this.auctionsService.cancel(auction.id).subscribe({
      next: (updated) => {
        this.auction.set({ ...updated, serverNow: new Date().toISOString() });
        this.cancelling.set(false);
        this.confirmCancel.set(false);
      },
      error: (err) => {
        this.error.set(toApiError(err));
        this.cancelling.set(false);
        this.confirmCancel.set(false);
      },
    });
  }

  protected statusLabelKey(): string {
    return `auctions.status.${this.effectiveStatus()}`;
  }

  private currentLang(): AppLanguage {
    return this.languageService.currentLang();
  }
}
