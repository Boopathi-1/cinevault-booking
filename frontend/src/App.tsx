import React, { useEffect, useState } from "react";
import { Clapperboard, Clock, CreditCard, ShieldCheck, Ticket, Trash2 } from "lucide-react";

interface Movie {
  movie_id: string;
  title: string;
  genre: string;
  duration_min: number;
  rating: string;
  synopsis: string;
}

interface Showtime {
  showtime_id: string;
  movie_id: string;
  screen_id: string;
  start_time: string;
  base_price_cents: number;
  screen_name: string;
  format: string;
  theater_name: string;
  city: string;
}

interface Seat {
  seatId: string;
  rowLabel: string;
  seatNumber: number;
  tier: "STANDARD" | "PREMIUM" | "RECLINER";
  status: "AVAILABLE" | "LOCKED" | "BOOKED";
  lockedByCurrentUser: boolean;
}

interface PriceQuote {
  subtotalCents: number;
  discountCents: number;
  convenienceFeeCents: number;
  taxCents: number;
  totalCents: number;
  promoCode: string | null;
  surgeApplied: boolean;
}

interface BookingItem {
  booking_id: string;
  movie_title: string;
  theater_name: string;
  screen_name: string;
  status: string;
  total_cents: number;
  refund_cents: number;
  ticket_code: string;
  seats: Array<{ seat_id: string }>;
}

const fmtUsd = (cents: number) => `$${(cents / 100).toFixed(2)}`;

export default function App() {
  const [token, setToken] = useState<string | null>(null);
  const [user, setUser] = useState<{ name: string; role: string; email: string } | null>(null);
  const [movies, setMovies] = useState<Movie[]>([]);
  const [showtimes, setShowtimes] = useState<Showtime[]>([]);
  const [selectedShow, setSelectedShow] = useState<Showtime | null>(null);
  const [seats, setSeats] = useState<Seat[]>([]);
  const [selectedSeats, setSelectedSeats] = useState<string[]>([]);
  const [quote, setQuote] = useState<PriceQuote | null>(null);
  const [promoCode, setPromoCode] = useState("SAVE20");
  const [myBookings, setMyBookings] = useState<BookingItem[]>([]);
  const [message, setMessage] = useState<string>("");

  const loadCatalog = async () => {
    const res = await fetch("/api/movies");
    const data = await res.json();
    setMovies(data.movies);
    setShowtimes(data.showtimes);
    if (!selectedShow && data.showtimes.length > 0) {
      setSelectedShow(data.showtimes[0]);
    }
  };

  const loadSeats = async (showtimeId: string, authToken = token) => {
    const res = await fetch(`/api/showtimes/${showtimeId}/seats`, {
      headers: authToken ? { Authorization: `Bearer ${authToken}` } : {},
    });
    if (res.ok) {
      const data = await res.json();
      setSeats(data.seats);
    }
  };

  const loadBookings = async (authToken = token) => {
    if (!authToken) return;
    const res = await fetch("/api/bookings/my", {
      headers: { Authorization: `Bearer ${authToken}` },
    });
    if (res.ok) setMyBookings(await res.json());
  };

  const quickLogin = async (email: string, password: string) => {
    const res = await fetch("/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password }),
    });
    const data = await res.json();
    setToken(data.token);
    setUser(data.user);
    setMessage(`Signed in as ${data.user.name} (${data.user.role})`);
    if (selectedShow) await loadSeats(selectedShow.showtime_id, data.token);
    await loadBookings(data.token);
  };

  useEffect(() => {
    loadCatalog();
    quickLogin("customer@cinevault.dev", "DemoPass123!");
  }, []);

  useEffect(() => {
    if (!selectedShow) return;
    loadSeats(selectedShow.showtime_id);
    const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
    const ws = new WebSocket(`${proto}//${window.location.host}/ws?showtimeId=${selectedShow.showtime_id}`);
    ws.onmessage = () => {
      loadSeats(selectedShow.showtime_id);
    };
    return () => ws.close();
  }, [selectedShow?.showtime_id, token]);

  const toggleSeat = (seat: Seat) => {
    if (seat.status === "BOOKED" || (seat.status === "LOCKED" && !seat.lockedByCurrentUser)) return;
    setSelectedSeats((prev) =>
      prev.includes(seat.seatId) ? prev.filter((s) => s !== seat.seatId) : [...prev, seat.seatId]
    );
    setQuote(null);
  };

  const lockSelectedSeats = async () => {
    if (!token || !selectedShow || selectedSeats.length === 0) return;
    const res = await fetch(`/api/showtimes/${selectedShow.showtime_id}/lock`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ seatIds: selectedSeats, promoCode }),
    });
    const data = await res.json();
    if (!res.ok) {
      setMessage(data.error);
      return;
    }
    setQuote(data.quote);
    setMessage("Seats locked for 5 minutes. Complete checkout before hold expires.");
    await loadSeats(selectedShow.showtime_id);
  };

  const confirmCheckout = async () => {
    if (!token || !selectedShow || selectedSeats.length === 0) return;
    const res = await fetch("/api/bookings/confirm", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        "Idempotency-Key": `ui-${selectedShow.showtime_id}-${selectedSeats.join("-")}-${Date.now()}`,
      },
      body: JSON.stringify({ showtimeId: selectedShow.showtime_id, seatIds: selectedSeats, promoCode }),
    });
    const data = await res.json();
    if (!res.ok) {
      setMessage(data.error);
      return;
    }
    setMessage(`Confirmed! Ticket Code: ${data.ticket_code}`);
    setSelectedSeats([]);
    setQuote(null);
    await loadSeats(selectedShow.showtime_id);
    await loadBookings();
  };

  const cancelBooking = async (bookingId: string) => {
    if (!token) return;
    const res = await fetch(`/api/bookings/${bookingId}/cancel`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });
    const data = await res.json();
    if (res.ok) {
      setMessage(`Cancelled ${bookingId} · Refund ${fmtUsd(data.refund_cents)}`);
      await loadBookings();
      if (selectedShow) await loadSeats(selectedShow.showtime_id);
    }
  };

  const rows = Array.from(new Set(seats.map((s) => s.rowLabel)));

  return (
    <div style={{ maxWidth: 1220, margin: "0 auto", padding: "24px 20px" }}>
      <header style={{ display: "flex", justifyContent: "space-between", alignItems: "center", borderBottom: "1px solid #1e293b", paddingBottom: 14, marginBottom: 20 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
          <Clapperboard size={28} color="#f43f5e" />
          <div>
            <h1 style={{ margin: 0, fontSize: 22 }}>CineVault Booking</h1>
            <p style={{ margin: 0, fontSize: 13, color: "#94a3b8" }}>
              Atomic Seat Locking · Real-Time WebSockets · Dynamic Pricing · Idempotent Checkout
            </p>
          </div>
        </div>
        <div style={{ display: "flex", gap: 8, alignItems: "center", fontSize: 12 }}>
          {user && <span style={{ color: "#38bdf8" }}>{user.name} ({user.role})</span>}
          <button onClick={() => quickLogin("customer@cinevault.dev", "DemoPass123!")} style={{ background: "#1e293b", color: "#e2e8f0", border: "none", borderRadius: 6, padding: "6px 10px", cursor: "pointer" }}>
            Customer 1
          </button>
          <button onClick={() => quickLogin("second@cinevault.dev", "DemoPass123!")} style={{ background: "#1e293b", color: "#e2e8f0", border: "none", borderRadius: 6, padding: "6px 10px", cursor: "pointer" }}>
            Customer 2
          </button>
        </div>
      </header>

      {message && (
        <div style={{ background: "#172554", border: "1px solid #2563eb", borderRadius: 8, padding: "10px 14px", marginBottom: 16, fontSize: 13 }}>
          {message}
        </div>
      )}

      <div style={{ display: "grid", gridTemplateColumns: "320px 1fr", gap: 20 }}>
        <aside style={{ display: "flex", flexDirection: "column", gap: 14 }}>
          <div style={{ background: "#11131c", border: "1px solid #1e293b", borderRadius: 12, padding: 14 }}>
            <h3 style={{ margin: "0 0 10px", fontSize: 14 }}>Showtimes</h3>
            {showtimes.map((sh) => {
              const movie = movies.find((m) => m.movie_id === sh.movie_id);
              const isSelected = selectedShow?.showtime_id === sh.showtime_id;
              return (
                <button
                  key={sh.showtime_id}
                  onClick={() => {
                    setSelectedShow(sh);
                    setSelectedSeats([]);
                    setQuote(null);
                  }}
                  style={{
                    width: "100%",
                    textAlign: "left",
                    background: isSelected ? "#1f2937" : "transparent",
                    color: "#f1f5f9",
                    border: `1px solid ${isSelected ? "#f43f5e" : "#1e293b"}`,
                    borderRadius: 8,
                    padding: 10,
                    marginBottom: 8,
                    cursor: "pointer",
                  }}
                >
                  <div style={{ fontWeight: 600, fontSize: 13 }}>{movie?.title}</div>
                  <div style={{ fontSize: 11, color: "#94a3b8", marginTop: 2 }}>
                    {sh.theater_name} · {sh.format} · {new Date(sh.start_time).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
                  </div>
                </button>
              );
            })}
          </div>

          <div style={{ background: "#11131c", border: "1px solid #1e293b", borderRadius: 12, padding: 14 }}>
            <h3 style={{ margin: "0 0 10px", fontSize: 14, display: "flex", alignItems: "center", gap: 6 }}>
              <Ticket size={15} /> My Bookings ({myBookings.length})
            </h3>
            {myBookings.map((b) => (
              <div key={b.booking_id} style={{ borderBottom: "1px solid #1e293b", padding: "8px 0", fontSize: 12 }}>
                <div style={{ fontWeight: 600 }}>{b.movie_title}</div>
                <div style={{ color: "#94a3b8" }}>{b.ticket_code} · {b.status} · {fmtUsd(b.total_cents)}</div>
                <div style={{ color: "#cbd5e1" }}>Seats: {b.seats.map((s) => s.seat_id).join(", ")}</div>
                {b.status === "CONFIRMED" && (
                  <button onClick={() => cancelBooking(b.booking_id)} style={{ marginTop: 6, display: "inline-flex", alignItems: "center", gap: 4, background: "#7f1d1d", color: "#fecaca", border: "none", borderRadius: 6, padding: "4px 8px", fontSize: 11, cursor: "pointer" }}>
                    <Trash2 size={12} /> Cancel &amp; Refund
                  </button>
                )}
              </div>
            ))}
          </div>
        </aside>

        <main style={{ background: "#11131c", border: "1px solid #1e293b", borderRadius: 12, padding: 20 }}>
          <div style={{ textAlign: "center", marginBottom: 20 }}>
            <div style={{ height: 6, width: "70%", margin: "0 auto 6px", borderRadius: 999, background: "linear-gradient(90deg,#334155,#f43f5e,#334155)" }} />
            <span style={{ fontSize: 11, color: "#64748b", letterSpacing: 2 }}>SCREEN THIS WAY ({selectedShow?.format})</span>
          </div>

          <div style={{ display: "flex", flexDirection: "column", gap: 8, alignItems: "center", marginBottom: 20 }}>
            {rows.map((rowLabel) => (
              <div key={rowLabel} style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <span style={{ width: 18, fontSize: 12, color: "#64748b" }}>{rowLabel}</span>
                {seats.filter((s) => s.rowLabel === rowLabel).map((seat) => {
                  const chosen = selectedSeats.includes(seat.seatId);
                  let bg = seat.tier === "RECLINER" ? "#312e81" : seat.tier === "PREMIUM" ? "#1e3a8a" : "#1e293b";
                  if (seat.status === "BOOKED") bg = "#334155";
                  else if (seat.status === "LOCKED" && !seat.lockedByCurrentUser) bg = "#78350f";
                  else if (chosen || seat.lockedByCurrentUser) bg = "#e11d48";
                  return (
                    <button
                      key={seat.seatId}
                      onClick={() => toggleSeat(seat)}
                      disabled={seat.status === "BOOKED" || (seat.status === "LOCKED" && !seat.lockedByCurrentUser)}
                      title={`${seat.seatId} (${seat.tier}) - ${seat.status}`}
                      style={{
                        width: 36,
                        height: 32,
                        borderRadius: 6,
                        border: "1px solid #475569",
                        background: bg,
                        color: "#f8fafc",
                        fontSize: 11,
                        cursor: seat.status === "AVAILABLE" || seat.lockedByCurrentUser ? "pointer" : "not-allowed",
                        opacity: seat.status === "BOOKED" ? 0.4 : 1,
                      }}
                    >
                      {seat.seatNumber}
                    </button>
                  );
                })}
              </div>
            ))}
          </div>

          <div style={{ display: "flex", flexWrap: "wrap", gap: 10, alignItems: "center", borderTop: "1px solid #1e293b", paddingTop: 16 }}>
            <input
              value={promoCode}
              onChange={(e) => setPromoCode(e.target.value)}
              placeholder="Promo (SAVE20)"
              style={{ background: "#0a0b10", color: "#e2e8f0", border: "1px solid #334155", borderRadius: 8, padding: "8px 12px", width: 150 }}
            />
            <button onClick={lockSelectedSeats} disabled={selectedSeats.length === 0} style={{ display: "inline-flex", alignItems: "center", gap: 6, background: "#2563eb", color: "#fff", border: "none", borderRadius: 8, padding: "9px 14px", cursor: "pointer" }}>
              <Clock size={15} /> Hold Seats ({selectedSeats.length})
            </button>
            {quote && (
              <button onClick={confirmCheckout} style={{ display: "inline-flex", alignItems: "center", gap: 6, background: "#16a34a", color: "#fff", border: "none", borderRadius: 8, padding: "9px 16px", cursor: "pointer" }}>
                <CreditCard size={15} /> Pay &amp; Confirm ({fmtUsd(quote.totalCents)})
              </button>
            )}
          </div>

          {quote && (
            <div style={{ marginTop: 14, background: "#0f172a", borderRadius: 8, padding: 12, fontSize: 12 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 6, color: "#4ade80", fontWeight: 600, marginBottom: 4 }}>
                <ShieldCheck size={15} /> Price Breakdown {quote.surgeApplied ? "(Prime/Weekend Surge Applied)" : ""}
              </div>
              <div>Subtotal: {fmtUsd(quote.subtotalCents)} · Discount: -{fmtUsd(quote.discountCents)} · Fee: {fmtUsd(quote.convenienceFeeCents)} · Tax: {fmtUsd(quote.taxCents)} · <strong>Total: {fmtUsd(quote.totalCents)}</strong></div>
            </div>
          )}
        </main>
      </div>
    </div>
  );
}
