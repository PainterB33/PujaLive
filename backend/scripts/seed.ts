import { pathToFileURL } from "node:url";
import { inArray } from "drizzle-orm";
import sharp from "sharp";
import type { AuctionCategory } from "../src/domain/auction.js";
import type { PaymentStatus } from "../src/domain/payment.js";
import type { PhotoStorage, ProcessedPhoto } from "../src/application/ports.js";
import { PAYMENT_WINDOW_MS } from "../src/domain/bid.js";
import { EnvValidationError, loadEnv } from "../src/config/env.js";
import type { DbInstance } from "../src/infrastructure/db/client.js";
import { createDb } from "../src/infrastructure/db/client.js";
import { runMigrations } from "../src/infrastructure/db/migrate.js";
import { createPhotoStorage } from "../src/infrastructure/photos/photo-storage.js";
import { auctions, bids, payments, users } from "../src/infrastructure/db/schema.js";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

const CATEGORY_COLORS: Record<AuctionCategory, { background: string; foreground: string }> = {
  electronics: { background: "#1D4ED8", foreground: "#FFFFFF" },
  home: { background: "#0B7A4B", foreground: "#FFFFFF" },
  fashion: { background: "#D7191C", foreground: "#FFFFFF" },
  sports: { background: "#F59E0B", foreground: "#0A1633" },
  books: { background: "#7C3AED", foreground: "#FFFFFF" },
  toys: { background: "#EC4899", foreground: "#FFFFFF" },
  art: { background: "#B45309", foreground: "#FFFFFF" },
  other: { background: "#4A5568", foreground: "#FFFFFF" },
};

interface SeedUser {
  id: string;
  name: string;
  alias: string;
  email: string;
  createdAt: Date;
}

interface SeedPayment {
  status: PaymentStatus;
  providerRef?: string;
}

interface SeedAuction {
  id: string;
  sellerId: string;
  title: string;
  description: string;
  category: AuctionCategory;
  startingPrice: number;
  minIncrement: number;
  startsAt: Date;
  closesAt: Date;
  status: "scheduled" | "live" | "ended" | "cancelled";
  bidCount: number;
  payment?: SeedPayment;
  createdAt: Date;
}

export interface SeedDeps {
  db: DbInstance;
  photoStorage: PhotoStorage;
  now?: Date;
  paymentProvider?: string;
}

export interface SeedReport {
  usersCreated: number;
  auctionsCreated: number;
  bidsInserted: number;
  paymentsInserted: number;
  photosStored: number;
}

function seedId(seed: number): string {
  return `00000000-0000-4000-8000-${seed.toString(16).padStart(12, "0")}`;
}

function numericSeed(id: string): number {
  return Number.parseInt(id.slice(-12), 16);
}

function at(now: Date, offsetMs: number): Date {
  return new Date(now.getTime() + offsetMs);
}

function durationSeconds(startsAt: Date, closesAt: Date): number {
  return Math.round((closesAt.getTime() - startsAt.getTime()) / 1000);
}

function buildUsers(now: Date): SeedUser[] {
  const base = [
    ["Demo User", "demo-user-9001", "demo@pujalive.local"],
    ["Andrés Gómez", "andres-gomez-9002", "seller-tech@pujalive.local"],
    ["Lucía Fernández", "lucia-fernandez-9003", "seller-home@pujalive.local"],
    ["Camila Rojas", "camila-rojas-9004", "seller-fashion@pujalive.local"],
    ["Julián Pérez", "julian-perez-9005", "seller-sports@pujalive.local"],
    ["Norte Subastas", "norte-subastas-9006", "bidder-norte@pujalive.local"],
    ["Sur Remates", "sur-remates-9007", "bidder-sur@pujalive.local"],
    ["Centro Pujas", "centro-pujas-9008", "bidder-centro@pujalive.local"],
  ] as const;

  return base.map(([name, alias, email], index) => ({
    id: seedId(index + 1),
    name,
    alias,
    email,
    createdAt: at(now, -(base.length - index) * DAY_MS),
  }));
}

function auction(
  seed: number,
  sellerId: string,
  title: string,
  description: string,
  category: AuctionCategory,
  startingPrice: number,
  minIncrement: number,
  startsAt: Date,
  closesAt: Date,
  status: SeedAuction["status"],
  bidCount: number,
  createdAt: Date,
  payment?: SeedPayment,
): SeedAuction {
  return {
    id: seedId(seed),
    sellerId,
    title,
    description,
    category,
    startingPrice,
    minIncrement,
    startsAt,
    closesAt,
    status,
    bidCount,
    createdAt,
    ...(payment ? { payment } : {}),
  };
}

function buildAuctions(now: Date, users: SeedUser[]): SeedAuction[] {
  const [demo, tech, home, fashion, sports, norte, sur, centro] = users;
  if (!demo || !tech || !home || !fashion || !sports || !norte || !sur || !centro) {
    throw new Error("seed users are incomplete");
  }

  const sellerTech = tech.id;
  const sellerHome = home.id;
  const sellerFashion = fashion.id;
  const sellerSports = sports.id;
  const sellerNorte = norte.id;
  const sellerSur = sur.id;
  const sellerCentro = centro.id;
  void demo;

  const list: SeedAuction[] = [];

  const addScheduled = (
    seed: number,
    sellerId: string,
    title: string,
    category: AuctionCategory,
    startingPrice: number,
    minIncrement: number,
    startsInMs: number,
    durationMs: number,
  ): void => {
    const startsAt = at(now, startsInMs);
    const closesAt = at(now, startsInMs + durationMs);
    list.push(
      auction(
        seed,
        sellerId,
        title,
        `${title} — lote de demostración publicado para la demo de PujaLive.`,
        category,
        startingPrice,
        minIncrement,
        startsAt,
        closesAt,
        "scheduled",
        0,
        at(now, -DAY_MS),
      ),
    );
  };

  addScheduled(
    101,
    sellerTech,
    "MacBook Air M2 13 pulgadas",
    "electronics",
    2_400_000,
    50_000,
    2 * HOUR_MS,
    2 * HOUR_MS,
  );
  addScheduled(
    102,
    sellerHome,
    "Sofá modular 3 puestos",
    "home",
    850_000,
    25_000,
    DAY_MS,
    2 * DAY_MS,
  );
  addScheduled(
    103,
    sellerFashion,
    "Chaqueta de cuero talla M",
    "fashion",
    320_000,
    10_000,
    3 * DAY_MS,
    DAY_MS,
  );
  addScheduled(
    104,
    sellerSports,
    "Bicicleta MTB rígida 29 pulgadas",
    "sports",
    1_100_000,
    30_000,
    5 * DAY_MS,
    3 * DAY_MS,
  );
  addScheduled(
    124,
    sellerCentro,
    "Colección de vinilos clásicos",
    "other",
    180_000,
    5_000,
    6 * HOUR_MS,
    12 * HOUR_MS,
  );

  const addLive = (
    seed: number,
    sellerId: string,
    title: string,
    category: AuctionCategory,
    startingPrice: number,
    minIncrement: number,
    startedAgoMs: number,
    closesInMs: number,
    bidCount: number,
  ): void => {
    const closesAt = at(now, closesInMs);
    const startsAt = at(now, closesInMs - (startedAgoMs + closesInMs));
    list.push(
      auction(
        seed,
        sellerId,
        title,
        `${title} — subasta en vivo de demostración.`,
        category,
        startingPrice,
        minIncrement,
        startsAt,
        closesAt,
        "live",
        bidCount,
        at(startsAt, -2 * HOUR_MS),
      ),
    );
  };

  addLive(
    105,
    sellerTech,
    "iPhone 13 128 GB",
    "electronics",
    950_000,
    20_000,
    20 * MINUTE_MS,
    40 * MINUTE_MS,
    3,
  );
  addLive(
    106,
    sellerHome,
    "Lavadora Samsung 17 kg",
    "home",
    780_000,
    15_000,
    5 * MINUTE_MS,
    55 * MINUTE_MS,
    2,
  );
  addLive(
    107,
    sellerFashion,
    "Vestido floral talla S",
    "fashion",
    120_000,
    10_000,
    2 * HOUR_MS,
    HOUR_MS,
    4,
  );
  addLive(
    108,
    sellerSports,
    "Par de pesas olímpicas 20 kg",
    "sports",
    260_000,
    10_000,
    2 * MINUTE_MS,
    8 * MINUTE_MS,
    2,
  );
  addLive(
    109,
    sellerNorte,
    "Colección de física universitaria",
    "books",
    90_000,
    5_000,
    3 * HOUR_MS,
    3 * HOUR_MS,
    0,
  );
  addLive(
    123,
    sellerSports,
    "Guantes de boxeo 12 oz",
    "sports",
    140_000,
    5_000,
    15 * MINUTE_MS,
    45 * MINUTE_MS,
    1,
  );

  const addEnded = (
    seed: number,
    sellerId: string,
    title: string,
    category: AuctionCategory,
    startingPrice: number,
    minIncrement: number,
    closesAgoMs: number,
    durationMs: number,
    bidCount: number,
    payment?: SeedPayment,
  ): void => {
    const closesAt = at(now, -closesAgoMs);
    const startsAt = at(closesAt, -durationMs);
    list.push(
      auction(
        seed,
        sellerId,
        title,
        `${title} — subasta finalizada de demostración.`,
        category,
        startingPrice,
        minIncrement,
        startsAt,
        closesAt,
        "ended",
        bidCount,
        at(startsAt, -DAY_MS),
        payment,
      ),
    );
  };

  addEnded(
    110,
    sellerTech,
    "Nintendo Switch OLED",
    "electronics",
    1_500_000,
    30_000,
    20 * HOUR_MS,
    2 * HOUR_MS,
    3,
    { status: "pending" },
  );
  addEnded(
    111,
    sellerHome,
    "Nevera Midea 300 L",
    "home",
    1_200_000,
    25_000,
    6 * HOUR_MS,
    3 * HOUR_MS,
    2,
    { status: "pending" },
  );
  addEnded(
    112,
    sellerFashion,
    "Bolso de cuero artesanal",
    "fashion",
    450_000,
    15_000,
    2 * HOUR_MS,
    HOUR_MS,
    1,
    { status: "pending" },
  );
  addEnded(
    113,
    sellerSports,
    "Raqueta de tenis Wilson",
    "sports",
    380_000,
    10_000,
    30 * MINUTE_MS,
    30 * MINUTE_MS,
    2,
    { status: "pending" },
  );

  addEnded(
    114,
    sellerTech,
    "Kindle Paperwhite 11ª gen",
    "electronics",
    620_000,
    15_000,
    3 * DAY_MS,
    4 * HOUR_MS,
    3,
    {
      status: "paid",
      providerRef: `seed-paid-${seedId(114)}`,
    },
  );
  addEnded(
    115,
    sellerHome,
    "Cafetera espresso Gaggia",
    "home",
    540_000,
    12_000,
    2 * DAY_MS,
    2 * HOUR_MS,
    2,
    {
      status: "paid",
      providerRef: `seed-paid-${seedId(115)}`,
    },
  );
  addEnded(
    116,
    sellerSur,
    "Óleo original 60x80 cm",
    "art",
    2_000_000,
    50_000,
    DAY_MS,
    6 * HOUR_MS,
    1,
    {
      status: "paid",
      providerRef: `seed-paid-${seedId(116)}`,
    },
  );

  addEnded(
    117,
    sellerNorte,
    "LEGO Technic Bugatti",
    "toys",
    850_000,
    20_000,
    3 * DAY_MS,
    3 * HOUR_MS,
    2,
    { status: "expired" },
  );
  addEnded(
    118,
    sellerCentro,
    "Primera edición Cien años de soledad",
    "books",
    1_300_000,
    30_000,
    2 * DAY_MS,
    HOUR_MS,
    1,
    { status: "expired" },
  );

  addEnded(
    119,
    sellerTech,
    "Lote misterioso de garage",
    "other",
    75_000,
    5_000,
    DAY_MS,
    2 * HOUR_MS,
    0,
  );
  addEnded(
    120,
    sellerSports,
    "Caja de herramientas mixta",
    "other",
    160_000,
    8_000,
    12 * HOUR_MS,
    HOUR_MS,
    0,
  );

  const addCancelled = (
    seed: number,
    sellerId: string,
    title: string,
    category: AuctionCategory,
    startingPrice: number,
    minIncrement: number,
    startsInMs: number,
    durationMs: number,
  ): void => {
    const startsAt = at(now, startsInMs);
    const closesAt = at(now, startsInMs + durationMs);
    list.push(
      auction(
        seed,
        sellerId,
        title,
        `${title} — subasta cancelada de demostración.`,
        category,
        startingPrice,
        minIncrement,
        startsAt,
        closesAt,
        "cancelled",
        0,
        at(now, -2 * DAY_MS),
      ),
    );
  };

  addCancelled(
    121,
    sellerTech,
    "iPad Air 5 64 GB",
    "electronics",
    1_700_000,
    40_000,
    DAY_MS,
    2 * HOUR_MS,
  );
  addCancelled(
    122,
    sellerFashion,
    "Botas de montaña impermeables",
    "fashion",
    290_000,
    10_000,
    2 * DAY_MS,
    DAY_MS,
  );

  return list;
}

function categorySvg(category: AuctionCategory): string {
  const colors = CATEGORY_COLORS[category];
  const label = category.toUpperCase();
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="800" viewBox="0 0 1200 800">
  <rect width="1200" height="800" fill="${colors.background}"/>
  <rect x="48" y="48" width="1104" height="704" fill="none" stroke="${colors.foreground}" stroke-width="10"/>
  <text x="600" y="390" text-anchor="middle" font-family="Arial, Helvetica, sans-serif" font-size="120" font-weight="700" fill="${colors.foreground}">${label}</text>
  <text x="600" y="520" text-anchor="middle" font-family="Arial, Helvetica, sans-serif" font-size="44" font-weight="600" fill="${colors.foreground}" opacity="0.85">PUJALIVE DEMO</text>
</svg>`;
}

async function generatedCategoryPhoto(category: AuctionCategory): Promise<ProcessedPhoto> {
  const data = await sharp(Buffer.from(categorySvg(category)))
    .resize({ width: 1200, height: 800, fit: "fill" })
    .webp({ quality: 82 })
    .toBuffer();
  return { data: new Uint8Array(data), contentType: "image/webp" };
}

function bidRowsFor(
  spec: SeedAuction,
  users: SeedUser[],
  now: Date,
): {
  id: string;
  auctionId: string;
  bidderId: string;
  amount: number;
  seq: number;
  acceptedAt: Date;
}[] {
  if (spec.bidCount === 0) return [];
  const bidders = users.filter((user) => user.id !== spec.sellerId);
  if (bidders.length === 0) throw new Error(`auction ${spec.id} has no available bidders`);

  const windowEnd =
    spec.status === "ended"
      ? spec.closesAt.getTime()
      : Math.min(spec.closesAt.getTime(), now.getTime());
  const windowStart = spec.startsAt.getTime();
  const span = Math.max(1, windowEnd - windowStart);

  return Array.from({ length: spec.bidCount }, (_, index) => {
    const bidder = bidders[index % bidders.length];
    if (!bidder) throw new Error(`auction ${spec.id} bidder missing`);
    return {
      id: seedId(3000 + numericSeed(spec.id) * 10 + index),
      auctionId: spec.id,
      bidderId: bidder.id,
      amount: spec.startingPrice + spec.minIncrement * index,
      seq: index + 1,
      acceptedAt: new Date(windowStart + (span * (index + 1)) / (spec.bidCount + 1)),
    };
  });
}

export async function runSeed(deps: SeedDeps): Promise<SeedReport> {
  const now = deps.now ?? new Date();
  const paymentProvider = deps.paymentProvider ?? "fake";
  const usersSpec = buildUsers(now);
  const auctionsSpec = buildAuctions(now, usersSpec);

  const userIds = usersSpec.map((user) => user.id);
  const existingUsers = await deps.db
    .select({ id: users.id })
    .from(users)
    .where(inArray(users.id, userIds));
  const existingUserIds = new Set(existingUsers.map((row) => row.id));

  let usersCreated = 0;
  for (const user of usersSpec) {
    if (existingUserIds.has(user.id)) continue;
    await deps.db.insert(users).values({
      id: user.id,
      name: user.name,
      alias: user.alias,
      email: user.email,
      passwordHash: null,
      isDemo: true,
      createdAt: user.createdAt,
    });
    usersCreated += 1;
  }

  const auctionIds = auctionsSpec.map((auction) => auction.id);
  const existingAuctions = await deps.db
    .select({ id: auctions.id })
    .from(auctions)
    .where(inArray(auctions.id, auctionIds));
  const existingAuctionIds = new Set(existingAuctions.map((row) => row.id));
  const missingAuctions = auctionsSpec.filter((auction) => !existingAuctionIds.has(auction.id));

  const neededCategories = [...new Set(missingAuctions.map((auction) => auction.category))];
  const photoUrls = new Map<AuctionCategory, string>();
  for (const category of neededCategories) {
    photoUrls.set(category, await deps.photoStorage.store(await generatedCategoryPhoto(category)));
  }

  let auctionsCreated = 0;
  let bidsInserted = 0;
  let paymentsInserted = 0;

  for (const spec of missingAuctions) {
    const photoUrl = photoUrls.get(spec.category);
    if (!photoUrl) throw new Error(`missing generated photo for category ${spec.category}`);
    const bidRows = bidRowsFor(spec, usersSpec, now);
    const lastBid = bidRows.at(-1);
    const currentPrice = lastBid?.amount ?? null;
    const leaderId = lastBid?.bidderId ?? null;
    const winnerId = spec.status === "ended" ? leaderId : null;
    const duration = durationSeconds(spec.startsAt, spec.closesAt);

    await deps.db.transaction(async (tx) => {
      await tx.insert(auctions).values({
        id: spec.id,
        sellerId: spec.sellerId,
        title: spec.title,
        description: spec.description,
        category: spec.category,
        photoUrl,
        startingPrice: spec.startingPrice,
        minIncrement: spec.minIncrement,
        startsAt: spec.startsAt,
        durationSeconds: duration,
        closesAt: spec.closesAt,
        status: spec.status,
        currentPrice,
        bidCount: spec.bidCount,
        leaderId,
        winnerId,
        isDemo: true,
        createdAt: spec.createdAt,
      });

      if (bidRows.length > 0) {
        await tx.insert(bids).values(bidRows);
      }

      if (spec.payment && winnerId) {
        const dueAt = new Date(spec.closesAt.getTime() + PAYMENT_WINDOW_MS);
        await tx.insert(payments).values({
          id: seedId(5000 + numericSeed(spec.id)),
          auctionId: spec.id,
          winnerId,
          amount: currentPrice ?? spec.startingPrice,
          status: spec.payment.status,
          provider: paymentProvider,
          providerRef: spec.payment.providerRef ?? null,
          dueAt,
          createdAt: spec.closesAt,
          updatedAt:
            spec.payment.status === "paid"
              ? new Date(spec.closesAt.getTime() + HOUR_MS)
              : spec.payment.status === "expired"
                ? dueAt
                : spec.closesAt,
        });
        paymentsInserted += 1;
      }
    });

    auctionsCreated += 1;
    bidsInserted += bidRows.length;
  }

  return {
    usersCreated,
    auctionsCreated,
    bidsInserted,
    paymentsInserted,
    photosStored: photoUrls.size,
  };
}

async function main(): Promise<void> {
  let env;
  try {
    env = loadEnv();
  } catch (error) {
    if (error instanceof EnvValidationError) {
      console.error(error.message);
      process.exit(1);
    }
    throw error;
  }

  await runMigrations(env.MIGRATION_DATABASE_URL);
  const conn = createDb(env.DATABASE_URL);
  try {
    const report = await runSeed({
      db: conn.db,
      photoStorage: createPhotoStorage(env),
      paymentProvider: env.PAYMENT_PROVIDER,
    });
    console.log("PujaLive seed completed", report);
  } finally {
    await conn.close();
  }
}

const invokedAsScript =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedAsScript) {
  main().catch((error) => {
    console.error("Seed failed:", error);
    process.exit(1);
  });
}
