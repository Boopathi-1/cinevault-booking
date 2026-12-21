import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { signTicketCode } from "./auth.js";
import { calculatePriceQuote, type PriceQuote, type ScreenFormat, type SeatTier } from "./pricing.js";

export type SeatStatus = "AVAILABLE" | "LOCKED" | "BOOKED";

export interface SeatMapItem {
  seatId: string;
  rowLabel: string;
  seatNumber: number;
  tier: SeatTier;
  status: SeatStatus;
  lockedByCurrentUser: boolean;
  lockExpiresAt: number | null;
}

export class ConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConflictError";
  }
}

export class NotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NotFoundError";
  }
}

export class BookingService {
  constructor(
    private readonly db: DatabaseSync,
    private readonly defaultHoldTtlSec: number = 300,
    private readonly onSeatChange?: (showtimeId: string, payload: Record<string, unknown>) => void
  ) {}

  purgeExpiredLocks(nowMs: number = Date.now()): Array<{ showtimeId: string; seatIds: string[] }> {
    const expired = this.db
      .prepare("SELECT showtime_id, seat_id FROM seat_locks WHERE expires_at <= ?")
      .all(nowMs) as Array<{ showtime_id: string; seat_id: string }>;
    if (expired.length === 0) return [];

    this.db.prepare("DELETE FROM seat_locks WHERE expires_at <= ?").run(nowMs);
    const byShow = new Map<string, string[]>();
    for (const row of expired) {
      const list = byShow.get(row.showtime_id) ?? [];
      list.push(row.seat_id);
      byShow.set(row.showtime_id, list);
    }
    const events: Array<{ showtimeId: string; seatIds: string[] }> = [];
    for (const [showtimeId, seatIds] of byShow.entries()) {
      events.push({ showtimeId, seatIds });
      this.onSeatChange?.(showtimeId, { type: "SEAT_RELEASED", showtimeId, seatIds });
    }
    return events;
  }

  getSeatMap(showtimeId: string, currentUserId?: string): {
    showtime: Record<string, unknown>;
    seats: SeatMapItem[];
  } {
    this.purgeExpiredLocks();
    const showtime = this.db
      .prepare(
        `SELECT s.showtime_id, s.start_time, s.end_time, s.base_price_cents,
                m.movie_id, m.title AS movie_title, m.duration_min, m.rating,
                sc.screen_id, sc.name AS screen_name, sc.format,
                t.theater_id, t.name AS theater_name, t.city
         FROM showtimes s
         JOIN movies m ON m.movie_id = s.movie_id
         JOIN screens sc ON sc.screen_id = s.screen_id
         JOIN theaters t ON t.theater_id = sc.theater_id
         WHERE s.showtime_id = ?`
      )
      .get(showtimeId) as Record<string, unknown> | undefined;

    if (!showtime) {
      throw new NotFoundError(`Showtime ${showtimeId} not found`);
    }

    const screenSeats = this.db
      .prepare(
        "SELECT seat_id, row_label, seat_number, tier FROM screen_seats WHERE screen_id = ? ORDER BY row_label, seat_number"
      )
      .all(showtime.screen_id as string) as Array<{
      seat_id: string;
      row_label: string;
      seat_number: number;
      tier: SeatTier;
    }>;

    const locks = this.db
      .prepare("SELECT seat_id, user_id, expires_at FROM seat_locks WHERE showtime_id = ?")
      .all(showtimeId) as Array<{ seat_id: string; user_id: string; expires_at: number }>;
    const lockMap = new Map(locks.map((l) => [l.seat_id, l]));

    const booked = this.db
      .prepare("SELECT seat_id FROM booking_seats WHERE showtime_id = ? AND active = 1")
      .all(showtimeId) as Array<{ seat_id: string }>;
    const bookedSet = new Set(booked.map((b) => b.seat_id));

    const seats: SeatMapItem[] = screenSeats.map((s) => {
      if (bookedSet.has(s.seat_id)) {
        return {
          seatId: s.seat_id,
          rowLabel: s.row_label,
          seatNumber: s.seat_number,
          tier: s.tier,
          status: "BOOKED",
          lockedByCurrentUser: false,
          lockExpiresAt: null,
        };
      }
      const lock = lockMap.get(s.seat_id);
      if (lock) {
        return {
          seatId: s.seat_id,
          rowLabel: s.row_label,
          seatNumber: s.seat_number,
          tier: s.tier,
          status: "LOCKED",
          lockedByCurrentUser: currentUserId ? lock.user_id === currentUserId : false,
          lockExpiresAt: lock.expires_at,
        };
      }
      return {
        seatId: s.seat_id,
        rowLabel: s.row_label,
        seatNumber: s.seat_number,
        tier: s.tier,
        status: "AVAILABLE",
        lockedByCurrentUser: false,
        lockExpiresAt: null,
      };
    });

    return { showtime, seats };
  }

  lockSeats(params: {
    showtimeId: string;
    userId: string;
    seatIds: string[];
    ttlSeconds?: number;
    promoCode?: string | null;
  }): { expiresAt: number; quote: PriceQuote } {
    const uniqueSeats = Array.from(new Set(params.seatIds.map((s) => s.trim().toUpperCase()))).filter(Boolean);
    if (uniqueSeats.length === 0 || uniqueSeats.length > 8) {
      throw new Error("Select between 1 and 8 seats");
    }

    const ttlMs = (params.ttlSeconds ?? this.defaultHoldTtlSec) * 1000;
    const nowMs = Date.now();
    const expiresAt = nowMs + ttlMs;

    this.db.exec("BEGIN IMMEDIATE");
    let showtimeRow: {
      screen_id: string;
      base_price_cents: number;
      start_time: string;
      format: ScreenFormat;
    };
    let validSeatTiers: Array<{ seatId: string; tier: SeatTier }>;

    try {
      const row = this.db
        .prepare(
          `SELECT s.screen_id, s.base_price_cents, s.start_time, sc.format
           FROM showtimes s JOIN screens sc ON sc.screen_id = s.screen_id
           WHERE s.showtime_id = ?`
        )
        .get(params.showtimeId) as typeof showtimeRow | undefined;

      if (!row) {
        throw new NotFoundError(`Showtime ${params.showtimeId} not found`);
      }
      showtimeRow = row;

      // Clean up expired locks inside the exclusive write lock
      this.db
        .prepare("DELETE FROM seat_locks WHERE showtime_id = ? AND expires_at <= ?")
        .run(params.showtimeId, nowMs);

      const placeholders = uniqueSeats.map(() => "?").join(",");
      const screenSeatRows = this.db
        .prepare(
          `SELECT seat_id, tier FROM screen_seats WHERE screen_id = ? AND seat_id IN (${placeholders})`
        )
        .all(showtimeRow.screen_id, ...uniqueSeats) as Array<{ seat_id: string; tier: SeatTier }>;

      if (screenSeatRows.length !== uniqueSeats.length) {
        throw new NotFoundError("One or more requested seats do not exist on this screen");
      }
      validSeatTiers = screenSeatRows.map((r) => ({ seatId: r.seat_id, tier: r.tier }));

      const bookedConflict = this.db
        .prepare(
          `SELECT seat_id FROM booking_seats WHERE showtime_id = ? AND active = 1 AND seat_id IN (${placeholders})`
        )
        .all(params.showtimeId, ...uniqueSeats) as Array<{ seat_id: string }>;
      if (bookedConflict.length > 0) {
        throw new ConflictError(`Seats already booked: ${bookedConflict.map((b) => b.seat_id).join(", ")}`);
      }

      const lockConflict = this.db
        .prepare(
          `SELECT seat_id, user_id FROM seat_locks WHERE showtime_id = ? AND seat_id IN (${placeholders})`
        )
        .all(params.showtimeId, ...uniqueSeats) as Array<{ seat_id: string; user_id: string }>;
      const heldByOthers = lockConflict.filter((l) => l.user_id !== params.userId);
      if (heldByOthers.length > 0) {
        throw new ConflictError(
          `Seats currently held by another user: ${heldByOthers.map((l) => l.seat_id).join(", ")}`
        );
      }

      const upsertLock = this.db.prepare(
        `INSERT INTO seat_locks (showtime_id, seat_id, user_id, expires_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(showtime_id, seat_id) DO UPDATE SET
           user_id = excluded.user_id,
           expires_at = excluded.expires_at`
      );
      for (const seatId of uniqueSeats) {
        upsertLock.run(params.showtimeId, seatId, params.userId, expiresAt);
      }

      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }

    const quote = calculatePriceQuote({
      basePriceCents: showtimeRow.base_price_cents,
      format: showtimeRow.format,
      startTimeIso: showtimeRow.start_time,
      seats: validSeatTiers,
      promoCode: params.promoCode,
    });

    this.onSeatChange?.(params.showtimeId, {
      type: "SEAT_HELD",
      showtimeId: params.showtimeId,
      seatIds: uniqueSeats,
      expiresAt,
    });

    return { expiresAt, quote };
  }

  releaseSeats(showtimeId: string, userId: string, seatIds: string[]): string[] {
    const uniqueSeats = Array.from(new Set(seatIds.map((s) => s.trim().toUpperCase()))).filter(Boolean);
    if (uniqueSeats.length === 0) return [];
    const placeholders = uniqueSeats.map(() => "?").join(",");
    const res = this.db
      .prepare(
        `DELETE FROM seat_locks WHERE showtime_id = ? AND user_id = ? AND seat_id IN (${placeholders})`
      )
      .run(showtimeId, userId, ...uniqueSeats);
    if (res.changes > 0) {
      this.onSeatChange?.(showtimeId, { type: "SEAT_RELEASED", showtimeId, seatIds: uniqueSeats });
    }
    return uniqueSeats;
  }

  confirmBooking(params: {
    showtimeId: string;
    userId: string;
    seatIds: string[];
    promoCode?: string | null;
    idempotencyKey?: string | null;
  }): Record<string, unknown> {
    const uniqueSeats = Array.from(new Set(params.seatIds.map((s) => s.trim().toUpperCase()))).filter(Boolean);
    if (uniqueSeats.length === 0) {
      throw new Error("At least one seat is required");
    }

    if (params.idempotencyKey) {
      const existing = this.db
        .prepare("SELECT * FROM bookings WHERE idempotency_key = ?")
        .get(params.idempotencyKey) as Record<string, unknown> | undefined;
      if (existing) {
        const seats = this.db
          .prepare("SELECT seat_id, unit_price_cents FROM booking_seats WHERE booking_id = ?")
          .all(existing.booking_id as string);
        return { ...existing, seats, idempotentReplay: true };
      }
    }

    const nowMs = Date.now();
    let bookingId = `bk-${crypto.randomBytes(5).toString("hex")}`;
    let quote: PriceQuote;
    let ticketCode = "";

    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare("DELETE FROM seat_locks WHERE showtime_id = ? AND expires_at <= ?")
        .run(params.showtimeId, nowMs);

      const show = this.db
        .prepare(
          `SELECT s.screen_id, s.base_price_cents, s.start_time, sc.format
           FROM showtimes s JOIN screens sc ON sc.screen_id = s.screen_id
           WHERE s.showtime_id = ?`
        )
        .get(params.showtimeId) as
        | { screen_id: string; base_price_cents: number; start_time: string; format: ScreenFormat }
        | undefined;
      if (!show) {
        throw new NotFoundError(`Showtime ${params.showtimeId} not found`);
      }

      const placeholders = uniqueSeats.map(() => "?").join(",");
      const bookedConflict = this.db
        .prepare(
          `SELECT seat_id FROM booking_seats WHERE showtime_id = ? AND active = 1 AND seat_id IN (${placeholders})`
        )
        .all(params.showtimeId, ...uniqueSeats) as Array<{ seat_id: string }>;
      if (bookedConflict.length > 0) {
        throw new ConflictError(`Seats already booked: ${bookedConflict.map((b) => b.seat_id).join(", ")}`);
      }

      const locks = this.db
        .prepare(
          `SELECT seat_id, user_id FROM seat_locks WHERE showtime_id = ? AND seat_id IN (${placeholders})`
        )
        .all(params.showtimeId, ...uniqueSeats) as Array<{ seat_id: string; user_id: string }>;

      const lockMap = new Map(locks.map((l) => [l.seat_id, l.user_id]));
      for (const seatId of uniqueSeats) {
        const holder = lockMap.get(seatId);
        if (holder && holder !== params.userId) {
          throw new ConflictError(`Seat ${seatId} is held by another user`);
        }
        if (!holder) {
          throw new ConflictError(`Seat ${seatId} hold expired or missing; re-lock seats before checkout`);
        }
      }

      const seatRows = this.db
        .prepare(
          `SELECT seat_id, tier FROM screen_seats WHERE screen_id = ? AND seat_id IN (${placeholders})`
        )
        .all(show.screen_id, ...uniqueSeats) as Array<{ seat_id: string; tier: SeatTier }>;

      quote = calculatePriceQuote({
        basePriceCents: show.base_price_cents,
        format: show.format,
        startTimeIso: show.start_time,
        seats: seatRows.map((r) => ({ seatId: r.seat_id, tier: r.tier })),
        promoCode: params.promoCode,
      });

      ticketCode = signTicketCode(bookingId, params.showtimeId, uniqueSeats);
      const createdAt = new Date().toISOString();

      this.db
        .prepare(
          `INSERT INTO bookings (booking_id, user_id, showtime_id, status, total_cents, refund_cents, promo_code, ticket_code, idempotency_key, created_at)
           VALUES (?, ?, ?, 'CONFIRMED', ?, 0, ?, ?, ?, ?)`
        )
        .run(
          bookingId,
          params.userId,
          params.showtimeId,
          quote.totalCents,
          quote.promoCode,
          ticketCode,
          params.idempotencyKey ?? null,
          createdAt
        );

      const insertSeat = this.db.prepare(
        "INSERT INTO booking_seats (booking_id, showtime_id, seat_id, unit_price_cents, active) VALUES (?, ?, ?, ?, 1)"
      );
      for (const ps of quote.seats) {
        insertSeat.run(bookingId, params.showtimeId, ps.seatId, ps.unitPriceCents);
      }

      this.db
        .prepare(`DELETE FROM seat_locks WHERE showtime_id = ? AND seat_id IN (${placeholders})`)
        .run(params.showtimeId, ...uniqueSeats);

      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }

    this.onSeatChange?.(params.showtimeId, {
      type: "SEAT_BOOKED",
      showtimeId: params.showtimeId,
      seatIds: uniqueSeats,
    });

    return {
      booking_id: bookingId,
      user_id: params.userId,
      showtime_id: params.showtimeId,
      status: "CONFIRMED",
      total_cents: quote.totalCents,
      promo_code: quote.promoCode,
      ticket_code: ticketCode,
      quote,
      seats: quote.seats,
    };
  }

  cancelBooking(bookingId: string, userId: string, isAdmin = false): Record<string, unknown> {
    this.db.exec("BEGIN IMMEDIATE");
    let showtimeId = "";
    let releasedSeats: string[] = [];
    let refundCents = 0;

    try {
      const booking = this.db
        .prepare(
          `SELECT b.*, s.start_time FROM bookings b
           JOIN showtimes s ON s.showtime_id = b.showtime_id
           WHERE b.booking_id = ?`
        )
        .get(bookingId) as Record<string, unknown> | undefined;

      if (!booking) throw new NotFoundError(`Booking ${bookingId} not found`);
      if (!isAdmin && booking.user_id !== userId) {
        throw new Error("Unauthorized to cancel this booking");
      }
      if (booking.status === "CANCELLED") {
        throw new ConflictError("Booking is already cancelled");
      }

      showtimeId = booking.showtime_id as string;
      const hoursUntilShow = (new Date(booking.start_time as string).getTime() - Date.now()) / 3600000;
      const refundRatio = hoursUntilShow >= 2 ? 0.9 : 0.5;
      refundCents = Math.round((booking.total_cents as number) * refundRatio);

      const seatRows = this.db
        .prepare("SELECT seat_id FROM booking_seats WHERE booking_id = ? AND active = 1")
        .all(bookingId) as Array<{ seat_id: string }>;
      releasedSeats = seatRows.map((s) => s.seat_id);

      this.db
        .prepare("UPDATE bookings SET status = 'CANCELLED', refund_cents = ? WHERE booking_id = ?")
        .run(refundCents, bookingId);
      this.db.prepare("UPDATE booking_seats SET active = 0 WHERE booking_id = ?").run(bookingId);

      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }

    if (releasedSeats.length > 0) {
      this.onSeatChange?.(showtimeId, { type: "SEAT_RELEASED", showtimeId, seatIds: releasedSeats });
    }

    return {
      booking_id: bookingId,
      status: "CANCELLED",
      refund_cents: refundCents,
      released_seats: releasedSeats,
    };
  }

  createShowtime(params: {
    movieId: string;
    screenId: string;
    startTimeIso: string;
    basePriceCents: number;
  }): Record<string, unknown> {
    const movie = this.db
      .prepare("SELECT duration_min FROM movies WHERE movie_id = ?")
      .get(params.movieId) as { duration_min: number } | undefined;
    if (!movie) throw new NotFoundError("Movie not found");

    const screen = this.db
      .prepare("SELECT screen_id FROM screens WHERE screen_id = ?")
      .get(params.screenId) as { screen_id: string } | undefined;
    if (!screen) throw new NotFoundError("Screen not found");

    const startMs = new Date(params.startTimeIso).getTime();
    if (Number.isNaN(startMs)) throw new Error("Invalid startTimeIso");
    const endMs = startMs + movie.duration_min * 60000;
    const bufferMs = 20 * 60000;

    const existing = this.db
      .prepare("SELECT showtime_id, start_time, end_time FROM showtimes WHERE screen_id = ?")
      .all(params.screenId) as Array<{ showtime_id: string; start_time: string; end_time: string }>;

    for (const row of existing) {
      const exStart = new Date(row.start_time).getTime() - bufferMs;
      const exEnd = new Date(row.end_time).getTime() + bufferMs;
      if (startMs < exEnd && endMs > exStart) {
        throw new ConflictError(`Showtime overlaps existing screening ${row.showtime_id} (20m cleanup buffer enforced)`);
      }
    }

    const showtimeId = `sh-${crypto.randomBytes(4).toString("hex")}`;
    const endIso = new Date(endMs).toISOString();
    this.db
      .prepare(
        "INSERT INTO showtimes (showtime_id, movie_id, screen_id, start_time, end_time, base_price_cents) VALUES (?, ?, ?, ?, ?, ?)"
      )
      .run(showtimeId, params.movieId, params.screenId, new Date(startMs).toISOString(), endIso, params.basePriceCents);

    return {
      showtime_id: showtimeId,
      movie_id: params.movieId,
      screen_id: params.screenId,
      start_time: new Date(startMs).toISOString(),
      end_time: endIso,
      base_price_cents: params.basePriceCents,
    };
  }

  getAnalytics(): Record<string, unknown> {
    const totals = this.db
      .prepare(
        `SELECT
           COUNT(*) AS total_bookings,
           SUM(CASE WHEN status = 'CONFIRMED' THEN 1 ELSE 0 END) AS confirmed_bookings,
           SUM(CASE WHEN status = 'CANCELLED' THEN 1 ELSE 0 END) AS cancelled_bookings,
           COALESCE(SUM(CASE WHEN status = 'CONFIRMED' THEN total_cents ELSE total_cents - refund_cents END), 0) AS net_revenue_cents
         FROM bookings`
      )
      .get() as Record<string, unknown>;

    const byMovie = this.db
      .prepare(
        `SELECT m.title, COUNT(DISTINCT b.booking_id) AS bookings,
                COALESCE(SUM(CASE WHEN b.status = 'CONFIRMED' THEN b.total_cents ELSE 0 END), 0) AS revenue_cents
         FROM movies m
         LEFT JOIN showtimes s ON s.movie_id = m.movie_id
         LEFT JOIN bookings b ON b.showtime_id = s.showtime_id
         GROUP BY m.movie_id, m.title`
      )
      .all();

    return { totals, byMovie };
  }
}
