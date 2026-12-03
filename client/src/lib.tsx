import { useEffect, useState } from "react";
import QRCode from "qrcode";
import concertImg from "./assets/concert.jpg";
import comedyImg from "./assets/comedy.jpg";
import theatreImg from "./assets/theatre.jpg";
import runImg from "./assets/run.jpg";
import foodbankImg from "./assets/foodbank.jpg";
import medicalImg from "./assets/medical.jpg";

export const IMAGE_OPTIONS = [
  { key: "concert", label: "Concert crowd", src: concertImg },
  { key: "comedy", label: "Comedy stage", src: comedyImg },
  { key: "theatre", label: "Theatre stage", src: theatreImg },
  { key: "run", label: "Charity run", src: runImg },
  { key: "foodbank", label: "Community volunteers", src: foodbankImg },
  { key: "medical", label: "Care & recovery", src: medicalImg },
] as const;

export function imageFor(key: string): string | null {
  const found = IMAGE_OPTIONS.find((o) => o.key === key);
  return found ? found.src : null;
}

export const EVENT_CATEGORIES = [
  "Concerts",
  "Comedy",
  "Sports",
  "Community",
  "Theatre & Festivals",
] as const;

export const VOTING_CATEGORIES = [
  "Talent Show",
  "Music & Arts",
  "Community Award",
  "School & Youth",
  "Pageant",
  "Business & Startups",
  "Sports",
  "Election-style",
  "Other Votes",
] as const;

/** Human "2d 4h left" / "3h 12m left" / "Closed" style time remaining. */
export function timeLeft(closesIso: string, nowMs: number): string {
  const diff = new Date(closesIso).getTime() - nowMs;
  if (diff <= 0) return "Closed";
  const mins = Math.floor(diff / 60_000);
  if (mins < 60) return `${Math.max(mins, 1)}m left`;
  const hours = Math.floor(mins / 60);
  if (hours < 48) return `${hours}h ${mins % 60}m left`;
  const days = Math.floor(hours / 24);
  return `${days}d ${hours % 24}h left`;
}

export const CAMPAIGN_CATEGORIES = [
  "Medical & Health",
  "Community",
  "Education",
  "Emergency Relief",
  "Animals",
  "Other Causes",
] as const;

export function money(pence: number): string {
  return new Intl.NumberFormat("en-GB", {
    style: "currency",
    currency: "GBP",
    minimumFractionDigits: pence % 100 === 0 ? 0 : 2,
  }).format(pence / 100);
}

const MONTHS = [
  "Jan", "Feb", "Mar", "Apr", "May", "Jun",
  "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
];
const DAYS = [
  "Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday",
];

/** Formats a stored YYYY-MM-DD + HH:MM wall-clock date without timezone shifting. */
export function formatEventDate(date: string, time: string): string {
  const [y = 1970, m = 1, d = 1] = date.split("-").map(Number);
  const dt = new Date(y, m - 1, d);
  const dayName = DAYS[dt.getDay()] ?? "";
  return `${dayName} ${d} ${MONTHS[m - 1] ?? ""} ${y} · ${time}`;
}

export function formatShortDate(date: string): string {
  const [, m = 1, d = 1] = date.split("-").map(Number);
  return `${d} ${MONTHS[m - 1] ?? ""}`;
}

export function formatInstant(iso: string): string {
  const dt = new Date(iso);
  return dt.toLocaleString("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** Whole days from today (viewer-local) until the event date; negative = past. */
export function daysUntil(date: string): number {
  const [y = 1970, m = 1, d = 1] = date.split("-").map(Number);
  const target = new Date(y, m - 1, d);
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  return Math.round((target.getTime() - today.getTime()) / 86_400_000);
}

export function QrCode({ value, size = 168 }: { value: string; size?: number }) {
  const [url, setUrl] = useState<string>("");
  useEffect(() => {
    let live = true;
    QRCode.toDataURL(value, {
      width: size * 3,
      margin: 1,
      errorCorrectionLevel: "M",
    })
      .then((u) => {
        if (live) setUrl(u);
      })
      .catch(() => {
        if (live) setUrl("");
      });
    return () => {
      live = false;
    };
  }, [value, size]);
  if (!url) {
    return (
      <div
        aria-label={`Ticket code ${value}`}
        className="flex items-center justify-center bg-white text-center text-xs font-bold text-black"
        style={{ width: size, height: size }}
      >
        {value}
      </div>
    );
  }
  return (
    <img
      src={url}
      alt={`QR code for ticket ${value}`}
      width={size}
      height={size}
      className="bg-white"
    />
  );
}

export type WalletTicket = {
  eventTitle: string;
  eventDate: string;
  eventTime: string;
  venue: string;
  city: string;
  holderName: string;
  tierName: string;
  code: string;
  pricePence: number;
};

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("image failed to load"));
    img.src = src;
  });
}

function roundRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function wrapText(
  ctx: CanvasRenderingContext2D,
  text: string,
  x: number,
  y: number,
  maxWidth: number,
  lineHeight: number,
  maxLines: number,
): number {
  const words = text.split(/\s+/);
  let line = "";
  let lines = 0;
  let cy = y;
  for (const word of words) {
    const test = line ? `${line} ${word}` : word;
    if (ctx.measureText(test).width > maxWidth && line) {
      ctx.fillText(line, x, cy);
      lines += 1;
      cy += lineHeight;
      line = word;
      if (lines >= maxLines - 1) break;
    } else {
      line = test;
    }
  }
  if (line && lines < maxLines) {
    ctx.fillText(line, x, cy);
    cy += lineHeight;
  }
  return cy;
}

/**
 * Renders a Wallet-style pass as a PNG and downloads it. The QR code is the
 * ticket's real entry code, so the saved image scans at the door exactly
 * like the ticket in the app. On iPhone the download lands in Files; the
 * holder can open it and save it to Photos / favourites for quick access.
 * This is the fallback used until Ticketzila's signed Apple .pkpass
 * certificate is configured (see getWalletPass).
 */
export async function downloadWalletPassImage(
  ticket: WalletTicket,
): Promise<void> {
  const W = 900;
  const H = 1240;
  const canvas = document.createElement("canvas");
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas is not available on this device.");

  // Pass body — black, like an Apple Wallet event ticket.
  const grad = ctx.createLinearGradient(0, 0, W, H);
  grad.addColorStop(0, "#2a231b");
  grad.addColorStop(0.55, "#16130f");
  grad.addColorStop(1, "#0b0908");
  ctx.fillStyle = grad;
  roundRect(ctx, 0, 0, W, H, 48);
  ctx.fill();

  // Accent strip
  const strip = ctx.createLinearGradient(0, 0, W, 0);
  strip.addColorStop(0, "#ff5a36");
  strip.addColorStop(0.55, "#e63b21");
  strip.addColorStop(1, "#c22a12");
  ctx.fillStyle = strip;
  ctx.fillRect(0, 0, W, 14);

  ctx.fillStyle = "#faf6ef";
  ctx.textBaseline = "alphabetic";

  // Header: Ticketzila + tier
  ctx.font = "700 34px system-ui, -apple-system, sans-serif";
  ctx.fillText("Ticketzila", 56, 92);
  ctx.font = "600 26px system-ui, -apple-system, sans-serif";
  ctx.fillStyle = "#f0b04a";
  const tierW = ctx.measureText(ticket.tierName.toUpperCase()).width;
  ctx.fillText(ticket.tierName.toUpperCase(), W - 56 - tierW, 92);

  // Event title
  ctx.fillStyle = "#faf6ef";
  ctx.font = "800 58px system-ui, -apple-system, sans-serif";
  const afterTitle = wrapText(ctx, ticket.eventTitle, 56, 190, W - 112, 66, 3);

  // Details grid
  const label = (text: string, x: number, y: number) => {
    ctx.font = "700 22px system-ui, -apple-system, sans-serif";
    ctx.fillStyle = "#b8ab9a";
    ctx.fillText(text, x, y);
  };
  const value = (text: string, x: number, y: number) => {
    ctx.font = "600 32px system-ui, -apple-system, sans-serif";
    ctx.fillStyle = "#faf6ef";
    ctx.fillText(text, x, y);
  };
  const rowY = Math.max(afterTitle + 28, 380);
  label("DATE", 56, rowY);
  value(formatEventDate(ticket.eventDate, ticket.eventTime), 56, rowY + 44);
  label("VENUE", 56, rowY + 116);
  value(`${ticket.venue}, ${ticket.city}`, 56, rowY + 160);
  label("NAME ON TICKET", 56, rowY + 232);
  value(ticket.holderName, 56, rowY + 276);

  // QR card
  const qrSize = 380;
  const qrX = (W - qrSize - 48) / 2;
  const qrY = rowY + 330;
  ctx.fillStyle = "#ffffff";
  roundRect(ctx, qrX, qrY, qrSize + 48, qrSize + 48, 28);
  ctx.fill();
  const qrUrl = await QRCode.toDataURL(ticket.code, {
    width: qrSize * 2,
    margin: 1,
    errorCorrectionLevel: "M",
  });
  const qrImg = await loadImage(qrUrl);
  ctx.drawImage(qrImg, qrX + 24, qrY + 24, qrSize, qrSize);

  ctx.font = "700 30px ui-monospace, monospace";
  ctx.fillStyle = "#faf6ef";
  const codeW = ctx.measureText(ticket.code).width;
  ctx.fillText(ticket.code, (W - codeW) / 2, qrY + qrSize + 104);

  ctx.font = "500 24px system-ui, -apple-system, sans-serif";
  ctx.fillStyle = "#b8ab9a";
  const foot = "Show this pass at the door · One use only";
  const footW = ctx.measureText(foot).width;
  ctx.fillText(foot, (W - footW) / 2, H - 44);

  const blob = await new Promise<Blob | null>((resolve) =>
    canvas.toBlob(resolve, "image/png"),
  );
  if (!blob) throw new Error("The pass image could not be created.");
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `Ticketzila-Ticket-${ticket.code}.png`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

/** Builds an .ics calendar file for the show — a handy second way to call
 *  the ticket up, with the entry code in the event notes. */
export function downloadTicketCalendarFile(ticket: WalletTicket): void {
  const dt = `${ticket.eventDate.replace(/-/g, "")}T${ticket.eventTime.replace(":", "")}00`;
  const esc = (s: string) =>
    s.replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\n/g, "\\n");
  const ics = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Ticketzila//Ticket//EN",
    "BEGIN:VEVENT",
    `UID:${ticket.code}@showfund`,
    `DTSTART:${dt}`,
    `SUMMARY:${esc(ticket.eventTitle)} — Ticketzila ticket`,
    `LOCATION:${esc(`${ticket.venue}, ${ticket.city}`)}`,
    `DESCRIPTION:${esc(`Entry code: ${ticket.code} · ${ticket.tierName} · Name on ticket: ${ticket.holderName}. Show your wallet pass / QR code at the door.`)}`,
    "BEGIN:VALARM",
    "TRIGGER:-PT2H",
    "ACTION:DISPLAY",
    "DESCRIPTION:Your show is in 2 hours — have your ticket ready",
    "END:VALARM",
    "END:VEVENT",
    "END:VCALENDAR",
  ].join("\r\n");
  const blob = new Blob([ics], { type: "text/calendar" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `Ticketzila-${ticket.code}.ics`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

export function ProgressBar({
  raisedPence,
  goalPence,
}: {
  raisedPence: number;
  goalPence: number;
}) {
  const pct =
    goalPence > 0 ? Math.min(100, Math.round((raisedPence / goalPence) * 100)) : 0;
  return (
    <div>
      <div
        className="progress-track h-3.5 w-full overflow-hidden rounded-full"
        role="progressbar"
        aria-valuenow={pct}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-label={`${pct}% of goal raised`}
      >
        <div
          className="progress-fill h-full rounded-full"
          style={{ width: `${Math.max(pct, raisedPence > 0 ? 3 : 0)}%` }}
        />
      </div>
      <p className="mt-2 flex flex-wrap items-baseline gap-x-2 text-sm text-[var(--dim)]">
        <span className="font-display text-base font-extrabold text-[var(--text)]">{money(raisedPence)}</span>
        raised of {money(goalPence)} goal
        <span className="ml-auto rounded-full bg-[var(--gold-soft)] px-2 py-0.5 text-xs font-bold text-[var(--gold)]">{pct}% there</span>
      </p>
    </div>
  );
}
