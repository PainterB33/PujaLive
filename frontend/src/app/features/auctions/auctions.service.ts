import { HttpClient, HttpParams } from '@angular/common/http';
import { inject, Injectable } from '@angular/core';
import { Observable } from 'rxjs';
import { RuntimeConfigService } from '../../core/config/runtime-config.service';
import type {
  Auction,
  AuctionDetail,
  AuctionListQuery,
  AuctionListResult,
  CheckoutRedirect,
} from './auction.model';

/** Payload sent as multipart form fields (snake_case, matches the API). */
export interface AuctionFormPayload {
  title: string;
  description: string;
  category: string;
  starting_price: string;
  min_increment: string;
  starts_at: string;
  duration_seconds: string;
}

/** Response of POST /auctions/:id/bids (the live stream broadcasts the alias). */
export interface AcceptedBid {
  bidId: string;
  auctionId: string;
  amount: number;
  seq: number;
  currentPrice: number;
  closesAt: string;
}

@Injectable({ providedIn: 'root' })
export class AuctionsService {
  private readonly http = inject(HttpClient);
  private readonly runtimeConfig = inject(RuntimeConfigService);

  private url(path: string): string {
    return this.runtimeConfig.buildUrl(`/auctions${path}`);
  }

  list(query: AuctionListQuery): Observable<AuctionListResult> {
    let params = new HttpParams().set('page', query.page).set('pageSize', query.pageSize);
    if (query.q) params = params.set('q', query.q);
    if (query.category) params = params.set('category', query.category);
    if (query.status) params = params.set('status', query.status);
    return this.http.get<AuctionListResult>(this.url(''), { params });
  }

  getById(id: string): Observable<AuctionDetail> {
    return this.http.get<AuctionDetail>(this.url(`/${id}`));
  }

  create(payload: AuctionFormPayload, photo: File): Observable<Auction> {
    const form = new FormData();
    for (const [key, value] of Object.entries(payload)) {
      form.append(key, value);
    }
    form.append('photo', photo, photo.name);
    return this.http.post<Auction>(this.url(''), form);
  }

  /** RF-009: one-click demo lot that starts now and lasts 2 minutes. */
  createDemo(): Observable<Auction> {
    return this.http.post<Auction>(this.runtimeConfig.buildUrl('/demo/auctions'), {});
  }

  /** RF-014: start up to 3 demo bidders on a demo auction (session required). */
  startDemoBots(id: string): Observable<{ bots: number }> {
    return this.http.post<{ bots: number }>(
      this.runtimeConfig.buildUrl(`/demo/auctions/${id}/bots`),
      {},
    );
  }

  update(
    id: string,
    payload: AuctionFormPayload,
    photo: File | null,
    keepPhotoUrl: string,
  ): Observable<Auction> {
    const form = new FormData();
    for (const [key, value] of Object.entries(payload)) {
      form.append(key, value);
    }
    if (photo) {
      form.append('photo', photo, photo.name);
    } else {
      // Echo the owned URL so the backend keeps the current photo (RN-08 edit).
      form.append('photo_url', keepPhotoUrl);
    }
    return this.http.put<Auction>(this.url(`/${id}`), form);
  }

  cancel(id: string): Observable<Auction> {
    return this.http.post<Auction>(this.url(`/${id}/cancel`), {});
  }

  placeBid(id: string, amount: number): Observable<AcceptedBid> {
    return this.http.post<AcceptedBid>(this.url(`/${id}/bids`), { amount });
  }

  /** Winner-only (§5.4): returns the hosted checkout URL to redirect to. */
  pay(id: string): Observable<CheckoutRedirect> {
    return this.http.post<CheckoutRedirect>(this.url(`/${id}/pay`), {});
  }

  /** RF-011: subscribe to a scheduled auction (idempotent on the server). */
  register(id: string): Observable<Auction> {
    return this.http.post<Auction>(this.url(`/${id}/registration`), {});
  }

  unregister(id: string): Observable<void> {
    return this.http.delete<void>(this.url(`/${id}/registration`));
  }

  /** Whether the current session is subscribed to this auction. */
  registrationStatus(id: string): Observable<{ registered: boolean }> {
    return this.http.get<{ registered: boolean }>(this.url(`/${id}/registration`));
  }

  /** RF-012: registered auctions starting within the next `withinMinutes`. */
  upcomingRegistrations(withinMinutes = 10): Observable<{ items: Auction[] }> {
    const params = new HttpParams().set('withinMinutes', withinMinutes);
    return this.http.get<{ items: Auction[] }>(
      this.runtimeConfig.buildUrl('/me/registrations/upcoming'),
      { params },
    );
  }

  /** "Mis subastas": auctions the session user registered for (RF-011). */
  myRegistrations(query: { page: number; pageSize: number }): Observable<AuctionListResult> {
    const params = new HttpParams().set('page', query.page).set('pageSize', query.pageSize);
    return this.http.get<AuctionListResult>(this.runtimeConfig.buildUrl('/me/registrations'), {
      params,
    });
  }
}
