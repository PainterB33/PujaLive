import { Component, inject, OnInit, signal } from '@angular/core';
import { RouterLink } from '@angular/router';
import { TranslocoPipe } from '@jsverse/transloco';
import { finalize } from 'rxjs/operators';
import { toApiError } from '../../../core/http/api-error';
import { formatCop, formatDateTime } from '../../../core/format/format';
import { LanguageService, type AppLanguage } from '../../../core/i18n/language.service';
import { RuntimeConfigService } from '../../../core/config/runtime-config.service';
import { AuctionsService } from '../auctions.service';
import type { Auction, AuctionStatus } from '../auction.model';

const PAGE_SIZE = 12;

/**
 * RF-011 "mis subastas": the scheduled auctions the user registered for,
 * soonest start first (the server orders them).
 */
@Component({
  selector: 'app-my-auctions',
  imports: [RouterLink, TranslocoPipe],
  templateUrl: './my-auctions.component.html',
  styleUrl: './my-auctions.component.scss',
})
export class MyAuctionsComponent implements OnInit {
  private readonly auctionsService = inject(AuctionsService);
  private readonly languageService = inject(LanguageService);
  private readonly runtimeConfig = inject(RuntimeConfigService);

  protected readonly items = signal<Auction[]>([]);
  protected readonly total = signal(0);
  protected readonly page = signal(1);
  protected readonly pageSize = PAGE_SIZE;
  protected readonly loading = signal(false);
  protected readonly errorCode = signal<string | null>(null);

  ngOnInit(): void {
    this.load();
  }

  protected load(): void {
    this.loading.set(true);
    this.errorCode.set(null);
    this.auctionsService
      .myRegistrations({ page: this.page(), pageSize: PAGE_SIZE })
      .pipe(finalize(() => this.loading.set(false)))
      .subscribe({
        next: (result) => {
          this.items.set(result.items);
          this.total.set(result.total);
        },
        error: (err) => this.errorCode.set(toApiError(err).code),
      });
  }

  protected goToPage(page: number): void {
    if (page < 1 || page > this.totalPages) return;
    this.page.set(page);
    this.load();
  }

  protected get totalPages(): number {
    return Math.max(1, Math.ceil(this.total() / PAGE_SIZE));
  }

  protected lotNumber(id: string): string {
    return id.replace(/-/g, '').slice(0, 4).toUpperCase();
  }

  protected photoOf(auction: Auction): string {
    return this.runtimeConfig.resolveAssetUrl(auction.photoUrl);
  }

  protected priceOf(auction: Auction): number {
    return auction.currentPrice ?? auction.startingPrice;
  }

  protected nextBidOf(auction: Auction): number {
    return this.priceOf(auction) + auction.minIncrement;
  }

  protected formatPrice(amount: number): string {
    return formatCop(amount, this.currentLang());
  }

  protected formatDate(iso: string): string {
    return formatDateTime(iso, this.currentLang());
  }

  protected statusKey(status: AuctionStatus): string {
    return `auctions.status.${status}`;
  }

  private currentLang(): AppLanguage {
    return this.languageService.currentLang();
  }
}
