import { effect, inject, Injectable, signal } from '@angular/core';
import { Subscription, timer } from 'rxjs';
import { switchMap } from 'rxjs/operators';
import { AuthService } from '../auth/auth.service';
import { AuctionsService } from '../../features/auctions/auctions.service';
import type { Auction } from '../../features/auctions/auction.model';

const POLL_MS = 30_000;
const WINDOW_MINUTES = 10;

/**
 * RF-012 in-app notice: while a session is open, polls
 * GET /me/registrations/upcoming every ~30 s and exposes the registered
 * auctions starting within the next 10 minutes. Guests get an empty list —
 * the endpoint requires a session, so polling only runs when logged in.
 */
@Injectable({ providedIn: 'root' })
export class RegistrationNoticesService {
  private readonly auth = inject(AuthService);
  private readonly auctions = inject(AuctionsService);

  readonly upcoming = signal<Auction[]>([]);

  /** Dismissed ids stay hidden until the auction leaves the upcoming window. */
  private readonly dismissed = new Set<string>();
  private pollSub?: Subscription;

  constructor() {
    // Restart polling on login/logout; clears stale notices either way.
    effect(() => {
      const user = this.auth.user();
      this.stopPolling();
      this.upcoming.set([]);
      this.dismissed.clear();
      if (user) this.startPolling();
    });
  }

  dismiss(auctionId: string): void {
    this.dismissed.add(auctionId);
    this.upcoming.update((items) => items.filter((item) => item.id !== auctionId));
  }

  private startPolling(): void {
    this.pollSub = timer(0, POLL_MS)
      .pipe(switchMap(() => this.auctions.upcomingRegistrations(WINDOW_MINUTES)))
      .subscribe({
        next: (res) => {
          const ids = new Set(res.items.map((item) => item.id));
          for (const id of [...this.dismissed]) {
            if (!ids.has(id)) this.dismissed.delete(id);
          }
          this.upcoming.set(res.items.filter((item) => !this.dismissed.has(item.id)));
        },
        // A failed poll keeps the previous notices; the next tick retries.
        error: () => undefined,
      });
  }

  private stopPolling(): void {
    this.pollSub?.unsubscribe();
    this.pollSub = undefined;
  }
}
