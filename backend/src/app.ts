import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import cors from "cors";
import express from "express";
import { WebSocketServer, WebSocket } from "ws";
import {
  hashPassword,
  requireAdmin,
  requireAuth,
  signJwt,
  verifyPassword,
  type AuthedRequest,
} from "./auth.js";
import { BookingService, ConflictError, NotFoundError } from "./bookingService.js";
import { createDatabase } from "./db.js";

export interface CineVaultServer {
  app: express.Express;
  server: http.Server;
  wss: WebSocketServer;
  service: BookingService;
  close: () => Promise<void>;
}

export function createCineVaultServer(options?: {
  dbPath?: string;
  holdTtlSeconds?: number;
}): CineVaultServer {
  const defaultDb = process.env.VERCEL ? "/tmp/cinevault.db" : "./data/cinevault.db";
  const dbPath = options?.dbPath ?? process.env.DATABASE_PATH ?? defaultDb;
  const holdTtl = options?.holdTtlSeconds ?? Number(process.env.SEAT_HOLD_TTL_SECONDS || 300);

  const db = createDatabase(dbPath);
  const app = express();
  app.use(cors());
  app.use(express.json());

  const server = http.createServer(app);
  const wss = new WebSocketServer({ server, path: "/ws" });
  const rooms = new Map<string, Set<WebSocket>>();

  const broadcast = (showtimeId: string, payload: Record<string, unknown>) => {
    const clients = rooms.get(showtimeId);
    if (!clients) return;
    const msg = JSON.stringify(payload);
    for (const ws of clients) {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(msg);
      }
    }
  };

  wss.on("connection", (ws, req) => {
    const url = new URL(req.url || "/", "http://localhost");
    const showtimeId = url.searchParams.get("showtimeId") || "global";
    if (!rooms.has(showtimeId)) rooms.set(showtimeId, new Set());
    rooms.get(showtimeId)!.add(ws);
    ws.on("close", () => {
      rooms.get(showtimeId)?.delete(ws);
    });
  });

  const service = new BookingService(db, holdTtl, broadcast);
  const sweepTimer = setInterval(() => {
    service.purgeExpiredLocks();
  }, 5000);
  sweepTimer.unref();

  app.get("/api/health", (_req, res) => {
    res.json({ status: "ok", holdTtlSeconds: holdTtl });
  });

  app.post("/api/auth/register", (req, res) => {
    const { email, name, password } = req.body as { email?: string; name?: string; password?: string };
    if (!email || !name || !password || password.length < 6) {
      res.status(400).json({ error: "Valid email, name, and password (6+ chars) required" });
      return;
    }
    const existing = db.prepare("SELECT user_id FROM users WHERE email = ?").get(email.toLowerCase());
    if (existing) {
      res.status(409).json({ error: "Email already registered" });
      return;
    }
    const userId = `usr-${crypto.randomBytes(5).toString("hex")}`;
    db.prepare(
      "INSERT INTO users (user_id, email, name, role, password_hash, created_at) VALUES (?, ?, ?, 'CUSTOMER', ?, ?)"
    ).run(userId, email.toLowerCase(), name, hashPassword(password), new Date().toISOString());

    const user = { userId, email: email.toLowerCase(), name, role: "CUSTOMER" as const };
    res.status(201).json({ token: signJwt(user), user });
  });

  app.post("/api/auth/login", (req, res) => {
    const { email, password } = req.body as { email?: string; password?: string };
    if (!email || !password) {
      res.status(400).json({ error: "Email and password required" });
      return;
    }
    const row = db
      .prepare("SELECT user_id, email, name, role, password_hash FROM users WHERE email = ?")
      .get(email.toLowerCase()) as
      | { user_id: string; email: string; name: string; role: "CUSTOMER" | "ADMIN"; password_hash: string }
      | undefined;

    if (!row || !verifyPassword(password, row.password_hash)) {
      res.status(401).json({ error: "Invalid credentials" });
      return;
    }
    const user = { userId: row.user_id, email: row.email, name: row.name, role: row.role };
    res.json({ token: signJwt(user), user });
  });

  app.get("/api/movies", (_req, res) => {
    const movies = db.prepare("SELECT * FROM movies ORDER BY title").all();
    const showtimes = db
      .prepare(
        `SELECT s.showtime_id, s.movie_id, s.screen_id, s.start_time, s.end_time, s.base_price_cents,
                sc.name AS screen_name, sc.format, t.name AS theater_name, t.city
         FROM showtimes s
         JOIN screens sc ON sc.screen_id = s.screen_id
         JOIN theaters t ON t.theater_id = sc.theater_id
         ORDER BY s.start_time`
      )
      .all();
    res.json({ movies, showtimes });
  });

  app.get("/api/showtimes/:id/seats", (req: AuthedRequest, res) => {
    const authHeader = req.headers.authorization;
    let userId: string | undefined;
    if (authHeader?.startsWith("Bearer ")) {
      // Optional identity so caller sees which locked seats belong to them
      try {
        const parts = authHeader.slice(7).split(".");
        if (parts.length === 3) {
          const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
          userId = payload.userId;
        }
      } catch {
        // ignore invalid optional token
      }
    }
    try {
      const data = service.getSeatMap(String(req.params.id), userId);
      res.json(data);
    } catch (err) {
      if (err instanceof NotFoundError) {
        res.status(404).json({ error: err.message });
        return;
      }
      throw err;
    }
  });

  app.post("/api/showtimes/:id/lock", requireAuth, (req: AuthedRequest, res) => {
    const { seatIds, promoCode, ttlSeconds } = req.body as {
      seatIds?: string[];
      promoCode?: string;
      ttlSeconds?: number;
    };
    if (!Array.isArray(seatIds) || seatIds.length === 0) {
      res.status(400).json({ error: "seatIds array is required" });
      return;
    }
    try {
      const result = service.lockSeats({
        showtimeId: String(req.params.id),
        userId: req.user!.userId,
        seatIds,
        promoCode,
        ttlSeconds,
      });
      res.json(result);
    } catch (err) {
      if (err instanceof ConflictError) {
        res.status(409).json({ error: err.message });
      } else if (err instanceof NotFoundError) {
        res.status(404).json({ error: err.message });
      } else {
        res.status(400).json({ error: (err as Error).message });
      }
    }
  });

  app.post("/api/showtimes/:id/release", requireAuth, (req: AuthedRequest, res) => {
    const { seatIds } = req.body as { seatIds?: string[] };
    const released = service.releaseSeats(String(req.params.id), req.user!.userId, seatIds || []);
    res.json({ released });
  });

  app.post("/api/bookings/confirm", requireAuth, (req: AuthedRequest, res) => {
    const { showtimeId, seatIds, promoCode } = req.body as {
      showtimeId?: string;
      seatIds?: string[];
      promoCode?: string;
    };
    if (!showtimeId || !Array.isArray(seatIds) || seatIds.length === 0) {
      res.status(400).json({ error: "showtimeId and seatIds are required" });
      return;
    }
    const idempotencyKey = (req.headers["idempotency-key"] as string | undefined) || null;
    try {
      const booking = service.confirmBooking({
        showtimeId,
        userId: req.user!.userId,
        seatIds,
        promoCode,
        idempotencyKey,
      });
      res.status(201).json(booking);
    } catch (err) {
      if (err instanceof ConflictError) {
        res.status(409).json({ error: err.message });
      } else if (err instanceof NotFoundError) {
        res.status(404).json({ error: err.message });
      } else {
        res.status(400).json({ error: (err as Error).message });
      }
    }
  });

  app.get("/api/bookings/my", requireAuth, (req: AuthedRequest, res) => {
    const rows = db
      .prepare(
        `SELECT b.*, m.title AS movie_title, s.start_time, sc.name AS screen_name, sc.format, t.name AS theater_name
         FROM bookings b
         JOIN showtimes s ON s.showtime_id = b.showtime_id
         JOIN movies m ON m.movie_id = s.movie_id
         JOIN screens sc ON sc.screen_id = s.screen_id
         JOIN theaters t ON t.theater_id = sc.theater_id
         WHERE b.user_id = ?
         ORDER BY b.created_at DESC`
      )
      .all(req.user!.userId) as Array<Record<string, unknown>>;

    const seatStmt = db.prepare("SELECT seat_id, unit_price_cents, active FROM booking_seats WHERE booking_id = ?");
    const enriched = rows.map((r) => ({
      ...r,
      seats: seatStmt.all(r.booking_id as string),
    }));
    res.json(enriched);
  });

  app.post("/api/bookings/:id/cancel", requireAuth, (req: AuthedRequest, res) => {
    try {
      const out = service.cancelBooking(String(req.params.id), req.user!.userId, req.user!.role === "ADMIN");
      res.json(out);
    } catch (err) {
      if (err instanceof NotFoundError) {
        res.status(404).json({ error: err.message });
      } else if (err instanceof ConflictError) {
        res.status(409).json({ error: err.message });
      } else {
        res.status(403).json({ error: (err as Error).message });
      }
    }
  });

  app.get("/api/admin/screens", requireAuth, requireAdmin, (_req, res) => {
    const screens = db
      .prepare(
        `SELECT sc.*, t.name AS theater_name, t.city
         FROM screens sc JOIN theaters t ON t.theater_id = sc.theater_id`
      )
      .all();
    res.json(screens);
  });

  app.post("/api/admin/showtimes", requireAuth, requireAdmin, (req, res) => {
    const { movieId, screenId, startTimeIso, basePriceCents } = req.body as {
      movieId?: string;
      screenId?: string;
      startTimeIso?: string;
      basePriceCents?: number;
    };
    if (!movieId || !screenId || !startTimeIso || !basePriceCents) {
      res.status(400).json({ error: "movieId, screenId, startTimeIso, basePriceCents required" });
      return;
    }
    try {
      const created = service.createShowtime({ movieId, screenId, startTimeIso, basePriceCents });
      res.status(201).json(created);
    } catch (err) {
      if (err instanceof ConflictError) {
        res.status(409).json({ error: err.message });
      } else if (err instanceof NotFoundError) {
        res.status(404).json({ error: err.message });
      } else {
        res.status(400).json({ error: (err as Error).message });
      }
    }
  });

  app.get("/api/admin/analytics", requireAuth, requireAdmin, (_req, res) => {
    res.json(service.getAnalytics());
  });

  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const frontendDist = path.resolve(__dirname, "..", "..", "frontend", "dist");
  if (fs.existsSync(frontendDist)) {
    app.use(express.static(frontendDist));
    app.get("*", (_req, res) => {
      res.sendFile(path.join(frontendDist, "index.html"));
    });
  }

  return {
    app,
    server,
    wss,
    service,
    close: async () => {
      clearInterval(sweepTimer);
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
      db.close();
    },
  };
}
