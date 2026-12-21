# CineVault — Intermediate-to-Advanced Movie Theater Ticket Booking Platform

**Live Demo:** https://cinevault-booking.vercel.app

A full-stack **Movie Theater Ticket Booking System** engineered with **Node.js + TypeScript**, **Express**, **WebSockets (`ws`)**, **ACID SQLite transactions (`node:sqlite`)**, and a **React + TypeScript** interactive cinema UI.

## Architecture

```mermaid
flowchart LR
    UI["React + TS Seat Map UI"] -- "REST + JWT" --> API["Express API"]
    UI <-- "Live Seat Events (/ws)" --> WS["WebSocket Room Broadcaster"]
    API --> SVC["BookingService (BEGIN IMMEDIATE)"]
    SVC --> PR["Dynamic Pricing & Promo Engine"]
    SVC --> DB[("SQLite WAL (Locks, Bookings, Showtimes)")]
    API --> SWEEP["TTL Lock Expiry Sweeper"]
    SWEEP --> WS
```

## Key Software Engineering Features
- **Concurrency-Safe Seat Locking (`BEGIN IMMEDIATE`):** Prevents double-booking under parallel HTTP requests (`409 Conflict` for contending users), verified by a multi-user concurrency stress test.
- **5-Minute Hold TTL & Real-Time WebSocket Sync:** Held seats expire automatically via lazy checks + background sweep, broadcasting `SEAT_HELD`, `SEAT_BOOKED`, and `SEAT_RELEASED` live to connected clients.
- **Dynamic Pricing & Promo Engine:** Tier multipliers (`STANDARD`, `PREMIUM`, `RECLINER`), screen format surcharges (`2D`, `3D`, `IMAX`, `DOLBY`), weekend/prime-time surge pricing, promo codes (`SAVE20`, `STUDENT15`), fees & tax.
- **Idempotent Checkout & Refund State Machine:** `Idempotency-Key` prevents duplicate charges on network retries; signed ticket codes (`CV-...`); cancellation calculates tiered refunds and immediately frees seats.
- **Theater Admin & Scheduling Validation:** JWT RBAC, showtime overlap detection (20-minute auditorium cleanup buffer), and revenue analytics.

## Quickstart

### Backend
```bash
cd backend
npm install
npm test        # runs concurrency, WebSocket, TTL, idempotency & overlap tests
npm run dev     # http://127.0.0.1:4000
```

### Frontend
```bash
cd frontend
npm install
npm run build   # or npm run dev
```

### Demo Accounts
- **Customer:** `customer@cinevault.dev` / `DemoPass123!`
- **Admin:** `admin@cinevault.dev` / `AdminPass123!`
