import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { hashPassword } from "./auth.js";

export function createDatabase(dbPath: string): DatabaseSync {
  const dir = path.dirname(dbPath);
  if (dir && dir !== ".") {
    fs.mkdirSync(dir, { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA foreign_keys = ON;");

  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      user_id TEXT PRIMARY KEY,
      email TEXT UNIQUE NOT NULL,
      name TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('CUSTOMER', 'ADMIN')),
      password_hash TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS theaters (
      theater_id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      city TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS screens (
      screen_id TEXT PRIMARY KEY,
      theater_id TEXT NOT NULL REFERENCES theaters(theater_id),
      name TEXT NOT NULL,
      format TEXT NOT NULL,
      rows_count INTEGER NOT NULL,
      cols_count INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS screen_seats (
      seat_id TEXT NOT NULL,
      screen_id TEXT NOT NULL REFERENCES screens(screen_id),
      row_label TEXT NOT NULL,
      seat_number INTEGER NOT NULL,
      tier TEXT NOT NULL CHECK(tier IN ('STANDARD', 'PREMIUM', 'RECLINER')),
      PRIMARY KEY (screen_id, seat_id)
    );

    CREATE TABLE IF NOT EXISTS movies (
      movie_id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      genre TEXT NOT NULL,
      duration_min INTEGER NOT NULL,
      rating TEXT NOT NULL,
      synopsis TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS showtimes (
      showtime_id TEXT PRIMARY KEY,
      movie_id TEXT NOT NULL REFERENCES movies(movie_id),
      screen_id TEXT NOT NULL REFERENCES screens(screen_id),
      start_time TEXT NOT NULL,
      end_time TEXT NOT NULL,
      base_price_cents INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS seat_locks (
      showtime_id TEXT NOT NULL REFERENCES showtimes(showtime_id),
      seat_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      PRIMARY KEY (showtime_id, seat_id)
    );

    CREATE TABLE IF NOT EXISTS bookings (
      booking_id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(user_id),
      showtime_id TEXT NOT NULL REFERENCES showtimes(showtime_id),
      status TEXT NOT NULL CHECK(status IN ('CONFIRMED', 'CANCELLED')),
      total_cents INTEGER NOT NULL,
      refund_cents INTEGER NOT NULL DEFAULT 0,
      promo_code TEXT,
      ticket_code TEXT NOT NULL,
      idempotency_key TEXT UNIQUE,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS booking_seats (
      booking_id TEXT NOT NULL REFERENCES bookings(booking_id),
      showtime_id TEXT NOT NULL,
      seat_id TEXT NOT NULL,
      unit_price_cents INTEGER NOT NULL,
      active INTEGER NOT NULL DEFAULT 1,
      PRIMARY KEY (booking_id, seat_id)
    );
  `);

  seedInitialData(db);
  return db;
}

function seedInitialData(db: DatabaseSync): void {
  const existingUsers = db.prepare("SELECT COUNT(*) AS cnt FROM users").get() as { cnt: number };
  if (existingUsers.cnt > 0) return;

  const now = new Date().toISOString();
  const insertUser = db.prepare(
    "INSERT INTO users (user_id, email, name, role, password_hash, created_at) VALUES (?, ?, ?, ?, ?, ?)"
  );
  insertUser.run("usr-cust-1", "customer@cinevault.dev", "Aarav Sharma", "CUSTOMER", hashPassword("DemoPass123!"), now);
  insertUser.run("usr-cust-2", "second@cinevault.dev", "Priya Nair", "CUSTOMER", hashPassword("DemoPass123!"), now);
  insertUser.run("usr-admin-1", "admin@cinevault.dev", "Theater Ops Admin", "ADMIN", hashPassword("AdminPass123!"), now);

  const insertTheater = db.prepare("INSERT INTO theaters (theater_id, name, city) VALUES (?, ?, ?)");
  insertTheater.run("th-1", "CineVault Grand IMAX", "Bengaluru");
  insertTheater.run("th-2", "CineVault Luxe Dolby", "Hyderabad");

  const insertScreen = db.prepare(
    "INSERT INTO screens (screen_id, theater_id, name, format, rows_count, cols_count) VALUES (?, ?, ?, ?, ?, ?)"
  );
  insertScreen.run("scr-1", "th-1", "Audi 1 - IMAX Laser", "IMAX", 6, 8);
  insertScreen.run("scr-2", "th-1", "Audi 2 - Standard 3D", "3D", 5, 8);
  insertScreen.run("scr-3", "th-2", "Audi 1 - Dolby Atmos", "DOLBY", 6, 8);

  const insertSeat = db.prepare(
    "INSERT INTO screen_seats (seat_id, screen_id, row_label, seat_number, tier) VALUES (?, ?, ?, ?, ?)"
  );
  const screenConfigs = [
    { id: "scr-1", rows: ["A", "B", "C", "D", "E", "F"], cols: 8 },
    { id: "scr-2", rows: ["A", "B", "C", "D", "E"], cols: 8 },
    { id: "scr-3", rows: ["A", "B", "C", "D", "E", "F"], cols: 8 },
  ];
  for (const sc of screenConfigs) {
    sc.rows.forEach((rowLabel, rowIdx) => {
      const tier = rowIdx === sc.rows.length - 1 ? "RECLINER" : rowIdx >= sc.rows.length - 3 ? "PREMIUM" : "STANDARD";
      for (let c = 1; c <= sc.cols; c++) {
        insertSeat.run(`${rowLabel}${c}`, sc.id, rowLabel, c, tier);
      }
    });
  }

  const insertMovie = db.prepare(
    "INSERT INTO movies (movie_id, title, genre, duration_min, rating, synopsis) VALUES (?, ?, ?, ?, ?, ?)"
  );
  insertMovie.run(
    "mov-1",
    "Chronos: Event Horizon",
    "Sci-Fi Thriller",
    148,
    "PG-13",
    "An orbital telemetry engineer races against time dilation to prevent a deep-space relay collapse."
  );
  insertMovie.run(
    "mov-2",
    "The Silent Ledger",
    "Crime Drama",
    126,
    "R",
    "A forensic auditor uncovers an international clearinghouse conspiracy hidden inside municipal bonds."
  );
  insertMovie.run(
    "mov-3",
    "Neon Drift: Tokyo 2099",
    "Cyberpunk Action",
    118,
    "PG-13",
    "Courier pilots navigate autonomous maglev highways during a citywide grid blackout."
  );

  const baseDate = new Date(Date.now() + 24 * 3600 * 1000);
  baseDate.setUTCHours(14, 0, 0, 0);
  const addMinutes = (d: Date, mins: number) => new Date(d.getTime() + mins * 60000).toISOString();

  const insertShow = db.prepare(
    "INSERT INTO showtimes (showtime_id, movie_id, screen_id, start_time, end_time, base_price_cents) VALUES (?, ?, ?, ?, ?, ?)"
  );
  insertShow.run("sh-1", "mov-1", "scr-1", baseDate.toISOString(), addMinutes(baseDate, 148), 1400);
  insertShow.run("sh-2", "mov-1", "scr-3", addMinutes(baseDate, 240), addMinutes(baseDate, 388), 1500);
  insertShow.run("sh-3", "mov-2", "scr-2", addMinutes(baseDate, 60), addMinutes(baseDate, 186), 1100);
  insertShow.run("sh-4", "mov-3", "scr-1", addMinutes(baseDate, 210), addMinutes(baseDate, 328), 1300);
}
