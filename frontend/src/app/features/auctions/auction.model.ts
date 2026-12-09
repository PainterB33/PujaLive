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

export interface AuctionDetail extends Auction {
  serverNow: string;
  /** Present on the detail payload once the backend exposes the winner. */
  winnerAlias?: string | null;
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
