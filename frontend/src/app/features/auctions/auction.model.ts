/** Mirrors PublicAuction / AuctionDetail from the backend (camelCase JSON). */
export type AuctionStatus = 'scheduled' | 'live' | 'ended' | 'cancelled';
export type AuctionCategory =
  'electronics' | 'home' | 'fashion' | 'sports' | 'books' | 'toys' | 'art' | 'other';

export const AUCTION_CATEGORIES: AuctionCategory[] = [
  'electronics',
  'home',
  'fashion',
  'sports',
  'books',
  'toys',
  'art',
  'other',
];

export interface Auction {
  id: string;
  title: string;
  description: string;
  category: AuctionCategory;
  photoUrl: string;
  startingPrice: number;
  minIncrement: number;
  startsAt: string;
  closesAt: string;
  durationSeconds: number;
  status: AuctionStatus;
  currentPrice: number | null;
  bidCount: number;
  sellerAlias: string;
  isDemo: boolean;
  createdAt: string;
}

/** Winner payment state (§5.4, RN-09). */
export type PaymentStatus = 'pending' | 'paid' | 'expired';

export interface AuctionPayment {
  status: PaymentStatus;
  amount: number;
  dueAt: string;
}

export interface AuctionDetail extends Auction {
  serverNow: string;
  winnerAlias: string | null;
  leaderAlias: string | null;
  payment: AuctionPayment | null;
}

/** Response of POST /auctions/:id/pay — redirect target for hosted checkout. */
export interface CheckoutRedirect {
  paymentId: string;
  checkoutUrl: string;
  sessionId: string;
}

/** Public bid row exposed by the SSE snapshot/history (RNF-010). */
export interface RecentBid {
  id: string;
  bidderAlias: string;
  amount: number;
  seq: number;
  acceptedAt: string;
}

/** Initial payload sent by GET /auctions/:id/stream (§5.3). */
export interface AuctionStreamSnapshot {
  auction: AuctionDetail;
  recentBids: RecentBid[];
  viewers: number;
}

/** Live `bid` SSE event payload (aliases only, never internal ids). */
export interface AuctionBidEvent {
  bidId: string;
  bidderAlias: string;
  amount: number;
  seq: number;
  currentPrice: number;
  closesAt: string;
  acceptedAt: string;
}

/** Live `status` SSE event payload. */
export interface AuctionStatusEvent {
  status: AuctionStatus;
  winnerAlias?: string | null;
}

/** Live `viewers` SSE event payload. */
export interface AuctionViewersEvent {
  viewers: number;
}

export interface AuctionListQuery {
  q?: string;
  category?: AuctionCategory;
  status?: AuctionStatus;
  page: number;
  pageSize: number;
}

export interface AuctionListResult {
  items: Auction[];
  total: number;
  page: number;
  pageSize: number;
}
