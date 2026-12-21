import React, { useEffect, useState } from "react";
import {
  Clock,
  CreditCard,
  Film,
  Lock,
  Radio,
  Ticket,
  Trash2,
  Users,
} from "lucide-react";

interface Movie {
  movie_id: string;
  title: string;
  genre: string;
  duration_min: number;
  rating: string;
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
  lockExpiresAt: number | null;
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

interface SessionPaneProps {
  label: string;
  email: string;
  password: string;
  selectedShow: Showtime | null;
  compact?: boolean;
  onWsLog?: (msg: string) => void;
}

function BookingSessionPane({
  label,
  email,
  password,
  selectedShow,
  compact = false,
  onWsLog,
}: SessionPaneProps) {
  const [token, setToken] = useState<string | null>(null);
  const [userName, setUserName] = useState<string>(label);
  const [seats, setSeats] = useState<Seat[]>([]);
  const [selectedSeats, setSelectedSeats] = useState<string[]>([]);
  const [quote, setQuote] = useState<PriceQuote | null>(null);
  const [holdExpiresAt, setHoldExpiresAt] = useState<number | null>(null);
  const [remainingSec, setRemainingSec] = useState<number>(0);
  const [promoCode, setPromoCode] = useState("SAVE20");
  const [bookings, setBookings] = useState<BookingItem[]>([]);
  const [banner, setBanner] = useState<{ text: string; tone: "info" | "ok" | "err" } | null>(null);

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
    if (res.ok) setBookings(await res.json());
  };

  useEffect(() => {
    fetch("/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password }),
    })
      .then((r) => r.json())
      .then((d) => {
        setToken(d.token);
        setUserName(d.user?.name || label);
        if (selectedShow) loadSeats(selectedShow.showtime_id, d.token);
        loadBookings(d.token);
      })
      .catch(() => {});
  }, [email, password]);

  useEffect(() => {
    setSelectedSeats([]);
    setQuote(null);
    setHoldExpiresAt(null);
    if (!selectedShow || !token) return;
    loadSeats(selectedShow.showtime_id, token);

    const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
    let wsOpen = false;
    const ws = new WebSocket(`${proto}//${window.location.host}/ws?showtimeId=${selectedShow.showtime_id}`);
    ws.onopen = () => {
      wsOpen = true;
    };
    ws.onmessage = (evt) => {
      try {
        const parsed = JSON.parse(evt.data);
        onWsLog?.(`${label} received ${parsed.type} [${(parsed.seatIds || []).join(", ")}]`);
      } catch {}
      loadSeats(selectedShow.showtime_id, token);
    };
    // Graceful polling fallback when hosted on stateless serverless (no persistent WS)
    const poll = setInterval(() => {
      if (!wsOpen) loadSeats(selectedShow.showtime_id, token);
    }, 2500);
    return () => {
      clearInterval(poll);
      ws.close();
    };
  }, [selectedShow?.showtime_id, token]);

  useEffect(() => {
    if (!holdExpiresAt) {
      setRemainingSec(0);
      return;
    }
    const tick = () => {
      const sec = Math.max(0, Math.floor((holdExpiresAt - Date.now()) / 1000));
      setRemainingSec(sec);
      if (sec === 0) {
        setHoldExpiresAt(null);
        setQuote(null);
        if (selectedShow && token) loadSeats(selectedShow.showtime_id, token);
      }
    };
    tick();
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  }, [holdExpiresAt]);

  const toggleSeat = (seat: Seat) => {
    if (seat.status === "BOOKED" || (seat.status === "LOCKED" && !seat.lockedByCurrentUser)) return;
    setSelectedSeats((prev) =>
      prev.includes(seat.seatId) ? prev.filter((s) => s !== seat.seatId) : [...prev, seat.seatId]
    );
    setQuote(null);
  };

  const holdSeats = async () => {
    if (!token || !selectedShow || selectedSeats.length === 0) return;
    const res = await fetch(`/api/showtimes/${selectedShow.showtime_id}/lock`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ seatIds: selectedSeats, promoCode }),
    });
    const data = await res.json();
    if (!res.ok) {
      setBanner({ text: `${res.status} Conflict: ${data.error}`, tone: "err" });
      await loadSeats(selectedShow.showtime_id, token);
      return;
    }
    setQuote(data.quote);
    setHoldExpiresAt(data.expiresAt);
    setBanner({ text: `Locked ${selectedSeats.join(", ")} for 5 minutes.`, tone: "info" });
    await loadSeats(selectedShow.showtime_id, token);
  };

  const releaseHold = async () => {
    if (!token || !selectedShow || selectedSeats.length === 0) return;
    await fetch(`/api/showtimes/${selectedShow.showtime_id}/release`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ seatIds: selectedSeats }),
    });
    setHoldExpiresAt(null);
    setQuote(null);
    setSelectedSeats([]);
    setBanner({ text: "Seat hold released.", tone: "info" });
    await loadSeats(selectedShow.showtime_id, token);
  };

  const confirmCheckout = async () => {
    if (!token || !selectedShow || selectedSeats.length === 0) return;
    const res = await fetch("/api/bookings/confirm", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        "Idempotency-Key": `ui-${email}-${selectedShow.showtime_id}-${selectedSeats.join("-")}-${Date.now()}`,
      },
      body: JSON.stringify({ showtimeId: selectedShow.showtime_id, seatIds: selectedSeats, promoCode }),
    });
    const data = await res.json();
    if (!res.ok) {
      setBanner({ text: data.error, tone: "err" });
      return;
    }
    setBanner({ text: `Booked! Pass ${data.ticket_code}`, tone: "ok" });
    setSelectedSeats([]);
    setQuote(null);
    setHoldExpiresAt(null);
    await loadSeats(selectedShow.showtime_id, token);
    await loadBookings(token);
  };

  const cancelBooking = async (bookingId: string) => {
    if (!token) return;
    const res = await fetch(`/api/bookings/${bookingId}/cancel`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });
    const data = await res.json();
    if (res.ok) {
      setBanner({ text: `Cancelled ${bookingId} · Refund ${fmtUsd(data.refund_cents)}`, tone: "info" });
      await loadBookings(token);
      if (selectedShow) await loadSeats(selectedShow.showtime_id, token);
    }
  };

  const rows = Array.from(new Set(seats.map((s) => s.rowLabel)));

  return (
    <div className="card" style={{ padding: compact ? 16 : 22 }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12 }}>
        <div>
          <div style={{ fontSize: 14, fontWeight: 700 }}>{userName}</div>
          <div className="mono" style={{ fontSize: 11, color: "#71717a" }}>{email}</div>
        </div>
        {remainingSec > 0 ? (
          <span className="mono" style={{ fontSize: 12, fontWeight: 600, background: "#fef3c7", color: "#b45309", padding: "4px 10px", borderRadius: 999 }}>
            Hold {Math.floor(remainingSec / 60)}:{String(remainingSec % 60).padStart(2, "0")}
          </span>
        ) : (
          <span style={{ fontSize: 11, color: "#71717a" }}>Live WS Sync</span>
        )}
      </div>

      {banner && (
        <div
          style={{
            marginBottom: 12,
            padding: "8px 11px",
            borderRadius: 8,
            fontSize: 12,
            fontWeight: 500,
            background: banner.tone === "err" ? "#fef2f2" : banner.tone === "ok" ? "#ecfdf5" : "#eff6ff",
            color: banner.tone === "err" ? "#b91c1c" : banner.tone === "ok" ? "#047857" : "#1d4ed8",
            border: `1px solid ${banner.tone === "err" ? "#fecaca" : banner.tone === "ok" ? "#a7f3d0" : "#dbeafe"}`,
          }}
        >
          {banner.text}
        </div>
      )}

      {/* Curved Screen Graphic */}
      <div style={{ textAlign: "center", marginBottom: 16 }}>
        <div
          style={{
            height: 5,
            width: "74%",
            margin: "0 auto 5px",
            borderRadius: 999,
            background: "linear-gradient(90deg, #e6e0d6, #c81e3a, #e6e0d6)",
          }}
        />
        <span className="mono" style={{ fontSize: 10, color: "#71717a", letterSpacing: "0.14em" }}>
          SCREEN · {selectedShow?.format}
        </span>
      </div>

      {/* Seat Map */}
      <div style={{ display: "flex", flexDirection: "column", gap: 6, alignItems: "center", marginBottom: 14 }}>
        {rows.map((rowLabel) => (
          <div key={rowLabel} style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <span className="mono" style={{ width: 16, fontSize: 11, color: "#71717a" }}>{rowLabel}</span>
            {seats
              .filter((s) => s.rowLabel === rowLabel)
              .map((seat) => {
                const isSelected = selectedSeats.includes(seat.seatId);
                const heldByOther = seat.status === "LOCKED" && !seat.lockedByCurrentUser;
                const heldByMe = seat.status === "LOCKED" && seat.lockedByCurrentUser;

                let bg = "#ffffff";
                let color = "#18181b";
                let border = "#d6cfc4";
                if (seat.tier === "PREMIUM") bg = "#f5f3ff";
                if (seat.tier === "RECLINER") bg = "#fefce8";

                if (seat.status === "BOOKED") {
                  bg = "#e4e4e7";
                  color = "#a1a1aa";
                  border = "#d4d4d8";
                } else if (heldByOther) {
                  bg = "#fef3c7";
                  color = "#b45309";
                  border = "#fcd34d";
                } else if (heldByMe || isSelected) {
                  bg = "#c81e3a";
                  color = "#ffffff";
                  border = "#a6162e";
                }

                return (
                  <button
                    key={seat.seatId}
                    className="seat-btn"
                    onClick={() => toggleSeat(seat)}
                    disabled={seat.status === "BOOKED" || heldByOther}
                    title={`${seat.seatId} (${seat.tier}) — ${seat.status}`}
                    style={{
                      background: bg,
                      color,
                      borderColor: border,
                      cursor: seat.status === "BOOKED" || heldByOther ? "not-allowed" : "pointer",
                      marginRight: seat.seatNumber === 4 ? 10 : 0,
                    }}
                  >
                    {heldByOther ? "🔒" : seat.seatNumber}
                  </button>
                );
              })}
          </div>
        ))}
      </div>

      {/* Legend */}
      <div style={{ display: "flex", flexWrap: "wrap", justifyContent: "center", gap: 12, fontSize: 11, color: "#52525b", marginBottom: 14 }}>
        <span>□ Available</span>
        <span style={{ color: "#c81e3a", fontWeight: 600 }}>■ Selected / Your Hold</span>
        <span style={{ color: "#b45309", fontWeight: 600 }}>🔒 Held by Other User</span>
        <span style={{ color: "#71717a" }}>■ Booked</span>
      </div>

      {/* Action Bar */}
      <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center", borderTop: "1px solid #e6e0d6", paddingTop: 12 }}>
        <input
          className="mono"
          value={promoCode}
          onChange={(e) => setPromoCode(e.target.value)}
          placeholder="Promo"
          style={{ width: 92, padding: "7px 9px", borderRadius: 8, border: "1px solid #e6e0d6", fontSize: 12 }}
        />
        <button className="btn btn-crimson" disabled={selectedSeats.length === 0} onClick={holdSeats}>
          <Clock size={13} /> Hold ({selectedSeats.length})
        </button>
        {holdExpiresAt && (
          <button className="btn btn-outline" onClick={releaseHold}>
            Release
          </button>
        )}
        {quote && (
          <button className="btn btn-confirm" onClick={confirmCheckout}>
            <CreditCard size={13} /> Pay {fmtUsd(quote.totalCents)}
          </button>
        )}
      </div>

      {quote && (
        <div style={{ marginTop: 10, background: "#faf8f5", border: "1px solid #e6e0d6", borderRadius: 8, padding: 10, fontSize: 12 }}>
          Subtotal {fmtUsd(quote.subtotalCents)} · Discount -{fmtUsd(quote.discountCents)} · Fee {fmtUsd(quote.convenienceFeeCents)} · Tax {fmtUsd(quote.taxCents)} · <strong>Total {fmtUsd(quote.totalCents)}</strong>
        </div>
      )}

      {/* User's Bookings */}
      {bookings.length > 0 && (
        <div style={{ marginTop: 14, borderTop: "1px solid #e6e0d6", paddingTop: 12 }}>
          <div style={{ fontSize: 12, fontWeight: 700, marginBottom: 8, display: "flex", alignItems: "center", gap: 5 }}>
            <Ticket size={13} /> {label} Passes ({bookings.length})
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            {bookings.slice(0, 3).map((b) => (
              <div key={b.booking_id} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: 11, background: "#faf8f5", padding: "7px 10px", borderRadius: 8, border: "1px solid #e6e0d6" }}>
                <div>
                  <span className="mono" style={{ fontWeight: 600 }}>{b.ticket_code}</span> · {b.seats.map((s) => s.seat_id).join(", ")} · {b.status}
                </div>
                {b.status === "CONFIRMED" && (
                  <button className="btn btn-outline" style={{ padding: "3px 8px", fontSize: 11 }} onClick={() => cancelBooking(b.booking_id)}>
                    <Trash2 size={11} /> Cancel
                  </button>
                )}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

export default function App() {
  const [movies, setMovies] = useState<Movie[]>([]);
  const [showtimes, setShowtimes] = useState<Showtime[]>([]);
  const [selectedShow, setSelectedShow] = useState<Showtime | null>(null);
  const [mode, setMode] = useState<"single" | "dual">("dual");
  const [wsFeed, setWsFeed] = useState<string[]>([]);

  useEffect(() => {
    fetch("/api/movies")
      .then((r) => r.json())
      .then((data) => {
        setMovies(data.movies);
        setShowtimes(data.showtimes);
        if (data.showtimes.length > 0) setSelectedShow(data.showtimes[0]);
      })
      .catch(() => {});
  }, []);

  const pushWsLog = (entry: string) => {
    setWsFeed((prev) => [`${new Date().toLocaleTimeString()} · ${entry}`, ...prev].slice(0, 5));
  };

  return (
    <div style={{ minHeight: "100vh" }}>
      <header
        style={{
          background: "#ffffff",
          borderBottom: "1px solid #e6e0d6",
          padding: "14px 28px",
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
          <div
            style={{
              width: 36,
              height: 36,
              borderRadius: 9,
              background: "#fff1f2",
              border: "1px solid #fecdd3",
              display: "grid",
              placeItems: "center",
            }}
          >
            <Film size={18} color="#c81e3a" />
          </div>
          <div>
            <div style={{ fontSize: 16, fontWeight: 700, letterSpacing: "-0.01em" }}>CineVault Box Office</div>
            <div style={{ fontSize: 12, color: "#71717a" }}>
              Atomic Seat Locking · 5-Min TTL Holds · WebSocket Live Sync · Dynamic Pricing
            </div>
          </div>
        </div>

        <div className="tab-group">
          <button className={`tab-btn ${mode === "dual" ? "active" : ""}`} onClick={() => setMode("dual")}>
            <Users size={12} style={{ marginRight: 4, verticalAlign: "middle" }} />
            Dual-User Live Seat-Hold Lab
          </button>
          <button className={`tab-btn ${mode === "single" ? "active" : ""}`} onClick={() => setMode("single")}>
            Single Box Office View
          </button>
        </div>
      </header>

      <div style={{ maxWidth: 1360, margin: "0 auto", padding: "20px 24px" }}>
        {/* Showtime Selector Strip */}
        <div className="card" style={{ padding: 14, marginBottom: 18, display: "flex", flexWrap: "wrap", gap: 10, alignItems: "center" }}>
          <span style={{ fontSize: 12, fontWeight: 700, color: "#52525b", marginRight: 4 }}>SHOWTIME:</span>
          {showtimes.map((sh) => {
            const movie = movies.find((m) => m.movie_id === sh.movie_id);
            const active = selectedShow?.showtime_id === sh.showtime_id;
            return (
              <button
                key={sh.showtime_id}
                onClick={() => setSelectedShow(sh)}
                style={{
                  textAlign: "left",
                  padding: "8px 12px",
                  borderRadius: 9,
                  border: `1px solid ${active ? "#c81e3a" : "#e6e0d6"}`,
                  background: active ? "#fff1f2" : "#faf8f5",
                  cursor: "pointer",
                }}
              >
                <div style={{ fontSize: 13, fontWeight: 700, color: "#18181b" }}>{movie?.title}</div>
                <div style={{ fontSize: 11, color: "#52525b" }}>
                  {sh.theater_name} · {sh.format} · {new Date(sh.start_time).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
                </div>
              </button>
            );
          })}
        </div>

        {mode === "dual" ? (
          <>
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 18, alignItems: "start" }}>
              <BookingSessionPane
                label="Customer 1 (Aarav)"
                email="customer@cinevault.dev"
                password="DemoPass123!"
                selectedShow={selectedShow}
                compact
                onWsLog={pushWsLog}
              />
              <BookingSessionPane
                label="Customer 2 (Priya)"
                email="second@cinevault.dev"
                password="DemoPass123!"
                selectedShow={selectedShow}
                compact
                onWsLog={pushWsLog}
              />
            </div>

            <div className="card" style={{ marginTop: 16, padding: "12px 16px" }}>
              <div style={{ fontSize: 12, fontWeight: 700, marginBottom: 6, display: "flex", alignItems: "center", gap: 6 }}>
                <Radio size={13} color="#c81e3a" /> Live WebSocket Broadcast Feed
              </div>
              {wsFeed.length === 0 ? (
                <div style={{ fontSize: 12, color: "#71717a" }}>
                  Hold, release, or book a seat in either panel above to watch real-time WebSocket updates sync across both sessions.
                </div>
              ) : (
                <div className="mono" style={{ fontSize: 11, color: "#52525b", display: "flex", flexDirection: "column", gap: 3 }}>
                  {wsFeed.map((item, i) => (
                    <div key={i}>{item}</div>
                  ))}
                </div>
              )}
            </div>
          </>
        ) : (
          <div style={{ maxWidth: 680, margin: "0 auto" }}>
            <BookingSessionPane
              label="Customer 1 (Aarav)"
              email="customer@cinevault.dev"
              password="DemoPass123!"
              selectedShow={selectedShow}
              onWsLog={pushWsLog}
            />
          </div>
        )}
      </div>
    </div>
  );
}
