import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { WebSocket } from "ws";
import { createCineVaultServer, type CineVaultServer } from "../src/app.js";

describe("CineVault Movie Theater Booking Engine", () => {
  let ctx: CineVaultServer;
  let baseUrl = "";
  let wsUrl = "";
  let tmpDir = "";
  let customer1Token = "";
  let customer2Token = "";
  let adminToken = "";

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cinevault-test-"));
    ctx = createCineVaultServer({
      dbPath: path.join(tmpDir, "test.db"),
      holdTtlSeconds: 30,
    });
    await new Promise<void>((resolve) => ctx.server.listen(0, "127.0.0.1", resolve));
    const addr = ctx.server.address();
    if (!addr || typeof addr === "string") throw new Error("Failed to bind test port");
    baseUrl = `http://127.0.0.1:${addr.port}`;
    wsUrl = `ws://127.0.0.1:${addr.port}/ws`;

    const login = async (email: string, password: string) => {
      const r = await fetch(`${baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, password }),
      });
      assert.equal(r.status, 200);
      return ((await r.json()) as { token: string }).token;
    };

    customer1Token = await login("customer@cinevault.dev", "DemoPass123!");
    customer2Token = await login("second@cinevault.dev", "DemoPass123!");
    adminToken = await login("admin@cinevault.dev", "AdminPass123!");
  });

  after(async () => {
    await ctx.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test("prevents race-condition double booking under concurrent lock requests", async () => {
    const req1 = fetch(`${baseUrl}/api/showtimes/sh-1/lock`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${customer1Token}` },
      body: JSON.stringify({ seatIds: ["C4"] }),
    });
    const req2 = fetch(`${baseUrl}/api/showtimes/sh-1/lock`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${customer2Token}` },
      body: JSON.stringify({ seatIds: ["C4"] }),
    });

    const [r1, r2] = await Promise.all([req1, req2]);
    const statuses = [r1.status, r2.status].sort();
    assert.deepEqual(statuses, [200, 409]);
  });

  test("supports idempotent checkout, WebSocket events, promo pricing, and cancellation", async () => {
    const ws = new WebSocket(`${wsUrl}?showtimeId=sh-2`);
    const wsEvents: Array<{ type: string; seatIds?: string[] }> = [];
    await new Promise<void>((resolve) => ws.once("open", () => resolve()));
    ws.on("message", (raw) => wsEvents.push(JSON.parse(raw.toString())));

    const lockRes = await fetch(`${baseUrl}/api/showtimes/sh-2/lock`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${customer1Token}` },
      body: JSON.stringify({ seatIds: ["F1", "F2"], promoCode: "SAVE20" }),
    });
    assert.equal(lockRes.status, 200);
    const lockBody = (await lockRes.json()) as {
      quote: { discountCents: number; totalCents: number; promoCode: string };
    };
    assert.equal(lockBody.quote.promoCode, "SAVE20");
    assert.ok(lockBody.quote.discountCents > 0);

    const idemKey = "checkout-idem-001";
    const confirm1 = await fetch(`${baseUrl}/api/bookings/confirm`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${customer1Token}`,
        "Idempotency-Key": idemKey,
      },
      body: JSON.stringify({ showtimeId: "sh-2", seatIds: ["F1", "F2"], promoCode: "SAVE20" }),
    });
    assert.equal(confirm1.status, 201);
    const b1 = (await confirm1.json()) as { booking_id: string; ticket_code: string };
    assert.ok(b1.ticket_code.startsWith("CV-"));

    const confirmReplay = await fetch(`${baseUrl}/api/bookings/confirm`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${customer1Token}`,
        "Idempotency-Key": idemKey,
      },
      body: JSON.stringify({ showtimeId: "sh-2", seatIds: ["F1", "F2"], promoCode: "SAVE20" }),
    });
    assert.equal(confirmReplay.status, 201);
    const b2 = (await confirmReplay.json()) as { booking_id: string; idempotentReplay: boolean };
    assert.equal(b2.booking_id, b1.booking_id);
    assert.equal(b2.idempotentReplay, true);

    const cancelRes = await fetch(`${baseUrl}/api/bookings/${b1.booking_id}/cancel`, {
      method: "POST",
      headers: { Authorization: `Bearer ${customer1Token}` },
    });
    assert.equal(cancelRes.status, 200);
    const cancelled = (await cancelRes.json()) as { status: string; refund_cents: number };
    assert.equal(cancelled.status, "CANCELLED");
    assert.ok(cancelled.refund_cents > 0);

    await new Promise((r) => setTimeout(r, 80));
    ws.close();
    assert.ok(wsEvents.some((e) => e.type === "SEAT_HELD"));
    assert.ok(wsEvents.some((e) => e.type === "SEAT_BOOKED"));
    assert.ok(wsEvents.some((e) => e.type === "SEAT_RELEASED"));
  });

  test("auto-expires seat locks past TTL and rejects overlapping admin showtimes", async () => {
    const lockShort = await fetch(`${baseUrl}/api/showtimes/sh-3/lock`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${customer1Token}` },
      body: JSON.stringify({ seatIds: ["A1"], ttlSeconds: 0.05 }),
    });
    assert.equal(lockShort.status, 200);

    await new Promise((r) => setTimeout(r, 120));

    const takeover = await fetch(`${baseUrl}/api/showtimes/sh-3/lock`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${customer2Token}` },
      body: JSON.stringify({ seatIds: ["A1"] }),
    });
    assert.equal(takeover.status, 200);

    // Showtime sh-1 is on scr-1; fetch its start time and try creating an overlapping show
    const seatMap = await fetch(`${baseUrl}/api/showtimes/sh-1/seats`);
    const { showtime } = (await seatMap.json()) as { showtime: { start_time: string } };
    const overlapRes = await fetch(`${baseUrl}/api/admin/showtimes`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        movieId: "mov-2",
        screenId: "scr-1",
        startTimeIso: showtime.start_time,
        basePriceCents: 1400,
      }),
    });
    assert.equal(overlapRes.status, 409);
  });
});
