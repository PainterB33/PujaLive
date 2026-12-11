import { Component, inject, OnInit, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { Router, RouterLink } from '@angular/router';
import { TranslocoPipe } from '@jsverse/transloco';
import { finalize } from 'rxjs/operators';
import { AuthService } from '../../../core/auth/auth.service';
import { toApiError } from '../../../core/http/api-error';
import { formatCop } from '../../../core/format/format';
import { LanguageService, type AppLanguage } from '../../../core/i18n/language.service';
import { RuntimeConfigService } from '../../../core/config/runtime-config.service';
import { AuctionsService } from '../auctions.service';
import {
  AUCTION_CATEGORIES,
  type Auction,
  type AuctionCategory,
  type AuctionStatus,
} from '../auction.model';

const PAGE_SIZE = 12;

type StatusFilter = AuctionStatus | '';
type CategoryFilter = AuctionCategory | '';

@Component({
  selector: 'app-auction-list',
  imports: [FormsModule, RouterLink, TranslocoPipe],
  templateUrl: './auction-list.component.html',
  styleUrl: './auction-list.component.scss',
})
export class AuctionListComponent implements OnInit {
  protected readonly auctionsService = inject(AuctionsService);
  protected readonly authService = inject(AuthService);
  private readonly languageService = inject(LanguageService);
  private readonly runtimeConfig = inject(RuntimeConfigService);
  private readonly router = inject(Router);

  protected readonly categories = AUCTION_CATEGORIES;

  protected readonly items = signal<Auction[]>([]);
  protected readonly total = signal(0);
  protected readonly page = signal(1);
  protected readonly pageSize = PAGE_SIZE;
  protected readonly loading = signal(false);
  protected readonly errorCode = signal<string | null>(null);
  protected readonly demoLoading = signal(false);
  protected readonly demoErrorCode = signal<string | null>(null);

  protected q = '';
  protected category: CategoryFilter = '';
  protected status: StatusFilter = '';

  ngOnInit(): void {
    this.load();
  }

  protected load(): void {
    this.loading.set(true);
    this.errorCode.set(null);
    this.auctionsService
      .list({
        q: this.q.trim() || undefined,
        category: this.category || undefined,
        status: this.status || undefined,
        page: this.page(),
        pageSize: PAGE_SIZE,
      })
      .pipe(finalize(() => this.loading.set(false)))
      .subscribe({
        next: (result) => {
          this.items.set(result.items);
          this.total.set(result.total);
        },
        error: (err) => this.errorCode.set(toApiError(err).code),
      });
  }

  protected applyFilters(): void {
    this.page.set(1);
    this.load();
  }

  /** RF-009: creates the 2-minute demo lot and opens its live room. */
  protected createDemoAuction(): void {
    this.demoLoading.set(true);
    this.demoErrorCode.set(null);
    this.auctionsService
      .createDemo()
      .pipe(finalize(() => this.demoLoading.set(false)))
      .subscribe({
        next: (auction) => void this.router.navigate(['/auctions', auction.id]),
        error: (err) => this.demoErrorCode.set(toApiError(err).code),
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

  protected get hasActiveFilters(): boolean {
    return this.q.trim().length > 0 || this.category !== '' || this.status !== '';
  }

  protected clearFilters(): void {
    this.q = '';
    this.category = '';
    this.status = '';
    this.applyFilters();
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
    return new Intl.DateTimeFormat(this.dateLocale(), {
      dateStyle: 'medium',
      timeStyle: 'short',
    }).format(new Date(iso));
  }

  protected statusKey(status: AuctionStatus): string {
    return `auctions.status.${status}`;
  }

  private currentLang(): AppLanguage {
    return this.languageService.currentLang();
  }

  private dateLocale(): string {
    return this.currentLang() === 'en' ? 'en-US' : 'es-CO';
  }
}
