export type SeatTier = "STANDARD" | "PREMIUM" | "RECLINER";
export type ScreenFormat = "2D" | "3D" | "IMAX" | "DOLBY";

export interface PricedSeat {
  seatId: string;
  tier: SeatTier;
  unitPriceCents: number;
}

export interface PriceQuote {
  seats: PricedSeat[];
  subtotalCents: number;
  surgeApplied: boolean;
  promoCode: string | null;
  discountCents: number;
  convenienceFeeCents: number;
  taxCents: number;
  totalCents: number;
}

const TIER_MULTIPLIER: Record<SeatTier, number> = {
  STANDARD: 1.0,
  PREMIUM: 1.35,
  RECLINER: 1.75,
};

const FORMAT_SURCHARGE_CENTS: Record<ScreenFormat, number> = {
  "2D": 0,
  "3D": 300,
  IMAX: 600,
  DOLBY: 500,
};

const PROMO_RULES: Record<string, number> = {
  SAVE20: 0.2,
  STUDENT15: 0.15,
  WELCOME10: 0.1,
};

export function isPrimeTimeOrWeekend(startIso: string): boolean {
  const dt = new Date(startIso);
  const day = dt.getUTCDay(); // 0=Sun, 5=Fri, 6=Sat
  const hour = dt.getUTCHours();
  return day === 0 || day === 5 || day === 6 || hour >= 18;
}

export function calculatePriceQuote(params: {
  basePriceCents: number;
  format: ScreenFormat;
  startTimeIso: string;
  seats: Array<{ seatId: string; tier: SeatTier }>;
  promoCode?: string | null;
}): PriceQuote {
  const surgeApplied = isPrimeTimeOrWeekend(params.startTimeIso);
  const surgeMultiplier = surgeApplied ? 1.15 : 1.0;
  const formatAdd = FORMAT_SURCHARGE_CENTS[params.format] ?? 0;

  const pricedSeats: PricedSeat[] = params.seats.map((s) => {
    const raw = (params.basePriceCents * TIER_MULTIPLIER[s.tier] + formatAdd) * surgeMultiplier;
    return {
      seatId: s.seatId,
      tier: s.tier,
      unitPriceCents: Math.round(raw),
    };
  });

  const subtotalCents = pricedSeats.reduce((acc, s) => acc + s.unitPriceCents, 0);
  const normalizedPromo = params.promoCode?.trim().toUpperCase() || null;
  const discountRate = normalizedPromo ? PROMO_RULES[normalizedPromo] ?? 0 : 0;
  const discountCents = Math.round(subtotalCents * discountRate);
  const discountedSubtotal = Math.max(0, subtotalCents - discountCents);
  const convenienceFeeCents = pricedSeats.length * 150;
  const taxCents = Math.round((discountedSubtotal + convenienceFeeCents) * 0.08);
  const totalCents = discountedSubtotal + convenienceFeeCents + taxCents;

  return {
    seats: pricedSeats,
    subtotalCents,
    surgeApplied,
    promoCode: discountRate > 0 ? normalizedPromo : null,
    discountCents,
    convenienceFeeCents,
    taxCents,
    totalCents,
  };
}
