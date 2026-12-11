import { Component, computed, inject, OnDestroy, OnInit, signal } from '@angular/core';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { TranslocoPipe } from '@jsverse/transloco';
import { Subscription, interval } from 'rxjs';
import { AuthService } from '../../../core/auth/auth.service';
import { toApiError, type ApiErrorInfo } from '../../../core/http/api-error';
import {
  formatCop,
  formatDateTime,
  formatRemaining,
  formatTime,
} from '../../../core/format/format';
import { LanguageService, type AppLanguage } from '../../../core/i18n/language.service';
import { RuntimeConfigService } from '../../../core/config/runtime-config.service';
import { AuctionsService } from '../auctions.service';
import { LiveAuctionService } from '../live-auction.service';
import { LiveBidFormComponent } from '../live-bid-form/live-bid-form.component';
import type { AuctionDetail, AuctionStatus, RecentBid } from '../auction.model';

const FINAL_SECONDS = 30;

@Component({
  selector: 'app-auction-detail',
  imports: [RouterLink, TranslocoPipe, LiveBidFormComponent],
  templateUrl: './auction-detail.component.html',
  styleUrl: './auction-detail.component.scss',
})
export class AuctionDetailComponent implements OnInit, OnDestroy {
  protected readonly auctionsService = inject(AuctionsService);
  protected readonly authService = inject(AuthService);
  protected readonly live = inject(LiveAuctionService);
  private readonly route = inject(ActivatedRoute);
  private readonly languageService = inject(LanguageService);
  private readonly runtimeConfig = inject(RuntimeConfigService);

  private readonly detail = signal<AuctionDetail | null>(null);
  protected readonly auction = computed<AuctionDetail | null>(
    () => this.live.state()?.auction ?? this.detail(),
  );
  protected readonly liveState = this.live.state;
  protected readonly recentBids = computed<RecentBid[]>(() => this.liveState()?.recentBids ?? []);
  protected readonly loading = signal(true);
  protected readonly error = signal<ApiErrorInfo | null>(null);
  protected readonly cancelling = signal(false);
  protected readonly confirmCancel = signal(false);
  protected readonly paying = signal(false);
  /** `?payment=success|cancel` coming back from hosted checkout (§5.4). */
  protected readonly paymentNotice = signal<'success' | 'cancel' | null>(null);
  /** RF-011: whether the session user is subscribed to this auction. */
  protected readonly registered = signal(false);
  protected readonly registering = signal(false);
  /** RF-014: demo bidders were activated on this demo auction. */
  protected readonly demoBotsActive = signal(false);
  protected readonly demoBotsLoading = signal(false);

  /** Skew-corrected "now" in epoch ms, refreshed every second (§5.3). */
  private readonly nowSignal = signal(Date.now());
  private routeSub?: Subscription;
  private querySub?: Subscription;
  private clockSub?: Subscription;
  private paymentRefreshTimers: ReturnType<typeof setTimeout>[] = [];
  private fallbackOffsetMs = 0;

  ngOnInit(): void {
    this.routeSub = this.route.paramMap.subscribe((params) => {
      const id = params.get('id');
      if (!id) {
        this.loading.set(false);
        this.error.set({ code: 'NOT_FOUND', status: 404 });
        return;
      }
      this.load(id);
    });
    // The return page only reads the query flag — it never decides payment
    // state; the fresh auction fetch below shows the real status (§5.4).
    this.querySub = this.route.queryParamMap.subscribe((query) => {
      const payment = query.get('payment');
      this.paymentNotice.set(payment === 'success' || payment === 'cancel' ? payment : null);
      if (payment === 'success') {
        this.schedulePaymentRefresh();
      } else {
        this.clearPaymentRefresh();
      }
    });
    this.clockSub = interval(1000).subscribe(() => {
      this.nowSignal.set(Date.now() + this.currentOffsetMs());
    });
  }

  private load(id: string): void {
    this.clearPaymentRefresh();
    this.loading.set(true);
    this.error.set(null);
    this.detail.set(null);
    this.live.connect(id);
    this.refreshRegistration(id);
    this.auctionsService.getById(id).subscribe({
      next: (auction) => {
        // Align the client clock with the server clock at response time.
        this.fallbackOffsetMs = Date.parse(auction.serverNow) - Date.now();
        this.detail.set(auction);
        this.loading.set(false);
      },
      error: (err) => {
        this.error.set(toApiError(err));
        this.loading.set(false);
      },
    });
  }

  ngOnDestroy(): void {
    this.routeSub?.unsubscribe();
    this.querySub?.unsubscribe();
    this.clockSub?.unsubscribe();
    this.clearPaymentRefresh();
    this.live.disconnect();
  }

  /**
   * The provider webhook is asynchronous (§5.4): after returning from hosted
   * checkout with `?payment=success`, re-fetch the detail a few times until
   * the payment leaves `pending`. The return page only reads state — it never
   * decides it.
   */
  private schedulePaymentRefresh(): void {
    this.clearPaymentRefresh();
    for (const delay of [1500, 4000, 9000]) {
      this.paymentRefreshTimers.push(setTimeout(() => this.refreshPayment(), delay));
    }
  }

  private clearPaymentRefresh(): void {
    for (const timer of this.paymentRefreshTimers) clearTimeout(timer);
    this.paymentRefreshTimers = [];
  }

  private refreshPayment(): void {
    const auction = this.auction();
    if (!auction || auction.payment?.status !== 'pending') return;
    this.auctionsService.getById(auction.id).subscribe({
      next: (fresh) => {
        this.detail.set(fresh);
        this.live.updateAuction(fresh);
      },
      error: () => undefined,
    });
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

  private currentOffsetMs(): number {
    return this.live.serverNowIso() ? this.live.serverOffsetMs() : this.fallbackOffsetMs;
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
        const current = this.auction();
        this.detail.set(
          current ? { ...current, ...updated, serverNow: new Date().toISOString() } : null,
        );
        this.live.disconnect();
        this.live.connect(auction.id);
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

  /**
   * RF-011: the endpoint is anonymous-safe, so this runs for guests too —
   * they simply get `registered: false`.
   */
  private refreshRegistration(auctionId: string): void {
    this.auctionsService.registrationStatus(auctionId).subscribe({
      next: (res) => this.registered.set(res.registered),
      error: () => this.registered.set(false),
    });
  }

  /** Registration is offered on scheduled lots to anyone but the seller. */
  protected canSeeRegistration(auction: AuctionDetail, status: AuctionStatus): boolean {
    return status === 'scheduled' && !this.isSeller(auction);
  }

  protected onRegister(): void {
    const auction = this.auction();
    if (!auction || this.registering()) return;
    this.registering.set(true);
    this.auctionsService.register(auction.id).subscribe({
      next: () => {
        this.registered.set(true);
        this.registering.set(false);
      },
      error: (err) => {
        this.error.set(toApiError(err));
        this.registering.set(false);
      },
    });
  }

  protected onUnregister(): void {
    const auction = this.auction();
    if (!auction || this.registering()) return;
    this.registering.set(true);
    this.auctionsService.unregister(auction.id).subscribe({
      next: () => {
        this.registered.set(false);
        this.registering.set(false);
      },
      error: (err) => {
        this.error.set(toApiError(err));
        this.registering.set(false);
      },
    });
  }

  /** RF-014: demo bidders can be started on live demo lots by any session. */
  protected onStartDemoBots(): void {
    const auction = this.auction();
    if (!auction || this.demoBotsLoading() || this.demoBotsActive()) return;
    this.demoBotsLoading.set(true);
    this.auctionsService.startDemoBots(auction.id).subscribe({
      next: () => {
        this.demoBotsActive.set(true);
        this.demoBotsLoading.set(false);
      },
      error: (err) => {
        this.error.set(toApiError(err));
        this.demoBotsLoading.set(false);
      },
    });
  }

  protected statusLabelKey(): string {
    return `auctions.status.${this.effectiveStatus()}`;
  }

  protected connectionLabelKey(): string {
    return `sala.connection.${this.live.connection()}`;
  }

  protected formatBidTime(iso: string): string {
    return formatTime(iso, this.currentLang());
  }

  protected canBid(auction: AuctionDetail, status: AuctionStatus): boolean {
    const user = this.authService.user();
    return status === 'live' && user !== null && auction.sellerAlias !== user.alias;
  }

  protected isSeller(auction: AuctionDetail): boolean {
    const user = this.authService.user();
    return user !== null && auction.sellerAlias === user.alias;
  }

  protected isWinner(auction: AuctionDetail): boolean {
    const user = this.authService.user();
    return user !== null && auction.winnerAlias !== null && auction.winnerAlias === user.alias;
  }

  /** Payment card is only for the two parties involved (§5.4). */
  protected canSeePayment(auction: AuctionDetail): boolean {
    return this.isWinner(auction) || this.isSeller(auction);
  }

  protected onPay(): void {
    const auction = this.auction();
    if (!auction || this.paying()) return;
    this.paying.set(true);
    this.auctionsService.pay(auction.id).subscribe({
      next: (redirect) => {
        window.location.assign(redirect.checkoutUrl);
      },
      error: (err) => {
        this.error.set(toApiError(err));
        this.paying.set(false);
      },
    });
  }

  protected showExtensionChip(): boolean {
    const extendedAt = this.live.lastExtendedAt();
    return extendedAt > 0 && this.nowSignal() - extendedAt < 3000;
  }

  private currentLang(): AppLanguage {
    return this.languageService.currentLang();
  }
}
