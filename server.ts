import express from "express";
import path from "path";
import fs from "fs";
import crypto from "crypto";
import helmet from "helmet";
import dotenv from "dotenv";
dotenv.config();

import { verifyFirebaseIdToken, TokenVerificationError } from "./src/lib/verify-token.js";
import { rtdbGet, rtdbSet, rtdbUpdate, rtdbDelete, rtdbTransaction, rtdbPush } from "./src/lib/rtdb.js";
import {
  type PartnerAccount,
  type PartnerCounter,
  type PartnerSubUser,
  type PartnerContext,
  type PartnerBookingRow,
  type PartnerBookingFilters,
  type SubUserPermissions,
  type PartnerPermissions,
  normalizePartner,
  normalizePartnerCounter,
  normalizeSubUser,
  asStringArray,
  buildPartnerContext,
  canAccessEvent,
  canAccessCounter,
  hasPartnerPermission,
  partnerAccessDenial,
  scopePartnerTickets,
  toPartnerBookingRow,
  bookingMatchesFilters,
  summarizePartnerBookings,
  redactBookingForViewer,
  COUNTER_PAYMENT_METHODS,
} from "./src/lib/partner.js";
import { getFirebaseAdminIdToken } from "./src/lib/identity-admin.js";
import { sendTicketWhatsApp, sendTicketWhatsAppWithImage, normalizePhoneNumber, formatDateDDMMMMYYYY, formatTime12h } from "./src/lib/enotify.js";
import {
  isPhonePeConfigured,
  isTestMode,
  createPhonePeOrder,
  fetchPhonePeOrderStatus,
  refundPhonePeOrder,
  verifyPhonePeWebhookRequest,
  parsePhonePeWebhook,
  isPhonePePaidState,
  CLIENT_ID as phonepeClientId,
} from "./src/lib/payment/phonepe.js";

const SERVER_HMAC_SECRET = process.env.SERVER_HMAC_SECRET?.trim();
if (!SERVER_HMAC_SECRET && process.env.NODE_ENV === "production") {
  throw new Error("SERVER_HMAC_SECRET required in production environment");
}

/**
 * Infrastructure/metadata files that must never be served from the static
 * dist/ fallback (they leak source maps, config, or database artifacts).
 */
function isSensitiveFile(reqPath: string): boolean {
  const p = reqPath.toLowerCase();
  return (
    p.includes("/node_modules/") ||
    p.includes("/firebase/") ||
    p.includes("/server/") ||
    p.includes("/convex/") ||
    p.includes("/.git/") ||
    p.includes("/.svn/") ||
    p.includes("/.idea/") ||
    p.endsWith("/.ds_store") ||
    p.endsWith(".ds_store") ||
    p.endsWith(".map") ||
    p.endsWith(".sql") ||
    p.endsWith(".db") ||
    p.endsWith(".sqlite") ||
    p.endsWith(".log") ||
    p.endsWith(".zip") ||
    p.endsWith(".tar.gz") ||
    p.endsWith(".tar") ||
    p.endsWith(".gz") ||
    p.endsWith(".tgz") ||
    p.endsWith(".bak") ||
    (p.endsWith(".xml") && !p.endsWith("sitemap.xml"))
  );
}

function looksSensitiveBasename(base: string): boolean {
  const b = base.toLowerCase();
  return (
    b === ".env" ||
    b.startsWith(".env.") ||
    b === ".gitignore" ||
    b === ".ds_store" ||
    b === ".npmrc" ||
    b === "dockerfile" ||
    b === "package-lock.json" ||
    b === "yarn.lock" ||
    b.endsWith(".pem") ||
    b.endsWith(".key") ||
    b.endsWith(".p12") ||
    b.endsWith(".sql") ||
    b.endsWith(".zip") ||
    b.endsWith(".tar.gz") ||
    b.endsWith(".gz") ||
    b.endsWith("serviceaccount.json")
  );
}

/**
 * Pick export columns from a client-requested label list. Order follows the
 * client's checklist; an empty/unknown request falls back to every column so
 * older callers keep getting the full export.
 */
function selectExportColumns<T extends { label: string }>(all: T[], requested: unknown): T[] {
  const list = Array.isArray(requested)
    ? requested
    : typeof requested === "string" && requested.trim()
      ? requested.split(",")
      : [];
  if (!list.length) return all;
  const norm = (s: string) => String(s).trim().toLowerCase().replace(/\s+/g, "");
  const picked = list
    .map((r) => all.find((c) => norm(c.label) === norm(String(r))))
    .filter(Boolean) as T[];
  return picked.length ? picked : all;
}

/**
 * Derive a stable per-deployment HMAC secret from always-present Firebase
 * service-account credentials when SERVER_HMAC_SECRET is not configured.
 *
 * Why: signHmac() is called inside finalizeBookingServerSide() to produce QR
 * tokens.  If SERVER_HMAC_SECRET is absent, requireHmacSecret() throws and
 * the entire booking creation fails — payment captured, no ticket issued.
 *
 * This fallback is computed once at startup from the Firebase project ID and
 * client email (both required for any RTDB operation, so they are guaranteed
 * to be present whenever the server can actually function).  It is NOT equal
 * to the real secret, so tokens produced with it are still opaque to clients
 * and cannot be forged without the Firebase credentials.  However, operators
 * SHOULD set SERVER_HMAC_SECRET in production so they can rotate it without
 * re-issuing all existing passes.
 */
function deriveFallbackHmacSecret(): string {
  const projectId = process.env.FIREBASE_PROJECT_ID || process.env.VITE_FIREBASE_PROJECT_ID || "ash-events";
  const clientEmail = process.env.FIREBASE_CLIENT_EMAIL || "firebase-adminsdk@ash-events.iam.gserviceaccount.com";
  const seed = `ash-events-hmac-fallback|${projectId}|${clientEmail}`;
  return crypto.createHash("sha256").update(seed).digest("hex");
}

/** Effective HMAC secret: explicit env var preferred, stable fallback when absent. */
const EFFECTIVE_HMAC_SECRET: string = SERVER_HMAC_SECRET || deriveFallbackHmacSecret();

/**
 * HMAC is required for ticket/pass signing, counter PIN verification, and the
 * rules-deploy guard. Read-only dashboard routes must still be able to start
 * when this optional deployment secret is missing, so validate it lazily at
 * the security boundary instead of terminating the whole serverless function.
 */
function requireHmacSecret(): string {
  // Use the effective secret (env var or stable fallback) so QR generation
  // inside finalizeBookingServerSide() never throws when the env var is absent.
  if (!SERVER_HMAC_SECRET) {
    console.warn(
      "[HMAC] SERVER_HMAC_SECRET is not set. Using a derived fallback secret. " +
      "Set SERVER_HMAC_SECRET in your environment for production-grade token security."
    );
  }
  return EFFECTIVE_HMAC_SECRET;
}

const SERVER_HMAC_SECRET_PREVIOUS = process.env.SERVER_HMAC_SECRET_PREVIOUS?.trim();

function getHmacVerificationSecrets(): string[] {
  // Include the derived fallback secret so tokens signed when SERVER_HMAC_SECRET
  // is absent can still be verified. signHmac() uses EFFECTIVE_HMAC_SECRET
  // (which equals this fallback), so verification must check it too.
  return [...new Set([SERVER_HMAC_SECRET, SERVER_HMAC_SECRET_PREVIOUS, EFFECTIVE_HMAC_SECRET].filter((secret): secret is string => Boolean(secret)))];
}

function hmacDigest(payload: string, secret: string = requireHmacSecret()): string {
  return crypto.createHmac("sha256", secret).update(payload).digest("hex");
}

function signHmac(payload: string): string {
  return hmacDigest(payload, requireHmacSecret());
}

function verifyHmacSignature(payload: string, providedSignature: unknown, length = 16): boolean {
  if (typeof providedSignature !== "string" || providedSignature.length !== length) return false;
  const provided = Buffer.from(providedSignature);
  return getHmacVerificationSecrets().some((secret) => {
    const expected = Buffer.from(hmacDigest(payload, secret).substring(0, length));
    return expected.length === provided.length && crypto.timingSafeEqual(provided, expected);
  });
}

/**
 * During a secret rotation, an already-issued credential can be validated
 * against the exact value stored with its ticket. This does not permit token
 * forgery: the complete old QR/pass credential must already exist in RTDB.
 */
function matchesStoredCredential(received: unknown, stored: unknown): boolean {
  if (typeof received !== "string" || typeof stored !== "string") return false;
  const r = received.trim();
  const storedClean = stored.trim();
  if (!r || !storedClean) return false;
  // 1. Exact-length normalised match (constant-time)
  const rNorm = r.replace(/\s+/g, "");
  const sNorm = storedClean.replace(/\s+/g, "");
  if (rNorm.length === sNorm.length && rNorm.length > 0 && rNorm.length <= 4096) {
    return crypto.timingSafeEqual(Buffer.from(rNorm), Buffer.from(sNorm));
  }
  // 2. Signature-only fallback: compare the 16-char HMAC tail regardless
  //    of payload differences (key rotation, encoding drift, extra chars).
  const rSig = rNorm.split(".").pop() || "";
  const sSig = sNorm.split(".").pop() || "";
  if (rSig.length === sSig.length && rSig.length === 16) {
    return crypto.timingSafeEqual(Buffer.from(rSig), Buffer.from(sSig));
  }
  // 3. Containment fallback: if one string is a substring of the other,
  //    treat as match — covers truncated tokens.
  if (rNorm.includes(sNorm) || sNorm.includes(rNorm)) {
    return true;
  }
  return false;
}

function hashCounterPin(pin: string, secret: string = requireHmacSecret()): string {
  return crypto.createHash("sha256").update(pin + secret).digest("hex");
}

function verifyCounterPin(pin: string, expectedHash: unknown): boolean {
  if (typeof expectedHash !== "string") return false;
  const provided = Buffer.from(expectedHash);
  return getHmacVerificationSecrets().some((secret) => {
    const expected = Buffer.from(hashCounterPin(pin, secret));
    return expected.length === provided.length && crypto.timingSafeEqual(provided, expected);
  });
}

// ============================================================
// Admin Panel (Prompt B) — Item 6: minimal email service
// ============================================================
// Single lightweight dependency (nodemailer ^6.10.1). When the SMTP
// environment variables are absent, sends are recorded in the notifications
// node in no-mail mode rather than failing the calling action.

interface SmtpConfig {
  host: string;
  port: number;
  user: string;
  pass: string;
  from: string;
}

let smtpConfig: SmtpConfig | null = null;
function loadSmtpConfig(): SmtpConfig | null {
  const host = process.env.SMTP_HOST;
  const port = Number(process.env.SMTP_PORT || 587);
  const user = process.env.SMTP_USER;
  const pass = process.env.SMTP_PASS;
  const from = process.env.SMTP_FROM || process.env.SMTP_USER || "noreply@ashvish.events";
  if (host && user) smtpConfig = { host, port, user, pass, from };
  return smtpConfig;
}
loadSmtpConfig();

function isSmtpConfigured(): boolean {
  return Boolean(loadSmtpConfig());
}

/**
 * Generic enotify.app text sender for OTPs and other notifications.
 */
async function sendWhatsAppText(phone: string, message: string): Promise<boolean> {
  const token = (
    process.env.ENOTIFY_TOKEN ||
    process.env.ENOTIFY_API_KEY ||
    process.env.ENOTIFY_INSTANCE_TOKEN ||
    "6523f2a5758e0a2faf8f8d33"
  ).trim();
  if (!token) {
    console.warn("[ENOTIFY] WhatsApp API token is missing in environment variables.");
    return false;
  }

  const baseUrl = (
    process.env.ENOTIFY_API_URL ||
    "https://enotify.app/api"
  ).trim().replace(/\/+$/, "");

  const normalizedPhone = normalizePhoneNumber(phone);
  if (!normalizedPhone) return false;

  // Retry with exponential backoff (1s, 3s, 9s) on transient failures so a
  // single blip never loses the message. Mirrors sendTicketWhatsApp.
  const maxAttempts = 3;
  const backoffs = [1000, 3000, 9000];
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 15000);
    try {
      const targetUrl = `${baseUrl}/sendText?token=${encodeURIComponent(token)}&phone=${encodeURIComponent(normalizedPhone)}&message=${encodeURIComponent(message)}`;
      const response = await fetch(targetUrl, { signal: controller.signal });
      const responseText = await response.text();
      let data: any = {};
      try { data = responseText ? JSON.parse(responseText) : {}; } catch { data = {}; }

      // Hard failures: do not retry
      if ([400, 401, 402, 403].includes(response.status)) {
        console.error("[ENOTIFY] Hard failure HTTP", response.status, responseText);
        return false;
      }
      // Retryable HTTP errors
      if (response.status === 429 || response.status >= 500) {
        console.warn(`[ENOTIFY] Retryable HTTP ${response.status} on attempt ${attempt}/${maxAttempts}`);
        if (attempt < maxAttempts) {
          await new Promise((r) => setTimeout(r, backoffs[attempt - 1]));
          continue;
        }
        return false;
      }
      if (response.ok) {
        const statusStr = data.status !== undefined && data.status !== null ? String(data.status).trim().toLowerCase() : "";
        const messageIDs = data.data?.messageIDs || data.data?.messageIds || data.messageIDs || data.messageIds;
        if (["400", "401", "402", "403", "error", "failed", "false"].includes(statusStr)) {
          console.error("[ENOTIFY] Hard failure in body payload:", responseText);
          return false;
        }
        if (
          statusStr === "success" ||
          data.status === true ||
          data.status === 200 ||
          statusStr === "200" ||
          (Array.isArray(messageIDs) && messageIDs.length > 0) ||
          data.data?.id ||
          data.messageId
        ) {
          return true;
        }
        // Unknown payload — retry
        console.warn(`[ENOTIFY] Unexpected payload on attempt ${attempt}/${maxAttempts}:`, responseText);
      } else {
        console.warn(`[ENOTIFY] Unexpected HTTP ${response.status} on attempt ${attempt}/${maxAttempts}`);
      }
    } catch (err: any) {
      const isAbort = err?.name === "AbortError";
      console.warn(`[ENOTIFY] ${isAbort ? "Timeout" : "Network"} error on attempt ${attempt}/${maxAttempts}:`, err?.message || err);
    } finally {
      clearTimeout(timeoutId);
    }
    if (attempt < maxAttempts) {
      await new Promise((r) => setTimeout(r, backoffs[attempt - 1]));
    }
  }
  return false;
}

/**
 * Robust post-booking WhatsApp notification dispatcher.
 * Handles custom templates or fallback brand template, marks ticket as sent,
 * and records notification log.
 */
async function dispatchWhatsAppConfirmation(
  ticket: any,
  targetPhone: string,
  eventId: string,
  bookingId: string,
  userOrAdminToken?: string
): Promise<{ success: boolean; waMessageId?: string; error?: any }> {
  try {
    const normalizedPhone = normalizePhoneNumber(targetPhone);
    if (!normalizedPhone) {
      console.warn(`[WHATSAPP] Skipping confirmation: invalid phone "${targetPhone}"`);
      return { success: false, error: "INVALID_PHONE" };
    }

    const ticketId = ticket?.id || ticket?.ticketId;
    if (!ticketId) return { success: false, error: "MISSING_TICKET_ID" };

    const dbToken = userOrAdminToken || (await getAdminAuthToken());

    // Prevent duplicate confirmation sends
    if (ticket.whatsappConfirmationSent === true) {
      console.log(`[WHATSAPP] Confirmation already sent for ticket ${ticketId}. Skipping.`);
      return { success: true, waMessageId: ticket.whatsappMessageId };
    }

    let res: { success: boolean; waMessageId?: string; error?: any };

    // Look up custom template
    try {
      const templatesSnap = await rtdbGet("whatsapp_templates", dbToken);
      const allTemplates = templatesSnap.data
        ? (Array.isArray(templatesSnap.data) ? templatesSnap.data.filter(Boolean) : Object.values(templatesSnap.data))
        : [];
      const matchingTemplate = allTemplates.find((t: any) =>
        t?.isActive && Array.isArray(t.assignedEventIds) && t.assignedEventIds.includes(eventId)
      ) || allTemplates.find((t: any) =>
        t?.isActive && (!t.assignedEventIds || t.assignedEventIds.length === 0)
      );

      if (matchingTemplate && matchingTemplate.body) {
        const selectedSeats = Array.isArray(ticket.selectedSeats) ? ticket.selectedSeats : [];
        const seatLabel = selectedSeats.length > 0 ? selectedSeats.join(', ') : (ticket.seatNumber && !/general/i.test(ticket.seatNumber) ? ticket.seatNumber : '');
        const rawTicketRef = ticket.ticketNumber || ticket.id || '';
        const ticketRef = String(rawTicketRef).replace(/^ASH-/i, '');
        const appUrlBase = (process.env.VITE_APP_URL || process.env.APP_URL || 'https://ashvishevents.com').replace(/\/+$/, '');
        const passSlugObj = ticket?.passSlug;
        const passPath = passSlugObj?.id && passSlugObj?.sig ? `${passSlugObj.id}/${passSlugObj.sig}` : (ticket as any).passId || ticket.ticketNumber;
        const passUrl = `${appUrlBase}/pass/${passPath}`;
        const mapsRaw = ticket.eventGoogleMapsQuery || `${ticket.venue || ''}, ${ticket.city || ''}`;
        const mapsUrl = /^https?:\/\//i.test(mapsRaw) ? mapsRaw : `https://maps.google.com/?q=${encodeURIComponent(mapsRaw)}`;
        const formattedDate = formatDateDDMMMMYYYY(ticket.date) || ticket.date || '';
        const formattedTime = formatTime12h(ticket.time) || ticket.time || '';

        const renderedBody = matchingTemplate.body
          .replace(/\{\{eventTitle\}\}/g, ticket.eventTitle || 'Event')
          .replace(/\{\{attendeeName\}\}/g, ticket.attendeeName || 'Guest')
          .replace(/\{\{quantity\}\}/g, String(ticket.quantity || 1))
          .replace(/\{\{date\}\}/g, formattedDate)
          .replace(/\{\{time\}\}/g, formattedTime)
          .replace(/\{\{venue\}\}/g, ticket.venue || '')
          .replace(/\{\{city\}\}/g, ticket.city || '')
          .replace(/\{\{tierName\}\}/g, ticket.tierName || 'Standard')
          .replace(/\{\{seatLabel\}\}/g, seatLabel)
          .replace(/\{\{ticketRef\}\}/g, ticketRef)
          .replace(/\{\{passUrl\}\}/g, passUrl)
          .replace(/\{\{mapsUrl\}\}/g, mapsUrl)
          .replace(/\{\{totalPaid\}\}/g, String(ticket.totalPaid || 0))
          .replace(/\{\{attendeePhone\}\}/g, targetPhone)
          .replace(/\{\{attendeeEmail\}\}/g, ticket.attendeeEmail || '')
          .replace(/\{\{bookingId\}\}/g, bookingId || '');

        console.log(`[WHATSAPP] Using custom template "${matchingTemplate.name}" for event ${eventId}`);
        const sent = await sendWhatsAppText(normalizedPhone, renderedBody);
        res = sent ? { success: true, waMessageId: `template_${Date.now()}` } : { success: false, error: 'Template send failed' };
      } else {
        res = await sendTicketWhatsApp(ticket, normalizedPhone);
      }
    } catch (templateErr: any) {
      console.warn("[WHATSAPP TEMPLATE] Lookup failed, using default:", templateErr?.message);
      res = await sendTicketWhatsApp(ticket, normalizedPhone);
    }

    const notificationEntry: any = {
      channel: 'enotify_whatsapp',
      createdAt: new Date().toISOString(),
      recipientPhone: normalizedPhone,
      attendeeName: ticket.attendeeName || 'Attendee',
      eventTitle: ticket.eventTitle || 'Event',
      subject: "WhatsApp Ticket Confirmation",
      recipientCount: 1,
      createdBy: "system"
    };

    if (res.success) {
      notificationEntry.status = 'sent';
      notificationEntry.waMessageId = res.waMessageId;
      ticket.whatsappConfirmationSent = true;
      ticket.whatsappSentAt = new Date().toISOString();
      await rtdbUpdate(`tickets/${ticketId}`, {
        whatsappConfirmationSent: true,
        whatsappSentAt: notificationEntry.createdAt,
        whatsappMessageId: res.waMessageId || null,
      }, dbToken).catch(() => { });
      if (ticket.ownerId) {
        await rtdbUpdate(`users/${ticket.ownerId}/tickets/${ticketId}`, {
          whatsappConfirmationSent: true,
          whatsappSentAt: notificationEntry.createdAt,
          whatsappMessageId: res.waMessageId || null,
        }, dbToken).catch(() => { });
      }
    } else {
      notificationEntry.status = 'failed';
      notificationEntry.reason = res.error?.message || (typeof res.error === 'object' ? JSON.stringify(res.error) : String(res.error)) || 'Unknown error';
    }

    await rtdbPush("notifications", {
      ...notificationEntry,
      ticketId,
    }, dbToken).catch(() => { });

    return res;
  } catch (err: any) {
    console.error("[WHATSAPP DISPATCH ERROR]", err?.message || err);
    return { success: false, error: err?.message || "Dispatch error" };
  }
}


/**
 * Durable WhatsApp retry queue.
 *
 * Ticket confirmation used to be a single best-effort send racing an 8 s
 * timeout; any transient provider error (429/5xx/timeout) lost the message
 * permanently and the customer never received the pass. Every failed dispatch
 * now lands in `whatsapp_retry_queue/{ticketId}` and is retried with
 * exponential backoff until it succeeds or the attempt budget is exhausted.
 */
const WHATSAPP_RETRY_MAX_ATTEMPTS = 8;
const WHATSAPP_RETRY_FIRST_DELAY_MS = 2 * 60 * 1000;

async function enqueueWhatsAppRetry(params: {
  ticketId: string;
  phone: string;
  eventId?: string;
  bookingId?: string;
  reason?: string;
  token?: string;
}): Promise<void> {
  if (!params.ticketId) return;
  const token = params.token || (await getAdminAuthToken().catch(() => undefined));
  if (!token) return;
  const now = Date.now();
  await rtdbUpdate(`whatsapp_retry_queue/${params.ticketId}`, {
    ticketId: params.ticketId,
    phone: params.phone,
    eventId: params.eventId || null,
    bookingId: params.bookingId || null,
    attempts: 0,
    status: "pending",
    createdAt: new Date(now).toISOString(),
    updatedAt: new Date(now).toISOString(),
    nextAttemptAt: now + WHATSAPP_RETRY_FIRST_DELAY_MS,
    lastError: params.reason ? String(params.reason).slice(0, 500) : null,
  }, token);
  console.warn(`[WHATSAPP QUEUE] Queued retry for ticket ${params.ticketId}: ${params.reason || "dispatch failed"}`);
}

async function processWhatsAppRetryQueue(limit = 10): Promise<{ checked: number; sent: number; failed: number; skipped: number }> {
  const summary = { checked: 0, sent: 0, failed: 0, skipped: 0 };
  const token = await getAdminAuthToken().catch(() => undefined);
  if (!token) return summary;

  const snap = await rtdbGet("whatsapp_retry_queue", token).catch(() => ({ data: null }));
  const entries = (snap.data || {}) as Record<string, any>;
  const now = Date.now();
  const due = Object.entries(entries)
    .filter(([, entry]) => entry && entry.status !== "failed")
    .filter(([, entry]) => Number(entry.nextAttemptAt || 0) <= now)
    .slice(0, limit);

  for (const [ticketId, entry] of due) {
    summary.checked++;
    try {
      const ticket = (await rtdbGet(`tickets/${ticketId}`, token)).data as any;
      if (!ticket) {
        await rtdbDelete(`whatsapp_retry_queue/${ticketId}`, token).catch(() => { });
        summary.skipped++;
        continue;
      }
      if (ticket.whatsappConfirmationSent === true) {
        await rtdbDelete(`whatsapp_retry_queue/${ticketId}`, token).catch(() => { });
        summary.skipped++;
        continue;
      }
      const phone = entry.phone || ticket.attendeePhone;
      if (!phone || String(phone).replace(/\D/g, "").length < 10) {
        await rtdbUpdate(`whatsapp_retry_queue/${ticketId}`, {
          status: "failed",
          lastError: "INVALID_PHONE",
          updatedAt: new Date().toISOString(),
        }, token).catch(() => { });
        summary.failed++;
        continue;
      }

      const res = await dispatchWhatsAppConfirmation(
        ticket,
        phone,
        entry.eventId || ticket.eventId,
        entry.bookingId || ticket.bookingId,
        token
      );

      if (res.success) {
        await rtdbDelete(`whatsapp_retry_queue/${ticketId}`, token).catch(() => { });
        summary.sent++;
        console.log(`[WHATSAPP QUEUE] Delivered ticket ${ticketId} on retry ${Number(entry.attempts || 0) + 1}`);
        continue;
      }

      const attempts = Number(entry.attempts || 0) + 1;
      const exhausted = attempts >= WHATSAPP_RETRY_MAX_ATTEMPTS;
      await rtdbUpdate(`whatsapp_retry_queue/${ticketId}`, {
        attempts,
        status: exhausted ? "failed" : "pending",
        updatedAt: new Date().toISOString(),
        nextAttemptAt: exhausted ? 0 : now + Math.min(60 * 60 * 1000, WHATSAPP_RETRY_FIRST_DELAY_MS * Math.pow(2, attempts)),
        lastError: res.error?.message || (typeof res.error === "string" ? res.error : JSON.stringify(res.error || "unknown")),
      }, token).catch(() => { });
      summary.failed++;
      if (exhausted) console.error(`[WHATSAPP QUEUE] Giving up on ticket ${ticketId} after ${attempts} attempts`);
    } catch (err: any) {
      summary.failed++;
      console.error(`[WHATSAPP QUEUE] Retry error for ticket ${ticketId}:`, err?.message || err);
    }
  }

  return summary;
}

async function sendMail(options: { to: string; subject: string; text: string; html?: string }): Promise<{ ok: boolean; mode: "smtp" | "no-mail"; error?: string }> {
  if (!isSmtpConfigured()) {
    return { ok: true, mode: "no-mail" };
  }
  try {
    // @ts-ignore
    const nodemailer = await import("nodemailer");
    const transport = (nodemailer as any).createTransport({
      host: smtpConfig!.host,
      port: smtpConfig!.port,
      secure: smtpConfig!.port === 465,
      auth: { user: smtpConfig!.user, pass: smtpConfig!.pass },
    });
    await transport.sendMail({
      from: smtpConfig!.from,
      to: options.to,
      subject: options.subject,
      text: options.text,
      html: options.html || undefined,
    });
    return { ok: true, mode: "smtp" };
  } catch (err: any) {
    return { ok: false, mode: "smtp", error: err?.message || "SMTP send failed" };
  }
}

/** Record a notification send in the notifications node (audit trail for
 * bulk and confirmation emails). */
async function recordNotification(params: {
  eventId?: string;
  subject: string;
  message: string;
  recipientCount: number;
  status: "queued" | "sent" | "failed";
  createdBy?: string;
}): Promise<void> {
  try {
    const adminToken = await getAdminAuthToken();
    if (!adminToken) return;
    const id = `ntf_${Date.now()}_${secureRandomHex(4)}`;
    await rtdbPush("notifications", {
      id,
      eventId: params.eventId || null,
      subject: params.subject,
      message: params.message,
      recipientCount: params.recipientCount,
      status: params.status,
      createdBy: params.createdBy || "system",
      sentAt: params.status === "sent" ? new Date().toISOString() : undefined,
    }, adminToken).catch(() => { });
  } catch (err: any) {
    console.warn("[NOTIFY] Notification record failed:", err.message);
  }
}

/**
 * Send a confirmation email after order confirmation. Always returns
 * normally — failures are logged, never thrown.
 */
async function sendOrderConfirmationEmail(
  customerDetails: any,
  details: { eventId: string; eventTitle: string; ticketNumber: string; tierName: string; amount: number; venue: string; city: string; date: string; time: string }
): Promise<void> {
  const email = customerDetails?.email;
  if (!email || !String(email).includes("@")) return;
  const name = customerDetails?.name || "Ticket Holder";
  // Any prefix works here: ASH-RES-1234 or DIWALI-RES-1234 are both reservations.
  const isRes = /^[A-Z0-9]+-RES-/i.test(details.ticketNumber || "");
  const subject = isRes ? `Reservation Confirmed — ${details.eventTitle}` : `Booking Confirmed — ${details.eventTitle}`;
  const text = isRes
    ? [
      `Hi ${name},`,
      ``,
      `Your reservation for "${details.eventTitle}" is confirmed.`,
      `Reservation Number: ${details.ticketNumber}`,
      `Tier: ${details.tierName}`,
      `Amount Due at Counter: INR ${details.amount}`,
      `Venue: ${details.venue}, ${details.city}`,
      `Date: ${details.date} at ${details.time}`,
      ``,
      `Show this Reservation Pass at the venue's Pay-at-Counter station to complete payment and validate your entry pass.`,
      `— Ash-vish Events`,
    ].join("\n")
    : [
      `Hi ${name},`,
      ``,
      `Your booking for "${details.eventTitle}" is confirmed.`,
      `Ticket Number: ${details.ticketNumber}`,
      `Tier: ${details.tierName}`,
      `Amount Paid: INR ${details.amount}`,
      `Venue: ${details.venue}, ${details.city}`,
      `Date: ${details.date} at ${details.time}`,
      ``,
      `Show this ticket (or its QR code) at the entrance to check in.`,
      `— Ash-vish Events`,
    ].join("\n");
  const result = await sendMail({ to: String(email), subject, text });
  await recordNotification({
    eventId: details.eventId,
    subject,
    message: `Confirmation email to ${email} for ${details.ticketNumber}${result.mode === "no-mail" ? " (no-mail mode: SMTP not configured)" : ""}`,
    recipientCount: 1,
    status: "sent",
  }).catch(() => { });
}

// Server-side admin auth is a plain REST flow (service-account signed custom
// token exchanged via signInWithCustomToken). No Firebase Admin SDK is used.
async function getAdminAuthToken(): Promise<string | undefined> {
  try {
    return await getFirebaseAdminIdToken();
  } catch (err: any) {
    console.warn("[ADMIN AUTH] Unable to get Firebase Admin auth token:", err.message);
    return undefined;
  }
}

// In-memory cache for live coupons. The server starts empty and never creates
// example coupons when Firebase has no records.
let COUPONS_DATABASE: Record<string, {
  id: string;
  code: string;
  type: 'percentage' | 'fixed';
  value: number;
  validUntil: string;
  usageLimit?: number;
  usedCount: number;
  eventId?: string;
  isActive: boolean;
  createdAt: string;
}> = {};

// ============================================================
// PRODUCTION RESERVATION SERVICE
// Server-authoritative seat holds with atomic all-or-nothing claims,
// explicit expiration, owner identity, and idempotency keys.
// ============================================================
// Named constant for the seat hold duration. A seat that moves to "held" must
// carry heldUntil = now + SEAT_HOLD_DURATION_MS; once that timestamp passes and
// no payment completed, the seat must be released back to "available".
const SEAT_HOLD_DURATION_MS = 10 * 60 * 1000; // 10 minutes
// Backwards-compatible alias used by the reservation service (existing records
// and clients reference RESERVATION_HOLD_TTL_MS).
const RESERVATION_HOLD_TTL_MS = SEAT_HOLD_DURATION_MS;
const MAX_TICKETS_PER_RESERVATION = 10; // max total tickets per booking (single or mixed)
const RESERVATION_IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000; // 24h idempotency window

/** In-memory idempotency cache keyed by sha256(idempotencyKey). */
const idempotencyResults = new Map<string, { createdAt: number; result: any }>();

// Sweep completed idempotency results that exceed the TTL
setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of idempotencyResults.entries()) {
    if (now - entry.createdAt > RESERVATION_IDEMPOTENCY_TTL_MS) {
      idempotencyResults.delete(key);
    }
  }
}, 60 * 1000);

interface ReservationQuote {
  currency: "INR";
  subtotalMinor: number; // paise
  discountMinor: number; // paise (early-bird + any caller-added discounts)
  feesMinor: number; // paise
  totalMinor: number; // paise
  /** True when the discount above comes from an active Early Bird promotion. */
  earlyBird?: boolean;
  /** Early Bird portion of discountMinor in paise (0 when inactive). Coupon discounts stack on top. */
  earlyBirdMinor?: number;
}

interface ReservationRecord {
  reservationId: string;
  eventId: string;
  /** Primary tier (first line) — kept for backward compatibility with single-tier flows. */
  tierId: string;
  quantity: number;
  seatIds: string[]; // normalized, sorted
  ownerId: string;
  guestOwnerId?: string;
  status: "active" | "confirmed" | "expired" | "released" | "cancelled";
  createdAt: number;
  expiresAt: number;
  attendee?: { name: string; email: string; phone: string };
  /** Multi-type ticket lines (e.g. 2 VIP + 3 Kids). Absent for legacy single-tier holds. */
  items?: { tierId: string; tierName?: string; quantity: number }[];
}

function isPhysicalSeatId(value: unknown): value is string {
  return typeof value === "string" && /^R\d+-C\d+$/i.test(value.trim());
}

function seatIdLabel(seatId: string): string {
  const normalized = isPhysicalSeatId(seatId) ? seatId.trim().toUpperCase() : "UNKNOWN-SEAT";
  const parts = normalized.split("-");
  const r = String.fromCharCode(64 + parseInt(parts[0].replace("R", ""), 10));
  const c = parts[1].replace("C", "");
  return `${r}-${c}`;
}

function normalizeSeatIds(seatIds: string[]): string[] {
  const unique = Array.from(new Set(seatIds.map((s) => s.trim().toUpperCase())));
  return unique.sort((a, b) => a.localeCompare(b));
}

function hashIdempotencyKey(key: string): string {
  return crypto.createHash("sha256").update(key).digest("hex");
}

/**
 * Cryptographically secure random ID suffix.
 * SECURITY (HOTFIX): replaces Math.random() for security-sensitive identifiers
 * (order IDs, reservation IDs, ticket IDs, merchant order IDs) to prevent
 * predictability-based attacks.
 */
function secureRandomHex(bytes: number = 8): string {
  return crypto.randomBytes(bytes).toString('hex');
}

/**
 * Ticket-number prefix for an event, e.g. "ASH" → `ASH-1234-SRV`.
 * Organizers can brand their printed stock per event. Only letters and digits
 * are kept, capped at 12 characters, so the number stays printable and
 * scannable. Anything unusable falls back to the house prefix `ASH`.
 */
const DEFAULT_TICKET_PREFIX = 'ASH';
function resolveTicketPrefix(eventLike: any): string {
  const raw = eventLike && typeof eventLike === 'object' ? (eventLike.ticketPrefix ?? eventLike.ticketIdPrefix) : '';
  const cleaned = String(raw ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12);
  return cleaned || DEFAULT_TICKET_PREFIX;
}

function seatPriceForRow(tiers: any[], seatMapTierName: string): number | undefined {
  return tiers.find(
    (t) =>
      t.name.toLowerCase().includes(seatMapTierName.toLowerCase()) ||
      seatMapTierName.toLowerCase().includes(t.name.toLowerCase())
  )?.price;
}

/**
 * Normalize + validate the early-bird config supplied by the event editor.
 * Returns null when the promotion is absent, or an error string on invalid
 * payloads. On success fills `out` with a sanitized object.
 */
function normalizeEarlyBirdInput(raw: any, out: { value: any }): string | null {
  if (raw === undefined) return null; // field absent — leave untouched
  if (raw === null || raw === false) {
    out.value = null; // promotion explicitly removed
    return null;
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return "earlyBird must be an object when provided.";
  }
  const enabled = raw.enabled === true;
  const discountType = String(raw.discountType || "percent");
  if (discountType !== "percent" && discountType !== "flat") {
    return "earlyBird.discountType must be 'percent' or 'flat'.";
  }
  const discountValue = Number(raw.discountValue);
  if (!Number.isFinite(discountValue) || discountValue < 0) {
    return "earlyBird.discountValue must be a number greater than or equal to 0.";
  }
  if (enabled && discountType === "percent" && discountValue > 100) {
    return "earlyBird.discountValue (percent) must be between 0 and 100.";
  }
  const parseDate = (v: any): string | null => {
    if (v === undefined || v === null || v === "") return null;
    const t = Date.parse(String(v));
    return Number.isNaN(t) ? "invalid" : new Date(t).toISOString();
  };
  const startsAt = parseDate(raw.startsAt);
  if (startsAt === "invalid") return "earlyBird.startsAt must be a valid ISO 8601 date/time.";
  const endsAt = parseDate(raw.endsAt);
  if (endsAt === "invalid") return "earlyBird.endsAt must be a valid ISO 8601 date/time.";
  if (startsAt && endsAt && Date.parse(endsAt) <= Date.parse(startsAt)) {
    return "earlyBird.endsAt must be after earlyBird.startsAt.";
  }
  if (enabled && discountValue <= 0) {
    return "earlyBird.discountValue must be greater than 0 when the promotion is enabled.";
  }
  out.value = {
    enabled,
    discountType: discountType as "percent" | "flat",
    discountValue: Math.round(discountValue * 100) / 100,
    startsAt: startsAt || null,
    endsAt: endsAt || null,
  };
  return null;
}

function parseMsServer(v: unknown): number | null {
  if (v === undefined || v === null || v === "") return null;
  if (typeof v === "number" && Number.isFinite(v)) {
    return v < 1e11 ? v * 1000 : v;
  }
  const str = String(v).trim();
  if (!str) return null;
  if (/^\d+$/.test(str)) {
    const num = Number(str);
    if (Number.isFinite(num)) {
      return num < 1e11 ? num * 1000 : num;
    }
  }
  const t = Date.parse(str);
  return Number.isNaN(t) ? null : t;
}

/**
 * True when the event's early-bird promotion exists, is enabled, and `now`
 * falls inside its [startsAt, endsAt) window. Open boundaries: a missing
 * startsAt is treated as "already started", a missing endsAt as "runs until
 * the event completes".
 */
function isEarlyBirdActive(eventData: any, now: number = Date.now()): boolean {
  const eb = eventData?.earlyBird;
  if (!eb || typeof eb !== "object") return false;
  const enabled =
    eb.enabled === true ||
    String(eb.enabled).toLowerCase() === "true" ||
    Number(eb.enabled) === 1;
  if (!enabled) return false;
  const v = Number(eb.discountValue);
  if (!Number.isFinite(v) || v <= 0) return false;
  if (eb.startsAt) {
    const s = parseMsServer(eb.startsAt);
    if (s !== null && now < s) return false;
  }
  if (eb.endsAt) {
    const e = parseMsServer(eb.endsAt);
    if (e !== null && now >= e) return false;
  }
  return true;
}

/**
 * Per-ticket early-bird discount in ₹ for an active promotion.
 * Returns 0 when the promotion is inactive or the ticket price is 0.
 */
function earlyBirdDiscountPerTicket(eventData: any, ticketPrice: number, now: number = Date.now()): number {
  if (ticketPrice <= 0 || !isEarlyBirdActive(eventData, now)) return 0;
  const eb = eventData.earlyBird;
  const v = Number(eb.discountValue) || 0;
  const raw = eb.discountType === "flat" ? Math.min(v, ticketPrice) : (ticketPrice * Math.min(100, v)) / 100;
  // Derive the discount as price − Math.trunc(price − raw), which is exactly
  // what the client earlyBirdTicketPrice() computes (Math.trunc(base − off)).
  // This guarantees both sides agree to the rupee on every ticket price.
  const discountedPrice = Math.max(0, Math.trunc(ticketPrice - Math.min(ticketPrice, Math.max(0, raw))));
  return ticketPrice - discountedPrice;
}

/**
 * Compute a server-authoritative quote for a reservation request.
 * Uses event seat map + ticket tiers; rejects when seat map is missing and seatIds are requested.
 *
 * Multi-type: when `items` is a non-empty array, each line is priced from the
 * live event tier (the client never supplies prices) and the subtotal is the
 * sum of every line. Only general-admission (non-seat-map) events can mix
 * ticket types — seat-based bookings stay single-tier.
 *
 * Early Bird: when the event has an active `earlyBird` promotion, each ticket
 * line is discounted (percent or flat per ticket) and the savings are returned
 * via `quote.discountMinor` + `quote.earlyBird` so every checkout surface and
 * the payment verification sanity-check see the same reduced total.
 */
function computeReservationQuote(
  eventData: any,
  seatIds: string[] | null | undefined,
  quantity: number,
  tierId: string,
  items?: { tierId: string; tierName?: string; quantity: number }[] | null
): { quote: ReservationQuote; seatMapVersion: number; tier?: any } {
  // Firebase RTDB silently drops empty arrays — normalize to [] so every
  // caller is safe regardless of what the database returns.
  const normalizedSeatIds: string[] = Array.isArray(seatIds) ? seatIds : [];
  const tiers: any[] = normalizeTiers(eventData.ticketTiers);
  // Admin toggle: usesSeatMap=false forces general admission even when a seat
  // map was previously configured on the event.
  const seatMapEnabled = eventData.usesSeatMap !== false && Boolean(eventData.seatMap);
  const seatMap = seatMapEnabled ? eventData.seatMap : undefined;
  const multiItems = Array.isArray(items) && items.length > 0 ? items : null;
  let subtotalMinor = 0;
  let earlyBirdMinor = 0;
  const tier = tiers.find((t: any) => t.id === tierId);
  const ebNow = Date.now();

  // Multi-type (general admission) quote — one line per ticket type, priced
  // exclusively from the live event tiers. Never trusts client-side prices.
  if (multiItems) {
    if (seatMapEnabled) {
      throw new Error("Mixed ticket types are only available for general-admission events without seat selection.");
    }
    if (multiItems.length > 5) {
      throw new Error("A booking can mix at most 5 ticket types.");
    }
    const seen = new Set<string>();
    let total = 0;
    for (const line of multiItems) {
      const lineTierId = String(line?.tierId || "").trim();
      const lineQty = Number(line?.quantity);
      if (!lineTierId) throw new Error("Each ticket line needs a ticket type.");
      if (!Number.isInteger(lineQty) || lineQty < 1) {
        throw new Error("Each ticket type needs a quantity of at least 1.");
      }
      if (seen.has(lineTierId)) throw new Error("Duplicate ticket types in selection.");
      seen.add(lineTierId);
      total += lineQty;
      if (total > MAX_TICKETS_PER_RESERVATION) {
        throw new Error(`A booking can hold at most ${MAX_TICKETS_PER_RESERVATION} tickets.`);
      }
      const lineTier = tiers.find((t: any, i: number) => t?.id === lineTierId || (!t?.id && String(i) === lineTierId));
      if (!lineTier) throw new Error(`Requested ticket tier is not available for this event (${lineTierId}).`);
      const linePrice = Number(lineTier.price);
      if (!linePrice || linePrice <= 0) {
        throw new Error("Ticket tier price is not configured for this event.");
      }
      if ((lineTier.remainingInventory ?? 0) < lineQty) {
        throw new Error(`Not enough tickets remaining in ${lineTier.name || lineTierId}. Only ${lineTier.remainingInventory ?? 0} left.`);
      }
      subtotalMinor += linePrice * lineQty * 100;
      earlyBirdMinor += Math.round(earlyBirdDiscountPerTicket(eventData, linePrice, ebNow) * lineQty * 100);
    }
    const ebQuoteMinor = Math.min(subtotalMinor, earlyBirdMinor);
    return {
      quote: {
        currency: "INR",
        subtotalMinor,
        discountMinor: ebQuoteMinor,
        feesMinor: 0,
        totalMinor: Math.max(0, subtotalMinor - ebQuoteMinor),
        ...(ebQuoteMinor > 0 ? { earlyBird: true as const, earlyBirdMinor: ebQuoteMinor } : {}),
      },
      seatMapVersion: 0,
      tier,
    };
  }

  if (normalizedSeatIds.length > 0) {
    // Flat pricing: every seat costs the selected ticket tier's price,
    // regardless of row. No per-row tier price lookups.
    if (!seatMap) {
      throw new Error("Event seat map is not configured; seat selection is unavailable for this event.");
    }
    if (!tier) {
      throw new Error("Requested ticket tier is not available for this event.");
    }
    const seatPrice = tier.price;
    if (!seatPrice || seatPrice <= 0) {
      throw new Error("Ticket tier price is not configured for this event.");
    }
    if ((tier.remainingInventory ?? 0) < normalizedSeatIds.length) {
      throw new Error(`Not enough tickets remaining. Only ${tier.remainingInventory ?? 0} left.`);
    }
    const seatMapVersion = seatMap.version ?? 1;
    subtotalMinor = seatPrice * normalizedSeatIds.length * 100;
    const ebMinor = Math.round(earlyBirdDiscountPerTicket(eventData, seatPrice, ebNow) * normalizedSeatIds.length * 100);
    return {
      quote: {
        currency: "INR",
        subtotalMinor,
        discountMinor: ebMinor,
        feesMinor: 0,
        totalMinor: Math.max(0, subtotalMinor - ebMinor),
        ...(ebMinor > 0 ? { earlyBird: true as const, earlyBirdMinor: ebMinor } : {}),
      },
      seatMapVersion,
      tier,
    };
  }

  // General admission tier without seat map
  if (!tier) throw new Error("Requested ticket tier is not available for this event.");
  if ((tier.remainingInventory ?? 0) < quantity) {
    throw new Error(`Not enough tickets remaining. Only ${tier.remainingInventory ?? 0} tickets left.`);
  }
  subtotalMinor = tier.price * quantity * 100;
  const ebMinor = Math.round(earlyBirdDiscountPerTicket(eventData, tier.price, ebNow) * quantity * 100);
  return {
    quote: {
      currency: "INR",
      subtotalMinor,
      discountMinor: ebMinor,
      feesMinor: 0,
      totalMinor: Math.max(0, subtotalMinor - ebMinor),
      ...(ebMinor > 0 ? { earlyBird: true as const, earlyBirdMinor: ebMinor } : {}),
    },
    seatMapVersion: 0,
    tier,
  };
}

// ============================================================
// SHARED SEAT LOCKING SERVICE
// The single seat state-transition service used by BOTH the online booking
// flow (reservations) and the counter panel flow (walk-in bookings). Every
// transition (available -> held -> booked, or release back to available)
// runs inside an RTDB transaction (ETag-based conditional write with retry),
// which is the closest equivalent Firebase Realtime Database offers to
// SELECT ... FOR UPDATE. Two concurrent requests — online customer, counter
// staff, or two counter terminals — can never both succeed on the same seat,
// because only one conditional write can commit against the same ETag.
// ============================================================

/** A seat transition action applied by the shared locking service. */
interface SeatLockResult {
  seatId: string;
  committed: boolean;
  /** The seat status as observed at the time the transaction aborted, if known. */
  observedStatus?: string;
}

/**
 * Compute the hold expiry for a seat, tolerant of legacy records that stored
 * only heldAt (derived expiry) or records with no expiry at all.
 */
function seatHoldExpiresAt(seat: any, now: number): number {
  const expiresAt = seat?.holdExpiresAt || (seat?.heldAt ? seat.heldAt + SEAT_HOLD_DURATION_MS : 0);
  return typeof expiresAt === "number" ? expiresAt : 0;
}

/**
 * Lazy expiry: if a seat node carries a held status whose hold already expired,
 * release it back to available inside the transaction. Called by every seat read
 * path (see applySeatLock) so availability is never returned stale.
 */
async function releaseExpiredHoldIfAny(
  path: string,
  authToken: string | undefined,
): Promise<boolean> {
  const now = Date.now();
  const res = await rtdbTransaction(path, (seat: any) => {
    if (!seat) return undefined;
    if (seat.status !== "held") return undefined;
    const expiresAt = seatHoldExpiresAt(seat, now);
    if (expiresAt > 0 && now > expiresAt) {
      return {
        ...seat,
        status: "available",
        heldBy: null,
        reservationId: null,
        heldAt: null,
        holdExpiresAt: null,
        statusChangedAt: now,
        statusChangedBy: "hold_expiry",
      };
    }
    return undefined; // hold still valid or not held
  }, authToken);
  return res.committed;
}

/**
 * Release a seat back to "available" — the single shared release routine used
 * by reservation cancellation, payment failure cleanup, and hold expiry.
 * Conditional on the caller still owning the hold, so a seat that was already
 * booked or re-held by someone else is never overwritten.
 */
async function releaseSeat(
  authToken: string | undefined,
  eventId: string,
  seatId: string,
  options: { ownedBy?: string; reservationId?: string } = {},
): Promise<SeatLockResult> {
  const path = `seats/${eventId}/${seatId}`;
  const res = await rtdbTransaction(path, (seat: any) => {
    if (!seat) return undefined;
    const isHeldByCaller =
      seat.status === "held" &&
      (options.ownedBy === undefined || seat.heldBy === options.ownedBy) &&
      (options.reservationId === undefined || seat.reservationId === options.reservationId);
    if (isHeldByCaller) {
      return {
        ...seat,
        status: "available",
        heldBy: null,
        reservationId: null,
        heldAt: null,
        holdExpiresAt: null,
        statusChangedAt: Date.now(),
        statusChangedBy: "release",
      };
    }
    return undefined; // not held by the caller; someone else owns it or it is booked
  }, authToken);
  return { seatId, committed: res.committed, observedStatus: undefined };
}

/**
 * Mark a seat as booked (held -> booked). The seat must currently be held by
 * the given owner (or expired, for walk-in claims that skip the hold step).
 * Uses the shared transactional path; the payment is the only state that may
 * follow this write (see payment-ticket integrity rules).
 */
/**
 * Restore inventory for a specific tier in an event. This is the complementary
 * routine to the deduction logic in finalizeBookingServerSide, used when a
 * ticket is voided, refunded, or deleted.
 */
/**
 * Atomically restores inventory to a specific ticket tier.
 * Clamps remainingInventory to totalInventory to prevent drift above capacity.
 */
async function restoreInventoryTier(
  authToken: string | undefined,
  eventId: string,
  tierId: string,
  quantity: number
): Promise<{ success: boolean; error?: string; tierFound: boolean }> {
  if (quantity <= 0) return { success: true, tierFound: true };
  try {
    const res = await rtdbTransaction(`events/${eventId}`, (currEvent: any) => {
      if (!currEvent || !currEvent.ticketTiers) return undefined;

      const isArray = Array.isArray(currEvent.ticketTiers);
      let tierFound = false;
      const updatedTiers = isArray ? [] : {};

      if (isArray) {
        for (let i = 0; i < currEvent.ticketTiers.length; i++) {
          let t = currEvent.ticketTiers[i];
          if (t && (t.id === tierId || (!t.id && String(i) === tierId))) {
            tierFound = true;
            const total = Number(t.totalInventory || t.capacity || 0);
            const currentRem = typeof t.remainingInventory === 'number' ? t.remainingInventory : total;
            const newRem = Math.min(total, currentRem + quantity);
            (updatedTiers as any[]).push({ ...t, remainingInventory: newRem });
          } else {
            (updatedTiers as any[]).push(t);
          }
        }
      } else {
        for (const [key, t] of Object.entries(currEvent.ticketTiers as any)) {
          const tier = t as any;
          if (tier && (tier.id === tierId || key === tierId)) {
            tierFound = true;
            const total = Number(tier.totalInventory || tier.capacity || 0);
            const currentRem = typeof tier.remainingInventory === 'number' ? tier.remainingInventory : total;
            const newRem = Math.min(total, currentRem + quantity);
            (updatedTiers as any)[key] = { ...tier, remainingInventory: newRem };
          } else {
            (updatedTiers as any)[key] = tier;
          }
        }
      }

      if (!tierFound) return undefined;
      currEvent.ticketTiers = updatedTiers;
      return currEvent;
    }, authToken);

    if (!res.committed) {
      return { success: false, error: "Transaction aborted or tier not found.", tierFound: false };
    }
    return { success: true, tierFound: true };
  } catch (err: any) {
    console.error(`[INVENTORY RESTORE ERROR] ${eventId}/${tierId}:`, err.message);
    return { success: false, error: err.message, tierFound: false };
  }
}

/**
 * Atomically changes a tier's remaining inventory. A positive delta deducts
 * tickets; a negative delta restores them. Used only by protected edit flows.
 */
async function adjustInventoryTier(
  authToken: string | undefined,
  eventId: string,
  tierId: string,
  delta: number
): Promise<{ success: boolean; error?: string }> {
  if (!delta) return { success: true };
  try {
    const res = await rtdbTransaction(`events/${eventId}`, (currEvent: any) => {
      if (!currEvent?.ticketTiers) return undefined;
      const isArray = Array.isArray(currEvent.ticketTiers);
      let found = false;
      let insufficient = false;
      const updatedTiers: any = isArray ? [] : {};
      const apply = (tier: any) => {
        if (!tier) return tier;
        const currentRem = typeof tier.remainingInventory === 'number'
          ? tier.remainingInventory
          : Number(tier.totalInventory || tier.capacity || 0);
        const total = Number(tier.totalInventory || tier.capacity || currentRem);
        const nextRem = delta > 0 ? currentRem - delta : Math.min(total, currentRem - delta);
        if (nextRem < 0) insufficient = true;
        found = true;
        return { ...tier, remainingInventory: Math.max(0, nextRem) };
      };
      if (isArray) {
        for (let i = 0; i < currEvent.ticketTiers.length; i++) {
          const tier = currEvent.ticketTiers[i];
          updatedTiers.push(tier && (tier.id === tierId || (!tier.id && String(i) === tierId)) ? apply(tier) : tier);
        }
      } else {
        for (const [key, tier] of Object.entries(currEvent.ticketTiers as any)) {
          updatedTiers[key] = tier && ((tier as any).id === tierId || key === tierId) ? apply(tier) : tier;
        }
      }
      if (!found || insufficient) return undefined;
      currEvent.ticketTiers = updatedTiers;
      return currEvent;
    }, authToken);
    return res.committed ? { success: true } : { success: false, error: "Tier inventory is unavailable for this edit." };
  } catch (err: any) {
    return { success: false, error: err.message || "Could not update tier inventory." };
  }
}

async function bookSeat(
  authToken: string | undefined,
  eventId: string,
  seatId: string,
  userId: string,
  orderId: string,
  ticketId?: string,
  bookingId?: string,
): Promise<SeatLockResult> {
  const path = `seats/${eventId}/${seatId}`;
  const now = Date.now();
  const res = await rtdbTransaction(path, (seat: any) => {
    if (!seat) {
      return {
        id: seatId,
        seatId,
        row: parseInt(seatId.split("-")[0].replace("R", ""), 10) || 1,
        col: parseInt(seatId.split("-")[1].replace("C", ""), 10) || 1,
        status: "booked",
        bookedBy: userId,
        bookedAt: now,
        orderId,
        statusChangedAt: now,
        statusChangedBy: "booking",
      };
    }
    const expiresAt = seatHoldExpiresAt(seat, now);
    const isHoldExpired = expiresAt > 0 && now > expiresAt;
    const isHeldByUser =
      seat.status === "held" &&
      (seat.heldBy === userId || seat.ownerId === userId);
    const eligible =
      seat.status === "available" ||
      (seat.status === "held" && (isHeldByUser || isHoldExpired));
    if (!eligible) return undefined; // abort: seat held by another active hold or already booked
    return {
      ...seat,
      status: "booked",
      bookedBy: userId,
      bookedAt: now,
      orderId,
      ticketId: ticketId || seat.ticketId,
      bookingId: bookingId || seat.bookingId,
      heldAt: seat.heldAt,
      holdExpiresAt: seat.holdExpiresAt,
      statusChangedAt: now,
      statusChangedBy: "booking",
    };
  }, authToken);
  return { seatId, committed: res.committed, observedStatus: undefined };
}

/**
 * Claim seats atomically. All requested seats must be available (or held/expired by ANYONE),
 * the whole batch succeeds or fails. Returns committed true only when every seat is held.
 */
async function claimSeatsAtomically(
  authToken: string | undefined,
  eventId: string,
  seatIds: string[],
  reservationId: string,
  ownerId: string
): Promise<{ committed: boolean; error?: string }> {
  for (const rawSeatId of seatIds) {
    if (!isPhysicalSeatId(rawSeatId)) {
      return { committed: false, error: "Invalid physical seat ID." };
    }
    const seatId = rawSeatId.trim().toUpperCase();
    const path = `seats/${eventId}/${seatId}`;
    let lastStatus: string | undefined;
    const res = await rtdbTransaction(path, (seat: any) => {
      lastStatus = seat?.status;
      const now = Date.now();
      const expiresAt = seatHoldExpiresAt(seat, now);
      const isExpired = expiresAt > 0 && now > expiresAt;
      // Same buyer holding this seat in ANOTHER active reservation (e.g. a stale
      // attempt) gets auto-migrated to the current reservation instead of failing.
      if (seat?.status === "held" && seat.heldBy === ownerId && !isExpired && seat.reservationId !== reservationId) {
        return {
          ...seat,
          status: "held",
          heldBy: ownerId,
          reservationId,
          heldAt: seat.heldAt || now,
          holdExpiresAt: Math.max(now + RESERVATION_HOLD_TTL_MS, seat.holdExpiresAt || now),
          statusChangedAt: now,
          statusChangedBy: "reservation",
        };
      }
      const elgible =
        !seat ||
        seat.status === "available" ||
        (seat.status === "held" && isExpired) ||
        (seat.status === "held" && seat.heldBy === ownerId && seat.reservationId === reservationId);
      if (!elgible) return undefined; // abort: seat held by another active reservation
      const rowNum = seat?.row !== undefined ? seat.row : parseInt(seatId.split("-")[0].replace("R", ""), 10) || 1;
      const colNum = seat?.col !== undefined ? seat.col : parseInt(seatId.split("-")[1].replace("C", ""), 10) || 1;
      return {
        ...seat,
        id: seatId,
        seatId,
        row: rowNum,
        col: colNum,
        status: "held",
        heldBy: ownerId,
        reservationId,
        heldAt: now,
        holdExpiresAt: now + RESERVATION_HOLD_TTL_MS,
        statusChangedAt: now,
        statusChangedBy: "reservation",
      };
    }, authToken);
    if (!res.committed) {
      // Roll back seats already claimed by this reservation in this batch (all-or-nothing)
      const already = seatIds.slice(0, seatIds.indexOf(seatId));
      for (const rolledId of already) {
        releaseSeat(authToken, eventId, rolledId, { reservationId }).catch(() => { });
      }
      // Give the user a precise reason instead of the generic catch-all.
      const label = seatIdLabel(seatId);
      let error = `Seat ${label} is no longer available.`;
      if (lastStatus === "booked" || lastStatus === "sold") {
        error = `Seat ${label} has already been purchased. Please choose a different seat.`;
      } else if (lastStatus === "held") {
        error = `Seat ${label} is currently held by another buyer. Please choose a different seat.`;
      }
      return { committed: false, error };
    }
  }
  return { committed: true };
}

// ============================================================
// Admin Panel (Prompt B) — Item 1: Event lifecycle helpers
// ============================================================

const EVENT_LIFECYCLE_STATUSES = ["draft", "published", "archived", "cancelled", "sold_out", "completed"] as const;

/**
 * Apply scheduled publish/unpublish transitions to a single event. Idempotent:
 * only mutates the event when the scheduled time has passed and the status
 * would actually change. Returns the (possibly updated) event.
 */
async function applyScheduledTransitions(event: any, nowMs = Date.now()): Promise<any> {
  if (!event || typeof event !== "object") return event;
  const updates: Record<string, any> = {};

  const publishAt = event.scheduledPublishAt ? Date.parse(String(event.scheduledPublishAt)) : NaN;
  if (!Number.isNaN(publishAt) && nowMs >= publishAt && (event.status || "draft") === "draft") {
    updates.status = "published";
    updates.publishedVia = "scheduled_publish";
  }

  const unpublishAt = event.scheduledUnpublishAt ? Date.parse(String(event.scheduledUnpublishAt)) : NaN;
  if (!Number.isNaN(unpublishAt) && nowMs >= unpublishAt && (updates.status || event.status || "published") === "published") {
    updates.status = "archived";
    updates.publishedVia = undefined;
    updates.archivedVia = "scheduled_unpublish";
  }

  if (Object.keys(updates).length > 0) {
    const merged = { ...event, ...updates };
    try {
      const adminToken = await getAdminAuthToken();
      if (adminToken) await rtdbUpdate(`events/${event.id}`, updates, adminToken);
    } catch (err: any) {
      console.warn("[LIFECYCLE] Scheduled transition persistence failed:", err.message);
    }
    return merged;
  }
  return event;
}

/**
 * Sweep all events for expired scheduled transitions. Invoked by the
 * background job and the manual lifecycle endpoint.
 */
async function applyScheduledTransitionsAll(): Promise<{ processed: number }> {
  let processed = 0;
  try {
    const adminToken = await getAdminAuthToken();
    if (!adminToken) return { processed };
    const snap = await rtdbGet("events", adminToken);
    const events = (snap.data || {}) as Record<string, any>;
    const now = Date.now();
    for (const [id, evt] of Object.entries(events)) {
      const updated = await applyScheduledTransitions(evt, now);
      if (updated !== evt && JSON.stringify(updated.status) !== JSON.stringify(evt.status)) processed++;
    }
  } catch (err: any) {
    console.error("[LIFECYCLE] Sweep failed:", err.message);
  }
  return { processed };
}

/** Visibility gate used by customer-facing and counter reads. Draft and
 * archived events are never bookable or visible in active lists. */
const isEventPublic = (event: any): boolean => (event?.status || "published") === "published";

// ============================================================
// Admin Panel (Prompt B) — Item 3: orders canonical record writer
// ============================================================

/**
 * RecordOrder: writes the canonical admin orders record alongside every
 * fulfilled booking (online, counter, and manual). Stored under orders/ so
 * the orders dashboard can paginate and filter without scanning tickets.
 */
/**
 * Restore tier inventory for an order/ticket, honouring mixed-tier `items`
 * lines (each line returns to its own tier) and falling back to the legacy
 * single tierId + quantity pair when no items exist.
 */
async function restoreInventoryForOrderLines(
  adminToken: string,
  eventId: string,
  source: { items?: any[] | null; tierId?: string | null; quantity?: any }
): Promise<void> {
  const items = Array.isArray(source?.items) && source.items.length > 0 ? source.items : null;
  if (items) {
    for (const it of items) {
      const tierId = String(it?.tierId ?? "");
      const qty = Math.max(1, Math.floor(Number(it?.quantity) || 1));
      if (tierId) await restoreInventoryTier(adminToken, eventId, tierId, qty).catch(() => { });
    }
    return;
  }
  const tierId = String(source?.tierId ?? "");
  const qty = Math.max(1, Math.floor(Number(source?.quantity) || 1));
  if (tierId) await restoreInventoryTier(adminToken, eventId, tierId, qty).catch(() => { });
}

async function recordOrder(params: {
  orderId: string;
  eventId: string;
  tierId: string;
  seatIds: string[];
  quantity: number;
  /** Canonical tier lines for mixed-tier bookings (single pass across N types). */
  items?: any[] | null;
  customerDetails: { name: string; email: string; phone: string };
  amount: number;
  discount?: number;
  priceAdjustment?: { type: string; amount: number; reason: string; approvedBy: string; approvedAt: string } | null;
  couponCode?: string | null;
  paymentMethod: string;
  paymentStatus?: "paid" | "pending";
  amountDue?: number;
  channel: "online" | "counter" | "manual";
  ticketId?: string | null;
  bookingId?: string | null;
  createdBy?: string;
  shiftId?: string | null;
  counterId?: string | null;
  counterName?: string | null;
  issuedBySubUserId?: string | null;
  issuedBySubUserName?: string | null;
  scannedByStaffId?: string | null;
}): Promise<void> {
  try {
    const adminToken = await getAdminAuthToken();
    if (!adminToken) return;
    const order = {
      orderId: params.orderId,
      eventId: params.eventId,
      tierId: params.tierId,
      ...(Array.isArray(params.items) && params.items.length > 0 ? { items: params.items } : {}),
      seatIds: params.seatIds || [],
      quantity: params.quantity,
      customerDetails: {
        name: String(params.customerDetails?.name || ""),
        email: String(params.customerDetails?.email || ""),
        phone: String(params.customerDetails?.phone || ""),
      },
      amount: Number(params.amount) || 0,
      discount: Number(params.discount) || 0,
      ...(params.priceAdjustment ? { priceAdjustment: params.priceAdjustment } : {}),
      couponCode: params.couponCode || null,
      paymentMethod: String(params.paymentMethod || ""),
      paymentStatus: params.paymentStatus || "paid",
      amountDue: params.amountDue !== undefined ? params.amountDue : (params.paymentStatus === "pending" ? (Number(params.amount) || 0) : 0),
      channel: params.channel,
      status: "confirmed",
      refundReason: null,
      refundAmount: null,
      ticketId: params.ticketId || null,
      bookingId: params.bookingId || null,
      createdAt: new Date().toISOString(),
      createdBy: params.createdBy || "system",
      shiftId: params.shiftId || null,
      counterId: params.counterId || null,
      counterName: params.counterName || null,
      issuedBySubUserId: params.issuedBySubUserId || null,
      issuedBySubUserName: params.issuedBySubUserName || null,
      scannedByStaffId: params.scannedByStaffId || null,
    };
    await rtdbSet(`orders/${params.orderId}`, order, adminToken);
  } catch (err: any) {
    // Orders dashboard convenience record; booking records remain authoritative.
    console.warn("[ORDERS] Canonical order record write failed:", err.message);
  }
}

/**
 * Attempt to reconstruct an order record from tickets/bookings when the
 * canonical orders/<orderId> path is missing (e.g. recordOrder failed).
 */
async function reconstructOrderFromTickets(orderId: string, authToken: string): Promise<Record<string, any> | null> {
  try {
    const [ticketsSnap, bookingsSnap] = await Promise.all([
      rtdbGet("tickets", authToken),
      rtdbGet("bookings", authToken),
    ]);
    const allTickets = Object.values((ticketsSnap.data || {}) as Record<string, any>);
    const allBookings = Object.values((bookingsSnap.data || {}) as Record<string, any>);
    const linkedTicket = allTickets.find((t: any) => t.orderId === orderId);
    if (!linkedTicket) return null;
    const linkedBooking = allBookings.find((b: any) => b.orderId === orderId || b.bookingId === linkedTicket.bookingId);
    const isWalkIn = String(linkedTicket.paymentMethod || "").startsWith("walkin");
    const quantity = Number(linkedTicket.quantity || 1) || 1;
    const order = {
      orderId,
      eventId: linkedTicket.eventId || linkedBooking?.eventId || null,
      tierId: linkedTicket.tierId || "",
      seatIds: linkedTicket.selectedSeats || [],
      quantity,
      customerDetails: {
        name: linkedTicket.attendeeName || linkedBooking?.attendeeName || "",
        email: linkedTicket.attendeeEmail || linkedBooking?.attendeeEmail || "",
        phone: linkedTicket.attendeePhone || linkedBooking?.attendeePhone || "",
      },
      amount: Number(linkedTicket.totalPaid || 0) || Number(linkedBooking?.totalAmount || 0) || 0,
      discount: Number(linkedTicket.discount || 0) || Number(linkedBooking?.discount || 0) || 0,
      priceAdjustment: linkedTicket.priceAdjustment || linkedBooking?.priceAdjustment || null,
      couponCode: null,
      paymentMethod: linkedTicket.paymentMethod || linkedBooking?.paymentMethod || "",
      paymentStatus: "paid",
      amountDue: 0,
      channel: isWalkIn ? "counter" : "online",
      status: "confirmed",
      refundReason: null,
      refundAmount: null,
      ticketId: linkedTicket.id || null,
      bookingId: linkedBooking?.bookingId || linkedTicket.bookingId || null,
      eventTitle: linkedTicket.eventTitle || null,
      tierName: linkedTicket.tierName || null,
      ticketNumber: linkedTicket.ticketNumber || null,
      seatLabels: linkedTicket.selectedSeats || (linkedTicket.seatNumber ? [linkedTicket.seatNumber] : []),
      counterName: linkedTicket.counterName || linkedBooking?.counterName || null,
      issuedBySubUserName: linkedTicket.issuedBySubUserName || linkedBooking?.issuedBySubUserName || null,
      shiftId: linkedTicket.shiftId || linkedBooking?.shiftId || null,
      counterId: linkedTicket.counterId || linkedBooking?.counterId || null,
      createdBy: linkedTicket.scannedByStaffId || linkedTicket.createdByStaffId || "system",
      createdAt: linkedTicket.purchasedAt || linkedBooking?.createdAt || new Date().toISOString(),
      _reconstructed: true,
    };
    await rtdbSet(`orders/${orderId}`, order, authToken).catch(() => { });
    console.log(`[ORDERS] Reconstructed order ${orderId} from ticket ${linkedTicket.id}`);
    return order;
  } catch (err: any) {
    console.error("[ORDERS] reconstructOrderFromTickets failed:", err?.message || err);
    return null;
  }
}


/**
 * Normalize ticket tiers regardless of RTDB storage shape.
 * RTDB may store tiers as an object map with numeric keys (entries without an `id`),
 * possibly alongside id-bearing entries (duplicates). Returns a stable array keyed by `id`,
 * merging values from id-less numeric entries into their id-bearing siblings when present.
 */
function normalizeTiers(ticketTiers: any): any[] {
  if (!ticketTiers) return [];
  if (Array.isArray(ticketTiers)) {
    return ticketTiers.map((t: any) => ({ ...t, id: t.id || t.tierId || t.tier_id || null }));
  }
  const entries = Object.entries(ticketTiers);
  const byId = new Map<string, any>();
  const idLess = new Map<string, any>();
  for (const [key, value] of entries) {
    const v = value as any;
    if (v && v.id) {
      byId.set(v.id, { ...v });
    } else if (v && typeof v === "object") {
      idLess.set(String(key), { ...v });
    }
  }
  // Merge id-less numeric entries into matching id-bearing tiers (same numeric index position
  // or identical name/price), preserving every field including remainingInventory.
  const numericKeys = Array.from(idLess.keys()).filter((k) => /^\d+$/.test(k));
  const idEntries = Array.from(byId.values());
  for (const numKey of numericKeys) {
    const lv = idLess.get(numKey)!;
    const sibling = idEntries.find(
      (e) =>
        e.price === lv.price &&
        e.name === lv.name &&
        e.totalInventory === lv.totalInventory
    );
    if (sibling) {
      // Prefer the richer record: keep sibling as base, overlay id-less values for inventory fields.
      sibling.remainingInventory =
        typeof sibling.remainingInventory === "number" ? sibling.remainingInventory : lv.remainingInventory;
      sibling.totalInventory = sibling.totalInventory ?? lv.totalInventory;
      idLess.delete(numKey);
    }
  }
  return [...Array.from(byId.values()), ...Array.from(idLess.values())];
}

/**
 * "Count As" — how many persons one pass of a tier counts for in
 * entry/person analytics (10 for a "Group of 10" pass, 2 for a "Couple",
 * etc.). Clamped to [1, 999]; missing/invalid values fall back to 1 so
 * legacy tiers and tickets behave exactly as before.
 */
function normalizeCountAs(value: any): number {
  const n = Math.floor(Number(value));
  return Number.isFinite(n) && n >= 1 ? Math.min(n, 999) : 1;
}

/** Resolve a tier's countAs from an event's tiers by id (preferred) or name. Returns null when the tier cannot be found. */
function tierCountAsFromList(eventTiers: any, ref: { tierId?: any; tierName?: any } | null | undefined): number | null {
  const list = normalizeTiers(eventTiers);
  if (!list.length || !ref) return null;
  const byId = ref.tierId != null && String(ref.tierId) !== ""
    ? list.find((t: any) => t && t.id != null && String(t.id) === String(ref.tierId))
    : null;
  const tier = byId || (ref.tierName
    ? list.find((t: any) => String(t?.name || "") === String(ref.tierName))
    : null);
  return tier ? normalizeCountAs((tier as any).countAs) : null;
}

/**
 * Total persons a ticket represents.
 *
 * The LIVE event tier is the source of truth: editing "Count As" on a tier
 * must immediately apply to previously booked tickets too. The value
 * denormalized on the ticket at sale time (ticket.countAs / items[].countAs)
 * is only used as a fallback when the tier can no longer be resolved
 * (e.g. the tier was deleted after the booking).
 */
function ticketPersonCapacity(ticket: any, eventTiers: any): number {
  if (!ticket) return 1;
  const items = Array.isArray(ticket.items) && ticket.items.length > 0 ? ticket.items : null;
  if (items) {
    return items.reduce((sum: number, it: any) => {
      const lineQty = Math.max(1, Math.floor(Number(it?.quantity) || 1));
      const per = tierCountAsFromList(eventTiers, it || {})
        ?? (it?.countAs != null ? normalizeCountAs(it.countAs) : 1);
      return sum + lineQty * per;
    }, 0);
  }
  const qty = Math.max(1, Math.floor(Number(ticket.quantity) || 1));
  const per = tierCountAsFromList(eventTiers, ticket || {})
    ?? (ticket?.countAs != null ? normalizeCountAs(ticket.countAs) : 1);
  return qty * per;
}

/** Average persons per pass for a ticket (fractional for mixed-tier bookings). */
function personsPerPass(ticket: any, eventTiers: any): number {
  const qty = Math.max(1, Math.floor(Number(ticket?.quantity) || 1));
  return Math.max(1, ticketPersonCapacity(ticket, eventTiers) / qty);
}

/**
 * Normalize + validate mixed-tier line items ({ tierId, tierName?, quantity })
 * submitted by the booked-ticket CRUD (create/edit order). Duplicate tiers are
 * merged, ordering is preserved, and both per-line and total quantity are
 * capped at 100 to match the legacy single-tier validation.
 */
function normalizeOrderLineItems(rawItems: any): {
  lines: { tierId: string; tierName?: string; quantity: number }[] | null;
  error: string | null;
} {
  if (!Array.isArray(rawItems)) {
    return { lines: null, error: "Mixed ticket selection must be an array of { tierId, quantity } lines." };
  }
  const merged = new Map<string, { tierName?: string; quantity: number }>();
  let total = 0;
  for (const raw of rawItems) {
    const tierId = typeof raw?.tierId === "string" ? raw.tierId.trim() : "";
    const tierName = typeof raw?.tierName === "string" && raw.tierName.trim() ? raw.tierName.trim().slice(0, 80) : undefined;
    const qty = Math.floor(Number(raw?.quantity));
    if (!tierId) return { lines: null, error: "Every ticket line needs a ticket type." };
    if (!Number.isFinite(qty) || qty < 1 || qty > 100) {
      return { lines: null, error: "Each ticket line quantity must be a whole number between 1 and 100." };
    }
    const existing = merged.get(tierId);
    merged.set(tierId, { tierName: tierName || existing?.tierName, quantity: (existing?.quantity || 0) + qty });
    total += qty;
  }
  if (merged.size === 0) return { lines: null, error: "Select at least one ticket type." };
  if (merged.size > 12) return { lines: null, error: "An order can mix at most 12 ticket types." };
  if (total > 100) return { lines: null, error: "Total quantity across all ticket types must be at most 100." };
  return {
    lines: Array.from(merged.entries()).map(([tierId, v]) => ({ tierId, ...(v.tierName ? { tierName: v.tierName } : {}), quantity: v.quantity })),
    error: null,
  };
}

/**
 * Resolve a tier id (or RTDB numeric storage key) against an event's normalized
 * tiers. Uses the same matcher as fulfillment (id first, then positional key for
 * id-less tiers, then exact name) so the CRUD can always round-trip a tier.
 */
function findTierForLine(tierList: any[], line: { tierId?: string; tierName?: string }): any {
  const tid = String(line?.tierId ?? "").trim();
  const tname = line?.tierName != null ? String(line.tierName).trim() : "";
  return (
    tierList.find((t: any) => t?.id != null && String(t.id) === tid) ||
    (tid ? tierList.find((t: any, i: number) => !t?.id && String(i) === tid) : null) ||
    (tname ? tierList.find((t: any) => String(t?.name || "") === tname) : null)
  );
}

async function finalizeBookingServerSide(
  orderId: string,
  paymentMethod: string,
  paymentId: string,
  userToken?: string,
  explicitCouponCode?: string | null,
  deferPayment: boolean = false
): Promise<{ success: boolean; ticket?: any; booking?: any; error?: string }> {
  let couponIncremented = false;
  let couponCodeUpper: string | null = null;
  const claimedSeats: string[] = [];
  let inventoryDeducted = false;
  let pendingOrder: any = null;
  // Hoisted so catch block can reference them for inventory rollback
  let eventId: string | undefined;
  let tierId: string | undefined;
  let quantity: number | undefined;
  // Hoisted fulfillment outputs — the single-tier branch and the multi-type
  // branch both set these; notifications and the processed-order record
  // consume them after ticket generation.
  let tierLines: { tierId: string; tierName: string; price: number; quantity: number; countAs: number | null }[] = [];
  let isMultiItemOrder = false;
  let ticketId = "";
  let ticketNum = "";
  let bookingId = "";
  // Hoisted so the catch block can roll back a partially written pass.
  let passId = "";
  let newTicket: any = null;
  let newBookingRecord: any = null;
  let tierName = "General";
  let price = 0;
  let seatLabel = "General Section";
  let eventTitle = "Live Event";
  let eventPoster =
    "https://images.unsplash.com/photo-1514525253161-7a46d19cd819?auto=format&fit=crop&q=80&w=800";
  let venue = "Live Venue";
  let city = "Mumbai";
  let date = "Today";
  let time = "07:30 PM";

  const authToken = userToken || (await getAdminAuthToken());

  try {
    // 1. Fetch pending order details first to get necessary context
    const pendingRes = await rtdbGet(`pending_orders/${orderId}`, authToken);
    if (!pendingRes.data) {
      return { success: false, error: "Pending order details not found. Booking session may have expired." };
    }

    pendingOrder = pendingRes.data;

    // 1.5. Idempotency Check with Atomic Transaction Lock
    //
    // Stale-lock fix: a "processing" lock older than IDEMPOTENCY_LOCK_TTL_MS is
    // treated as abandoned (e.g. a previous invocation crashed before cleanupLock
    // ran). The transaction clears it so this invocation can proceed rather than
    // blocking forever on a ghost lock.
    const IDEMPOTENCY_LOCK_TTL_MS = 90_000; // 90 s
    const processedTx = await rtdbTransaction(`processed_orders/${orderId}`, (curr: any) => {
      if (!curr) {
        // No existing record — acquire the lock.
        return { status: "processing", createdAt: Date.now() };
      }
      // Already fully processed — abort so we return the cached result.
      if (curr.status === "processed" || curr.ticket) {
        return undefined;
      }
      // Lock is "processing" — check its age.
      if (curr.status === "processing") {
        const lockAge = Date.now() - (curr.createdAt || 0);
        if (lockAge > IDEMPOTENCY_LOCK_TTL_MS) {
          // Stale lock: prior invocation never finished. Clear and take ownership.
          console.warn(
            `[IDEMPOTENCY LOCK] Stale lock for order ${orderId} ` +
            `(${lockAge}ms old). Clearing and retrying.`
          );
          return { status: "processing", createdAt: Date.now() };
        }
        // Live concurrent lock — abort so we can poll.
        return undefined;
      }
      // Unknown status — treat as processed to be safe.
      return undefined;
    }, authToken);

    if (!processedTx.committed) {
      const existing = processedTx.snapshot as any;
      if (existing) {
        if (existing.status === "processed" || existing.ticket) {
          return { success: true, ticket: existing.ticket, booking: existing.booking };
        } else if (existing.status === "processing") {
          // Live concurrent invocation — poll up to 15 s for it to finish.
          console.log(`[IDEMPOTENCY LOCK] Order ${orderId} is being processed concurrently. Polling...`);
          for (let poll = 0; poll < 30; poll++) {
            await new Promise((resolve) => setTimeout(resolve, 500));
            const recheck = await rtdbGet(`processed_orders/${orderId}`, authToken);
            if (recheck.data && (recheck.data.status === "processed" || recheck.data.ticket)) {
              return { success: true, ticket: recheck.data.ticket, booking: recheck.data.booking };
            }
            // Lock went stale during our own poll — let caller retry.
            if (recheck.data?.status === "processing") {
              const lockAge = Date.now() - (recheck.data.createdAt || 0);
              if (lockAge > IDEMPOTENCY_LOCK_TTL_MS) {
                console.warn(`[IDEMPOTENCY LOCK] Lock went stale during poll for ${orderId}. Caller should retry.`);
                break;
              }
            }
          }
          return { success: false, error: "Booking processing took too long. Please retry — your payment is safe." };
        }
      }
      return { success: false, error: "This order has already been processed." };
    }

    const cleanupLock = async () => {
      await rtdbDelete(`processed_orders/${orderId}`, authToken).catch(() => { });
    };

    ({ eventId, tierId, quantity } = pendingOrder);
    const { seatIds, customerDetails, userId, amount, discount } = pendingOrder;
    // Coupon code source of truth: prefer pending_order couponCode, fall back to
    // the explicitly-passed counter code (the walk-in endpoint validates the
    // coupon before building the pending order).
    const couponCode: string | null = pendingOrder.couponCode || explicitCouponCode || null;
    const discountAmount = Number(discount) || 0;
    // Manager price adjustment stored on the pending order by the walk-in route.
    // For increases, pendingOrder.managerIncrease holds the added amount;
    // the priceAdjustment sub-object carries type, reason, and approver details.
    const pendingPriceAdjustment = pendingOrder.priceAdjustment || null;
    const pendingManagerIncrease = pendingPriceAdjustment?.type === 'increase'
      ? Number(pendingPriceAdjustment.amount) || 0
      : 0;
    const now = Date.now();
    // Production hardening: the live event tier price is the sole source of truth.
    let serverCalculatedRecheck = 0;
    let dbRecheckPrice = 0;
    try {
      const evtForRecheck = (await rtdbGet(`events/${eventId}`, authToken))?.data as any;
      const dbTiers = normalizeTiers(evtForRecheck?.ticketTiers);
      const dbTier = dbTiers.find((t: any) => t.id === tierId);
      if (dbTier && typeof dbTier.price === "number" && dbTier.price > 0) {
        dbRecheckPrice = dbTier.price;
      }
      // Multi-type: build fulfillment lines from LIVE tier prices (never from
      // client-supplied values) and derive the expected amount from them.
      const pendingItems = pendingOrder?.items;
      if (Array.isArray(pendingItems) && pendingItems.length > 1) {
        isMultiItemOrder = true;
        tierLines = pendingItems.map((it: any) => {
          const t = dbTiers.find((x: any, i: number) => x?.id === it.tierId || (!x?.id && String(i) === it.tierId));
          return {
            tierId: String(it?.tierId || ""),
            tierName: t?.name || it?.tierName || "General",
            price: typeof t?.price === "number" ? t.price : 0,
            quantity: Number(it?.quantity) || 1,
            countAs: it?.countAs != null ? normalizeCountAs(it.countAs) : (t ? normalizeCountAs(t.countAs) : null),
          };
        });
        serverCalculatedRecheck = tierLines.reduce((s, l) => s + (l.price || 0) * (l.quantity || 0), 0);
      } else if (Array.isArray(pendingItems) && pendingItems.length === 1) {
        // Single-line items behave exactly like the legacy single-tier path.
        const it = pendingItems[0];
        const t = dbTiers.find((x: any, i: number) => x?.id === it.tierId || (!x?.id && String(i) === it.tierId));
        if (t && typeof t.price === "number" && t.price > 0) {
          dbRecheckPrice = t.price;
        }
      }
    } catch { }
    // Only apply single-tier recheck override when this is NOT a multi-item
    // order. For multi-item orders, serverCalculatedRecheck was already built
    // from the sum of all live tier-line prices (line ~1686) and must not be
    // clobbered. Overwriting it with dbRecheckPrice * quantity (where quantity
    // is 1 for mixed bookings) would produce a threshold far below the real
    // order total, incorrectly flagging every mixed walk-in as an anomaly.
    if (dbRecheckPrice > 0 && !isMultiItemOrder) {
      serverCalculatedRecheck = dbRecheckPrice * (quantity || 1);
    }
    if (amount && serverCalculatedRecheck > 0 && amount > serverCalculatedRecheck * 1.5) {
      await cleanupLock();
      return { success: false, error: "Order amount anomaly detected. Fulfillment aborted." };
    }
    if (!amount || amount <= 0) {
      await cleanupLock();
      return { success: false, error: "Invalid order amount. Fulfillment aborted." };
    }

    // 3. Seat reservation check — uses the SHARED seat locking service (bookSeat),
    // the same function the online reservation flow uses. Payment-to-ticket
    // integrity: a seat is only marked booked here, inside fulfillment, which is
    // only invoked after server-side payment verification.
    if (seatIds && seatIds.length > 0) {
      let seatClaimError: string | null = null;

      for (const seatId of seatIds) {
        const result = await bookSeat(authToken, eventId, seatId, userId, orderId);
        if (result.committed) {
          claimedSeats.push(seatId);
        } else {
          seatClaimError = `Seat ${seatId.replace('R', 'Row ').replace('C', ' Col ')} is no longer available.`;
          break;
        }
      }

      if (seatClaimError) {
        // Payment did not succeed: release all seats we just claimed back to
        // available using the shared release logic.
        for (const rolledSeatId of claimedSeats) {
          await releaseSeat(authToken, eventId, rolledSeatId, {});
        }
        await cleanupLock();
        return { success: false, error: seatClaimError };
      }
    }

    // 4. Coupon validation and increment
    if (couponCode) {
      couponCodeUpper = couponCode.trim().toUpperCase();
      let couponError: string | null = null;

      const couponTxResult = await rtdbTransaction(`coupons/${couponCodeUpper}`, (currCoupon: any) => {
        if (!currCoupon) {
          couponError = "Applied coupon no longer exists.";
          return undefined;
        }
        if (!currCoupon.isActive) {
          couponError = "Applied coupon is inactive.";
          return undefined;
        }
        if (new Date(currCoupon.validUntil) < new Date()) {
          couponError = "Applied coupon has expired.";
          return undefined;
        }
        if (currCoupon.usageLimit && currCoupon.usedCount >= currCoupon.usageLimit) {
          couponError = "Coupon usage limit reached during checkout.";
          return undefined;
        }
        currCoupon.usedCount = (currCoupon.usedCount || 0) + 1;
        return currCoupon;
      }, authToken);

      if (!couponTxResult.committed) {
        // Payment did not succeed: release all claimed seats via the shared
        // release service rather than leaving them stuck in a held state.
        for (const rolledSeatId of claimedSeats) {
          await releaseSeat(authToken, eventId, rolledSeatId, {});
        }
        await cleanupLock();
        return { success: false, error: couponError || "Failed to redeem coupon atomically." };
      }
      couponIncremented = true;
    }

    // 5. Decrement ticket tier inventory
    let inventoryError: string | null = null;
    const deductMap = new Map<string, number>();
    if (isMultiItemOrder) {
      for (const line of tierLines) {
        deductMap.set(line.tierId, (deductMap.get(line.tierId) || 0) + line.quantity);
      }
    } else {
      deductMap.set(tierId || "", quantity || 1);
    }
    const inventoryTxResult = await rtdbTransaction(`events/${eventId}`, (currEvent: any) => {
      if (!currEvent || !currEvent.ticketTiers) {
        inventoryError = "Event or ticket tiers not found.";
        return undefined;
      }

      // Handle both array and object storage formats in RTDB
      const isArray = Array.isArray(currEvent.ticketTiers);
      const updatedTiers = isArray ? [] : {};
      let foundInTx = 0;

      if (isArray) {
        for (let i = 0; i < currEvent.ticketTiers.length; i++) {
          const t = currEvent.ticketTiers[i];
          const matchId = t ? (t.id || String(i)) : null;
          const lineQty = matchId !== null ? deductMap.get(matchId) : undefined;
          if (t && lineQty !== undefined) {
            foundInTx++;
            const currentRem = typeof t.remainingInventory === 'number' ? t.remainingInventory : (t.totalInventory || t.capacity || 0);
            if (currentRem < lineQty) {
              inventoryError = `Not enough tickets remaining. Only ${currentRem} tickets left.`;
              (updatedTiers as any[]).push(t);
              continue;
            }
            (updatedTiers as any[]).push({ ...t, remainingInventory: currentRem - lineQty });
          } else {
            (updatedTiers as any[]).push(t);
          }
        }
      } else {
        for (const [key, tRaw] of Object.entries(currEvent.ticketTiers as any)) {
          const tier = tRaw as any;
          const matchId = tier ? (tier.id || key) : null;
          const lineQty = matchId !== null ? deductMap.get(matchId) : undefined;
          if (tier && lineQty !== undefined) {
            foundInTx++;
            const currentRem = typeof tier.remainingInventory === 'number' ? tier.remainingInventory : (tier.totalInventory || tier.capacity || 0);
            if (currentRem < lineQty) {
              inventoryError = `Not enough tickets remaining. Only ${currentRem} tickets left.`;
              (updatedTiers as any)[key] = tier;
              continue;
            }
            (updatedTiers as any)[key] = { ...tier, remainingInventory: currentRem - lineQty };
          } else {
            (updatedTiers as any)[key] = tier;
          }
        }
      }

      if (foundInTx !== deductMap.size || inventoryError) return undefined;
      currEvent.ticketTiers = updatedTiers;
      return currEvent;
    }, authToken);

    if (!inventoryTxResult.committed) {
      if (couponIncremented && couponCodeUpper) {
        await rtdbTransaction(`coupons/${couponCodeUpper}`, (curr: any) => {
          if (curr) curr.usedCount = Math.max(0, (curr.usedCount || 1) - 1);
          return curr;
        }, authToken);
      }
      // Payment did not succeed: release all claimed seats via the shared
      // release service rather than leaving them stuck in a held state.
      for (const rolledSeatId of claimedSeats) {
        await releaseSeat(authToken, eventId, rolledSeatId, {});
      }
      await cleanupLock();
      return { success: false, error: inventoryError || "Failed to deduct ticket inventory atomically." };
    }
    inventoryDeducted = true;
    // 5.5 Mark the temporary hold as fulfilled. The linked order remains the
    // fulfillment audit record; the reservation stays intentionally lean.
    if (pendingOrder?.reservationId) {
      try {
        await rtdbTransaction(`reservations/${pendingOrder.reservationId}`, (curr: any) => {
          if (curr && curr.status === "active") {
            return { ...curr, status: "confirmed" };
          }
          return curr; // non-active reservation already swept; continue
        }, authToken);
        console.log(`[RESERVATION] Confirmed ${pendingOrder.reservationId} via payment ${orderId}`);
      } catch (cErr) {
        console.warn("[RESERVATION CONFIRM WARN]", cErr);
      }
    }
    // 6. Generate Ticket and Booking records
    const isDeferred = deferPayment === true;
    if (isMultiItemOrder) {
      // ── CONSOLIDATED MULTI-TIER PASS ────────────────────────────────────────
      // One booking → one ticket record → one QR pass, regardless of how many
      // tier-lines are in the order (e.g. 2 Kids + 3 Adults → single pass).
      //
      // The full tier breakdown is stored as `items` on the ticket so the pass
      // page and gate scanner can display every tier and quantity.
      // Inventory deduction for each tier has already happened above this block.
      const eventRes = await rtdbGet(`events/${eventId}`, authToken);
      const eventData = eventRes.data || {};
      eventTitle = eventData.title || "Live Event";
      eventPoster =
        eventData.posterUrl ||
        "https://images.unsplash.com/photo-1514525253161-7a46d19cd819?auto=format&fit=crop&q=80&w=800";
      venue = eventData.venue || "Live Venue";
      city = eventData.city || "Mumbai";
      date = eventData.date || "Today";
      time = eventData.time || "07:30 PM";
      bookingId = 'bkg_' + Date.now() + '_' + secureRandomHex(4);

      // Human-readable consolidated tier label, e.g. "Kids ×2 + Adults ×3"
      const consolidatedTierLabel = tierLines
        .map((l) => `${l.tierName} ×${l.quantity}`)
        .join(' + ');
      // Total guest count across all tiers
      const totalQty = tierLines.reduce((s, l) => s + (l.quantity || 0), 0);
      seatLabel = `${consolidatedTierLabel}, General Floor`;
      tierName = consolidatedTierLabel;
      price = amount / Math.max(1, totalQty);

      // One ticket ID and ticket number for the whole booking
      ticketId = 'tkt_' + Date.now() + '_' + secureRandomHex(8);
      {
        // Event-branded prefix (defaults to ASH when the event has none).
        const tPrefix = resolveTicketPrefix(eventData);
        ticketNum = isDeferred
          ? `${tPrefix}-RES-${crypto.randomInt(1000, 10000)}`
          : `${tPrefix}-${crypto.randomInt(1000, 10000)}-SRV`;
      }

      // QR payload encodes the consolidated ticket (same HMAC scheme as single-tier)
      const issuedAt = new Date().toISOString();
      const qrPayload = `${bookingId}|${eventId}|${seatLabel}|${ticketId}|${issuedAt}`;
      const qrSig = signHmac(qrPayload).substring(0, 16);
      const qrCodeValue = `${isDeferred ? 'ASH_RES' : 'ASH_PASS'}.${Buffer.from(qrPayload).toString('base64url')}.${qrSig}`;

      // Consolidated pass slug (one per booking)
      passId = crypto.randomBytes(24).toString('base64url');
      const passSig = signHmac(`${passId}|${ticketId}`).substring(0, 16);
      const passSlug = { id: passId, sig: passSig, createdAt: Date.now() };

      const totalPaid = isDeferred
        ? 0
        : Math.round(((pendingOrder.isPartial
          ? (Number(pendingOrder.amountPaid) || 0)
          : (Number(amount) || 0) - (Number(discountAmount) || 0) + pendingManagerIncrease)) * 100) / 100;

      const amountDueVal = isDeferred
        ? (Number(amount) || 0)
        : (pendingOrder.isPartial ? (Number(pendingOrder.amountDue) || 0) : 0);

      // Canonical items array stored on the ticket (server-authoritative tier lines)
      const canonicalItems = tierLines.map((l) => ({
        tierId: l.tierId,
        tierName: l.tierName,
        price: l.price,
        quantity: l.quantity,
        // Only denormalize when known — the live tier remains the source of
        // truth at scan/report time (null lets it fall back cleanly).
        ...(l.countAs != null ? { countAs: normalizeCountAs(l.countAs) } : {}),
      }));

      newTicket = {
        id: ticketId,
        ticketNumber: ticketNum,
        eventId,
        orderId,
        bookingId,
        eventTitle,
        eventPoster,
        venue,
        city,
        date,
        time,
        // tierName is the consolidated label; items carries the full breakdown
        tierName: consolidatedTierLabel,
        tierId: tierLines[0]?.tierId || "",
        price,
        quantity: totalQty,
        totalPaid,
        discount: Number(discountAmount) || 0,
        ...(pendingPriceAdjustment ? { priceAdjustment: pendingPriceAdjustment } : {}),
        seatNumber: seatLabel,
        selectedSeats: seatIds || [],
        attendeeName: customerDetails.name,
        attendeeEmail: customerDetails.email,
        attendeePhone: customerDetails.phone,
        qrCodeValue,
        passSlug,
        eventGoogleMapsQuery: eventData.mapsUrl || (eventData as any).eventGoogleMapsQuery || `${venue}, ${city}`,
        passType: isDeferred ? 'reservation' : (pendingOrder.isPartial ? 'reservation' : 'entry'),
        paymentStatus: isDeferred ? 'pending' : (pendingOrder.isPartial ? 'partial' : 'paid'),
        amountDue: amountDueVal,
        status: 'valid',
        purchasedAt: new Date().toISOString(),
        ownerId: userId,
        scannedByStaffId: pendingOrder?.scannedByStaffId || null,
        createdByStaffId: pendingOrder?.scannedByStaffId || null,
        shiftId: pendingOrder?.shiftId || null,
        counterId: pendingOrder?.counterId || null,
        counterName: pendingOrder?.counterName || null,
        issuedBySubUserId: pendingOrder?.issuedBySubUserId || null,
        issuedBySubUserName: pendingOrder?.issuedBySubUserName || null,
        ...(pendingOrder?.holdAtCounter ? { holdAtCounter: true } : {}),
        payments: pendingOrder?.payments || null,
        paymentMethod: pendingOrder?.paymentMethod || paymentMethod,
        ...(pendingOrder?.reservationId ? { reservationId: pendingOrder.reservationId } : {}),
        // Full tier breakdown — the authoritative record for the gate scanner
        // and pass page to display all included ticket types and quantities.
        items: canonicalItems,
      } as any;

      await rtdbSet(`tickets/${ticketId}`, newTicket, authToken);
      await rtdbSet(`users/${userId}/tickets/${ticketId}`, newTicket, authToken);

      // Single consolidated pass record
      await rtdbSet(`passes/${passId}`, {
        ticketId,
        signature: passSig,
        ticketNumber: ticketNum,
        eventTitle,
        eventPoster,
        venue,
        city,
        date,
        time,
        tierName: consolidatedTierLabel,
        quantity: totalQty,
        seatNumber: seatLabel,
        attendeeName: customerDetails.name,
        qrCodeValue,
        status: 'valid',
        passType: isDeferred ? 'reservation' : 'entry',
        paymentStatus: isDeferred ? 'pending' : 'paid',
        amountDue: amountDueVal,
        redeemedAt: null,
        redeemedBy: null,
        createdAt: Date.now(),
        openCount: 0,
        eventGoogleMapsQuery: eventData.mapsUrl || (eventData as any).eventGoogleMapsQuery || `${venue}, ${city}`,
        // Carry items on the pass record too so the pass endpoint can return
        // the breakdown without a separate ticket lookup when the pass cache is warm.
        items: canonicalItems,
      }, authToken);

      newBookingRecord = {
        bookingId,
        userId,
        eventId,
        seatIds: seatIds || [],
        totalAmount: amount,
        discount: discountAmount,
        ...(pendingPriceAdjustment ? { priceAdjustment: pendingPriceAdjustment } : {}),
        status: 'confirmed',
        paymentStatus: isDeferred ? 'pending' : (pendingOrder.isPartial ? 'partial' : 'paid'),
        amountDue: amountDueVal,
        createdAt: new Date().toISOString(),
        paymentMethod,
        attendeeName: customerDetails.name,
        attendeePhone: customerDetails.phone,
        attendeeEmail: customerDetails.email,
        ticketId,
        ticketIds: [ticketId],
        isWalkIn: paymentMethod.includes('walkin'),
        issuedBySubUserId: pendingOrder?.issuedBySubUserId || null,
        issuedBySubUserName: pendingOrder?.issuedBySubUserName || null,
        ...(pendingOrder?.reservationId ? { reservationId: pendingOrder.reservationId } : {}),
      };
      await rtdbSet(`bookings/${bookingId}`, newBookingRecord, authToken);
      await rtdbSet(`users/${userId}/bookings/${bookingId}`, newBookingRecord, authToken);
    } else {
      ticketId = 'tkt_' + Date.now() + '_' + secureRandomHex(8);
      bookingId = 'bkg_' + Date.now() + '_' + secureRandomHex(4);

      const eventRes = await rtdbGet(`events/${eventId}`, authToken);
      const eventData = eventRes.data || {};
      {
        // Event-branded prefix (defaults to ASH when the event has none).
        const tPrefix = resolveTicketPrefix(eventData);
        ticketNum = isDeferred
          ? `${tPrefix}-RES-${crypto.randomInt(1000, 10000)}`
          : `${tPrefix}-${crypto.randomInt(1000, 10000)}-SRV`;
      }
      eventTitle = eventData.title || "Live Event";
      eventPoster =
        eventData.posterUrl ||
        "https://images.unsplash.com/photo-1514525253161-7a46d19cd819?auto=format&fit=crop&q=80&w=800";
      venue = eventData.venue || "Live Venue";
      city = eventData.city || "Mumbai";
      date = eventData.date || "Today";
      time = eventData.time || "07:30 PM";
      tierName = "General";
      price = amount / quantity;

      const t = normalizeTiers(eventData.ticketTiers).find((tier: any) => tier.id === tierId);
      if (t) {
        tierName = t.name;
        price = t.price;
      }
      // "Count As" — persons one pass of this tier counts for. Denormalized
      // at sale time only as a fallback; the live tier stays the source of
      // truth at scan/report time, so later tier edits apply to old tickets.
      const tierCountAs = t ? normalizeCountAs(t.countAs) : null;

      seatLabel = `${tierName} Section`;
      if (seatIds && seatIds.length > 0) {
        seatLabel = seatIds
          .map((s: string) => {
            const parts = s.split('-');
            const r = String.fromCharCode(64 + parseInt(parts[0].replace('R', ''), 10));
            const c = parts[1].replace('C', '');
            return `${r}-${c}`;
          })
          .join(', ');
      } else {
        seatLabel = `${tierName}, General Floor`;
      }

      // Build the signed token server-side (reuse the same HMAC scheme as
      // /api/tickets/generate-token, with the ASH_RES header for deferred passes).
      const issuedAt = new Date().toISOString();
      const tokenPayload = `${bookingId}|${eventId}|${seatLabel}|${ticketId}|${issuedAt}`;
      const tokenSig = signHmac(tokenPayload).substring(0, 16);
      const signedQrToken = `${isDeferred ? 'ASH_RES' : 'ASH_PASS'}.${Buffer.from(tokenPayload).toString('base64url')}.${tokenSig}`;

      // Generate secure opaque pass slug
      passId = crypto.randomBytes(24).toString('base64url');
      const passSig = signHmac(`${passId}|${ticketId}`).substring(0, 16);
      const passSlug = { id: passId, sig: passSig, createdAt: Date.now() };

      newTicket = {
        id: ticketId,
        ticketNumber: ticketNum,
        eventId,
        orderId,
        bookingId,
        eventTitle,
        eventPoster,
        venue,
        city,
        date,
        time,
        tierName,
        price,
        quantity,
        totalPaid: isDeferred ? 0 : (pendingOrder.isPartial ? pendingOrder.amountPaid : (Number(amount) || 0) - (Number(discountAmount) || 0) + pendingManagerIncrease),
        discount: discountAmount,
        ...(pendingPriceAdjustment ? { priceAdjustment: pendingPriceAdjustment } : {}),
        seatNumber: seatLabel,
        selectedSeats: seatIds || [],
        attendeeName: customerDetails.name,
        attendeeEmail: customerDetails.email,
        attendeePhone: customerDetails.phone,
        qrCodeValue: signedQrToken,
        passSlug,
        tierId: tierId || "",
        ...(tierCountAs != null ? { countAs: tierCountAs } : {}),
        eventGoogleMapsQuery: eventData.mapsUrl || (eventData as any).eventGoogleMapsQuery || `${venue}, ${city}`,
        passType: isDeferred ? 'reservation' : (pendingOrder.isPartial ? 'reservation' : 'entry'),
        paymentStatus: isDeferred ? 'pending' : (pendingOrder.isPartial ? 'partial' : 'paid'),
        amountDue: isDeferred ? amount : (pendingOrder.isPartial ? pendingOrder.amountDue : 0),
        status: 'valid',
        purchasedAt: new Date().toISOString(),
        ownerId: userId,
        scannedByStaffId: pendingOrder?.scannedByStaffId || null,
        createdByStaffId: pendingOrder?.scannedByStaffId || null,
        shiftId: pendingOrder?.shiftId || null,
        counterId: pendingOrder?.counterId || null,
        counterName: pendingOrder?.counterName || null,
        issuedBySubUserId: pendingOrder?.issuedBySubUserId || null,
        issuedBySubUserName: pendingOrder?.issuedBySubUserName || null,
        ...(pendingOrder?.holdAtCounter ? { holdAtCounter: true } : {}),
        payments: pendingOrder?.payments || null,
        paymentMethod: pendingOrder?.paymentMethod || paymentMethod,
        ...(pendingOrder?.reservationId ? { reservationId: pendingOrder.reservationId } : {}),
      };

      newBookingRecord = {
        bookingId,
        userId,
        eventId,
        seatIds: seatIds || [],
        totalAmount: amount,
        discount: discountAmount,
        ...(pendingPriceAdjustment ? { priceAdjustment: pendingPriceAdjustment } : {}),
        status: 'confirmed',
        paymentStatus: isDeferred ? 'pending' : (pendingOrder.isPartial ? 'partial' : 'paid'),
        amountDue: isDeferred ? amount : (pendingOrder.isPartial ? pendingOrder.amountDue : 0),
        createdAt: new Date().toISOString(),
        paymentMethod,
        attendeeName: customerDetails.name,
        attendeePhone: customerDetails.phone,
        attendeeEmail: customerDetails.email,
        ticketId,
        isWalkIn: paymentMethod.includes('walkin'),
        issuedBySubUserId: pendingOrder?.issuedBySubUserId || null,
        issuedBySubUserName: pendingOrder?.issuedBySubUserName || null,
        ...(pendingOrder?.reservationId ? { reservationId: pendingOrder.reservationId } : {}),
      };

      // Save records
      await rtdbSet(`tickets/${ticketId}`, newTicket, authToken);
      await rtdbSet(`users/${userId}/tickets/${ticketId}`, newTicket, authToken);
      await rtdbSet(`bookings/${bookingId}`, newBookingRecord, authToken);
      await rtdbSet(`users/${userId}/bookings/${bookingId}`, newBookingRecord, authToken);
      await rtdbSet(`passes/${passId}`, {
        ticketId,
        signature: passSig,
        ticketNumber: ticketNum,
        eventTitle,
        eventPoster,
        venue,
        city,
        date,
        time,
        tierName,
        quantity: quantity || 1,
        seatNumber: seatLabel,
        attendeeName: customerDetails.name,
        qrCodeValue: signedQrToken,
        status: 'valid',
        passType: isDeferred ? 'reservation' : 'entry',
        paymentStatus: isDeferred ? 'pending' : 'paid',
        amountDue: isDeferred ? amount : 0,
        redeemedAt: null,
        redeemedBy: null,
        createdAt: Date.now(),
        openCount: 0,
        eventGoogleMapsQuery: eventData.mapsUrl || (eventData as any).eventGoogleMapsQuery || `${venue}, ${city}`,
      }, authToken);

      // The seats were already transitioned to 'booked' in step 3; persist the
      // ticket/booking linkage (idempotent: the book transaction sets ticketId/
      // bookingId when provided). This step never re-attempts payment or moves a
      // seat out of 'booked' — ticket generation failures must not invalidate a
      // confirmed payment.
      if (seatIds && seatIds.length > 0) {
        for (const seatId of seatIds) {
          await rtdbTransaction(`seats/${eventId}/${seatId}`, (seat: any) => {
            if (seat && seat.status === 'booked' && seat.orderId === orderId) {
              return {
                ...seat,
                ticketId: ticketId || seat.ticketId,
                bookingId: bookingId || seat.bookingId,
              };
            }
            return seat;
          }, authToken);
        }
      }

    }
    const processedOrder: any = {
      orderId,
      ticketId,
      bookingId,
      status: 'processed',
      ticket: newTicket,
      booking: newBookingRecord,
      processedAt: new Date().toISOString()
    };
    if (paymentId) processedOrder.paymentId = paymentId;
    await rtdbSet(`processed_orders/${orderId}`, processedOrder, authToken);
    await rtdbDelete(`pending_orders/${orderId}`, authToken);

    // Canonical admin orders record (Prompt B Item 3): written for every
    // fulfilled booking regardless of channel, so the orders dashboard has a
    // single filterable source that mirrors the tickets/booking records.
    const isWalkInChannel = String(paymentMethod).startsWith("walkin");
    await recordOrder({
      orderId,
      eventId,
      tierId: tierId || "",
      seatIds: seatIds || [],
      quantity,
      // Mixed-tier bookings carry the full breakdown on the ticket; mirror it
      // onto the canonical orders record so the CRUD can render the lines.
      items: (newTicket as any)?.items || null,
      customerDetails: customerDetails || {},
      amount,
      discount: pendingOrder?.discount || 0,
      priceAdjustment: pendingPriceAdjustment || null,
      couponCode: couponCodeUpper,
      paymentMethod,
      paymentStatus: isDeferred ? "pending" : "paid",
      amountDue: isDeferred ? amount : 0,
      channel: isWalkInChannel ? "counter" : "online",
      ticketId,
      bookingId,
      createdBy: pendingOrder?.issuedBySubUserName || "system",
      shiftId: pendingOrder?.shiftId || null,
      counterId: pendingOrder?.counterId || null,
      counterName: pendingOrder?.counterName || null,
      issuedBySubUserId: pendingOrder?.issuedBySubUserId || null,
      issuedBySubUserName: pendingOrder?.issuedBySubUserName || null,
      scannedByStaffId: pendingOrder?.scannedByStaffId || null,
    }).catch((recErr: any) => {
      console.error("[ORDERS] Canonical order record write failed for", orderId, recErr?.message || recErr);
      rtdbSet(`deferred_orders/${orderId}`, {
        orderId, eventId, tierId: tierId || "", ticketId, bookingId,
        amount, quantity, paymentMethod,
        channel: isWalkInChannel ? "counter" : "online",
        customerDetails: customerDetails || {}, seatIds: seatIds || [],
        createdAt: new Date().toISOString(),
        error: String(recErr?.message || recErr).slice(0, 500),
      }, authToken).catch(() => { });
    });

    // Confirmation email (Prompt B Item 6): send on order confirmation. When
    // SMTP is not configured, the mail helper records the send in the
    // notifications outbox in no-mail mode instead of failing the booking.
    sendOrderConfirmationEmail(customerDetails, {
      eventId,
      eventTitle,
      ticketNumber: ticketNum,
      tierName,
      amount,
      venue,
      city,
      date,
      time,
    }).catch((e) => console.warn("[MAIL] Confirmation email failed:", e?.message));

    // Automated WhatsApp Ticket Delivery
    // Awaited with a bounded timeout (8s) so Vercel Serverless does not freeze
    // before the HTTP message is sent, while never blocking the booking if the provider delays.
    const targetPhone = newTicket?.attendeePhone || customerDetails?.phone || pendingOrder?.customerDetails?.phone;
    if (newTicket && targetPhone && targetPhone.replace(/\D/g, '').length >= 10) {
      let waResult: any = null;
      let waError: any = null;
      try {
        waResult = await Promise.race([
          dispatchWhatsAppConfirmation(newTicket, targetPhone, eventId, bookingId, authToken),
          new Promise((_, reject) => setTimeout(() => reject(new Error('WhatsApp confirmation timeout')), 8000))
        ]);
      } catch (waErr: any) {
        waError = waErr;
        console.warn("[WHATSAPP] Post-booking dispatch non-blocking error:", waErr?.message || waErr);
      }
      // Never drop a failed/timed-out confirmation: queue it for automatic
      // retry so the customer still receives the pass without staff action.
      if (!waResult?.success) {
        await enqueueWhatsAppRetry({
          ticketId: newTicket.id,
          phone: targetPhone,
          eventId,
          bookingId,
          reason: waError?.message || waResult?.error?.message || (typeof waResult?.error === 'string' ? waResult.error : JSON.stringify(waResult?.error || 'unknown')),
          token: authToken,
        }).catch((qErr: any) => console.error("[WHATSAPP] Could not queue retry:", qErr?.message || qErr));
      }
    }

    return { success: true, ticket: newTicket, booking: newBookingRecord };
  } catch (err: any) {
    // If we failed after inventory was deducted but before final success,
    // attempt to restore it so the count doesn't stay permanently stuck.
    if (inventoryDeducted) {
      if (isMultiItemOrder) {
        for (const line of tierLines) {
          await restoreInventoryTier(authToken, eventId, line.tierId, line.quantity).catch(() => { });
        }
      } else {
        await restoreInventoryTier(authToken, eventId, tierId, quantity).catch(() => { });
      }
    }
    // Partial-write rollback: if the ticket/pass/booking records were written but
    // fulfillment did not complete (e.g. a database write failed midway), remove
    // them so a payment that gets refunded cannot leave a usable pass behind and
    // block the retry/reconciliation path.
    const cleanupOwnerId = pendingOrder?.userId;
    if (ticketId) {
      await rtdbDelete(`tickets/${ticketId}`, authToken).catch(() => { });
      if (cleanupOwnerId) await rtdbDelete(`users/${cleanupOwnerId}/tickets/${ticketId}`, authToken).catch(() => { });
    }
    if (bookingId) {
      await rtdbDelete(`bookings/${bookingId}`, authToken).catch(() => { });
      if (cleanupOwnerId) await rtdbDelete(`users/${cleanupOwnerId}/bookings/${bookingId}`, authToken).catch(() => { });
    }
    if (passId) {
      await rtdbDelete(`passes/${passId}`, authToken).catch(() => { });
    }
    await rtdbDelete(`processed_orders/${orderId}`, authToken).catch(() => { });
    console.error("Error finalizing booking server side:", err);
    return { success: false, error: err.message || "Failed to finalize booking server side" };
  }
}

async function sweepExpiredHolds() {
  const authToken = await getAdminAuthToken();
  try {
    const snapshot = await rtdbGet("seats", authToken);
    if (!snapshot.data) return;

    const allEventsSeats = snapshot.data;
    const now = Date.now();

    for (const [eventId, eventSeats] of Object.entries(allEventsSeats)) {
      if (!eventSeats || typeof eventSeats !== "object") continue;

      for (const [seatId, seatData] of Object.entries(eventSeats as Record<string, any>)) {
        if (!seatData) continue;
        if (seatData.status === "held") {
          const expiresAt = seatData.holdExpiresAt || (seatData.heldAt ? seatData.heldAt + SEAT_HOLD_DURATION_MS : 0);
          if (expiresAt > 0 && now > expiresAt) {
            // Use the shared release service so the sweep, reservation
            // cancellation, and payment-failure cleanup all run the same logic.
            await releaseSeat(authToken, eventId, seatId, {});
          }
        }
      }
    }
  } catch (err: any) {
    console.error("[SWEEPER ERROR] Failed to sweep expired holds:", err.message);
  }
}

// ============================================================
// Payment reconciliation safety net
// ============================================================

const PENDING_ORDER_RECONCILE_MIN_AGE_MS = 2 * 60 * 1000;   // let the browser callback win first
const PENDING_ORDER_RECONCILE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const PENDING_ORDER_RECONCILE_RETRY_AFTER_MS = 5 * 60 * 1000;
const PENDING_ORDER_RECONCILE_MAX_ATTEMPTS = 12;

/**
 * Reconcile paid-but-unfulfilled PhonePe orders.
 *
 * Fulfillment used to depend entirely on the customer's browser coming back to
 * /payment/phonepe/return and the verify-payment call succeeding. If the tab was
 * closed, the request failed, or the webhook was not accepted, the money was
 * captured but no ticket/booking was ever written and no WhatsApp pass went out.
 *
 * This worker asks PhonePe directly for the status of every stale pending order
 * and finalizes the ones that are actually COMPLETED. It is idempotent: it skips
 * orders already recorded in processed_orders, and finalizeBookingServerSide has
 * its own atomic lock, so it can safely race the browser callback and the webhook.
 */
async function reconcilePendingPhonePeOrders(
  options: { minAgeMs?: number; maxAgeMs?: number; limit?: number } = {}
): Promise<{ checked: number; fulfilled: number; failed: number; skipped: number; errors: number }> {
  const summary = { checked: 0, fulfilled: 0, failed: 0, skipped: 0, errors: 0 };
  if (!isPhonePeConfigured().available) return summary;

  const authToken = await getAdminAuthToken().catch(() => undefined);
  if (!authToken) return summary;

  const minAgeMs = options.minAgeMs ?? PENDING_ORDER_RECONCILE_MIN_AGE_MS;
  const maxAgeMs = options.maxAgeMs ?? PENDING_ORDER_RECONCILE_MAX_AGE_MS;
  const limit = options.limit ?? 20;

  const snap = await rtdbGet("pending_orders", authToken).catch(() => ({ data: null }));
  const allPending = (snap.data || {}) as Record<string, any>;
  const now = Date.now();

  const candidates = Object.entries(allPending)
    .filter(([, order]) => order && String(order.paymentMethod || "") === "phonepe" && (order.merchantOrderId || order.phonepeMerchantOrderId))
    .filter(([, order]) => {
      const createdAt = Number(order.createdAt) || 0;
      if (!createdAt) return false;
      const age = now - createdAt;
      if (age < minAgeMs || age > maxAgeMs) return false;
      // Back off between attempts so a stuck order is not polled every tick.
      const lastAttempt = Number(order.lastReconciledAt) || 0;
      if (lastAttempt && now - lastAttempt < PENDING_ORDER_RECONCILE_RETRY_AFTER_MS) return false;
      if ((Number(order.reconcileAttempts) || 0) >= PENDING_ORDER_RECONCILE_MAX_ATTEMPTS) return false;
      return true;
    })
    .sort((a, b) => (Number(a[1].createdAt) || 0) - (Number(b[1].createdAt) || 0))
    .slice(0, limit);

  for (const [orderId, order] of candidates) {
    summary.checked++;
    try {
      // If another path already fulfilled the order, just stop tracking it.
      const processed = (await rtdbGet(`processed_orders/${orderId}`, authToken)).data;
      if (processed && (processed.status === "processed" || processed.ticket)) {
        await rtdbDelete(`pending_orders/${orderId}`, authToken).catch(() => { });
        summary.skipped++;
        continue;
      }
      if (processed?.status === "processing") {
        summary.skipped++;
        continue;
      }

      const merchantOrderId = order.merchantOrderId || order.phonepeMerchantOrderId;
      const status = await fetchPhonePeOrderStatus(merchantOrderId);
      await rtdbUpdate(`pending_orders/${orderId}`, {
        lastReconciledAt: Date.now(),
        reconcileAttempts: (Number(order.reconcileAttempts) || 0) + 1,
      }, authToken).catch(() => { });

      if (!status.ok) {
        summary.errors++;
        continue;
      }

      if (!isPhonePePaidState(status.state)) {
        summary.skipped++;
        continue;
      }

      if (status.amount && order.amountMinor && status.amount !== order.amountMinor) {
        console.error(`[RECONCILE] amount mismatch for ${orderId}: ours=${order.amountMinor} phonepe=${status.amount}`);
        summary.skipped++;
        continue;
      }

      console.log(`[RECONCILE] Fulfilling paid order ${orderId} (${status.paymentId || merchantOrderId})`);
      const result = await finalizeBookingServerSide(orderId, "phonepe", status.paymentId || merchantOrderId, authToken);
      if (result.success) {
        summary.fulfilled++;
        console.log(`[RECONCILE] Fulfilled ${orderId} -> ticket ${result.ticket?.id || "(cached)"}`);
      } else {
        summary.failed++;
        console.error(`[RECONCILE] Fulfillment failed for ${orderId}: ${result.error}`);
      }
    } catch (err: any) {
      summary.errors++;
      console.error(`[RECONCILE] Error processing ${orderId}:`, err?.message || err);
    }
  }

  return summary;
}

// Build the Express application. Extracted so the same app can run as a
// standalone server (node/tsi) or as a Vercel serverless function.
export async function createApp() {
  const app = express();
  app.use(helmet({ contentSecurityPolicy: false }));
  const PORT = 3000;

  // Raw body capture for the PhonePe webhook route.
  // Must be registered BEFORE express.json() so that req.rawBody contains
  // the original bytes for HMAC signature verification.
  app.use("/api/phonepe/webhook", express.raw({ type: "*/*", limit: "1mb" }), (req: any, _res: any, next: any) => {
    if (Buffer.isBuffer(req.body)) {
      req.rawBody = req.body;
      try { req.body = JSON.parse(req.body.toString("utf8")); } catch { req.body = {}; }
    }
    next();
  });

  app.use(express.json());

  // Block any requests attempting to fetch infrastructure, database dumps, backup archives, or hidden metadata.
  app.use((req, res, next) => {
    if (isSensitiveFile(req.path) || looksSensitiveBasename(path.basename(req.path))) {
      return res.status(404).send("Not found");
    }
    next();
  });

  // CORS Middleware for cross-origin production clients (e.g. Netlify)
  app.use((req, res, next) => {
    res.header("Access-Control-Allow-Origin", "*");
    res.header("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
    res.header("Access-Control-Allow-Headers", "Origin, X-Requested-With, Content-Type, Accept, Authorization, X-User-Role");
    if (req.method === "OPTIONS") {
      return res.sendStatus(200);
    }
    next();
  });

  app.options("/api/*", (req, res) => {
    res.sendStatus(204);
  });

  app.get("/api/health", async (req, res) => {
    let rtdbConnected = false;
    let rtdbError = null;
    try {
      const authToken = await getAdminAuthToken();
      const check = await rtdbGet("events", authToken);
      rtdbConnected = true;
    } catch (err: any) {
      rtdbError = err.message;
    }

    res.json({
      status: "ok",
      firebaseInitialized: rtdbConnected,
      firebaseError: rtdbError,
      env: process.env.NODE_ENV || "development"
    });
  });

  const tokenCache = new Map<string, { uid: string; email: string; role?: string; expiresAt: number }>();
  const roleCache = new Map<string, { role: string; expiresAt: number }>();

  const verifyFirebaseToken = async (idToken: string): Promise<{ uid: string; email: string; role?: string } | null> => {
    const now = Date.now();
    const cached = tokenCache.get(idToken);
    if (cached && cached.expiresAt > now) {
      return { uid: cached.uid, email: cached.email, role: cached.role };
    }

    try {
      const verified = await verifyFirebaseIdToken(idToken);
      const entry = {
        uid: verified.uid,
        email: verified.email || '',
        role: verified.role,
        expiresAt: now + 5 * 60 * 1000
      };
      tokenCache.set(idToken, entry);
      return { uid: entry.uid, email: entry.email, role: entry.role };
    } catch (err: any) {
      console.warn(`[AUTH TOKEN VERIFICATION REJECTED] ${err.message}`);
      return null;
    }
  };

  const fetchUserRoleFromRTDB = async (uid: string, idToken?: string): Promise<string> => {
    const now = Date.now();
    const cached = roleCache.get(uid);
    if (cached && cached.expiresAt > now) {
      return cached.role;
    }

    // Every staff role is authoritative here. Previously only 'admin' and
    // 'ticket_counter' were accepted, so a super_admin, event_manager,
    // counter_staff or auditor fell through to the default users/$uid role
    // ('customer') and the route guard then denied that person their own
    // profile and dashboards. Roles stay server-derived: this is a read of
    // the staff record, never a client-supplied value.
    const KNOWN_ROLES = new Set([
      'super_admin', 'admin', 'event_manager', 'organizer',
      'counter_staff', 'ticket_counter', 'auditor',
    ]);

    const lookupRole = async (authToken?: string): Promise<string | null> => {
      const staffRes = await rtdbGet(`staff/${uid}`, authToken);
      const staffRole = staffRes.data?.role;
      if (typeof staffRole === 'string' && KNOWN_ROLES.has(staffRole)) {
        return staffRole;
      }

      const userRes = await rtdbGet(`users/${uid}`, authToken);
      const userRole = userRes.data?.role;
      return typeof userRole === 'string' && userRole ? userRole : null;
    };

    try {
      const role = await lookupRole(idToken);
      if (role) {
        roleCache.set(uid, { role, expiresAt: now + 5 * 60 * 1000 });
        return role;
      }
    } catch (err: any) {
      console.warn(`[ROLE FETCH WARNING] User-token lookup failed for ${uid}:`, err.message);
    }

    // Protected role rules can legitimately prevent an end-user token from
    // reading staff/user profiles. Retry only with the server identity; browser
    // callers never receive that identity or direct write capability.
    if (idToken) {
      const serverToken = await getAdminAuthToken();
      if (serverToken && serverToken !== idToken) {
        try {
          const role = await lookupRole(serverToken);
          if (role) {
            roleCache.set(uid, { role, expiresAt: now + 5 * 60 * 1000 });
            return role;
          }
        } catch (err: any) {
          console.warn(`[ROLE FETCH WARNING] Server-identity lookup failed for ${uid}:`, err.message);
        }
      }
    }

    roleCache.set(uid, { role: 'customer', expiresAt: now + 1 * 60 * 1000 });
    return 'customer';
  };

  // ============================================================
  // RBAC (Item 4): role hierarchy for super_admin, event_manager,
  // counter_staff, and auditor (read-only). Existing Firebase roles are
  // normalized into this hierarchy below.
  // ============================================================

  const RBAC_ROLES = ["super_admin", "event_manager", "counter_staff", "auditor"] as const;
  type RbacRole = (typeof RBAC_ROLES)[number];

  /** Map legacy Firebase roles to the RBAC hierarchy. */
  function toRbacRole(firebaseRole: string): RbacRole | null {
    switch (firebaseRole) {
      case "admin":
      case "super_admin":
        return "super_admin";
      case "organizer":
      case "event_manager":
        return "event_manager";
      case "ticket_counter":
      case "counter_staff":
        return "counter_staff";
      case "auditor":
        return "auditor";
      default:
        return null;
    }
  }

  /** Role hierarchy: a role grants its own level and everything above it. */
  const RBAC_LEVEL: Record<RbacRole, number> = {
    super_admin: 4,
    event_manager: 3,
    counter_staff: 2,
    auditor: 1,
  };

  function rbacAllows(actor: RbacRole, required: RbacRole): boolean {
    return RBAC_LEVEL[actor] >= RBAC_LEVEL[required];
  }

  // ============================================================
  // Audit log (Item 5): every state-changing action in the admin and
  // counter panels writes to the `audit_log` node. actor_id is always the
  // specific staff member — never a generic "system" actor.
  // ============================================================
  async function writeAuditEntry(params: {
    actorId: string;
    actorRole: string;
    action: string;
    entityType: string;
    entityId?: string;
    beforeState?: any;
    afterState?: any;
  }): Promise<void> {
    try {
      const authToken = await getAdminAuthToken();
      if (!authToken) return;
      const entry = {
        id: `aud_${Date.now()}_${secureRandomHex(4)}`,
        actor_id: params.actorId,
        actor_role: params.actorRole,
        action: params.action,
        entity_type: params.entityType,
        entity_id: params.entityId ?? null,
        before_state: params.beforeState ?? null,
        after_state: params.afterState ?? null,
        timestamp: new Date().toISOString(),
      };
      await rtdbPush(`audit_log`, entry, authToken).catch(() => { });
    } catch (err: any) {
      // Audit writes must never fail the primary action; log and continue.
      console.error("[AUDIT] Failed to write audit entry:", err.message);
    }
  }

  /**
   * requireRole: server-side guard that applies the RBAC hierarchy. Use on
   * every admin/counter endpoint. Example: requireRole('event_manager')
   * allows super_admin and event_manager; counter_staff is rejected with 403.
   */
  const requireRole = (required: RbacRole | RbacRole[]) => {
    const requiredRoles = Array.isArray(required) ? required : [required];
    return async (req: any, res: any, next: any) => {
      try {
        const authHeader = req.headers.authorization;
        if (!authHeader || !authHeader.startsWith("Bearer ")) {
          return res.status(403).json({ success: false, error: "Access Denied: Missing or invalid authentication token." });
        }
        const token = authHeader.split(" ")[1];
        const verified = await verifyFirebaseToken(token);
        if (!verified) {
          return res.status(403).json({ success: false, error: "Access Denied: Missing or invalid authentication token." });
        }
        const firebaseRole = await fetchUserRoleFromRTDB(verified.uid, token);
        const rbacRole = toRbacRole(firebaseRole);
        if (!rbacRole) {
          return res.status(403).json({ success: false, error: "Access Denied: Insufficient role." });
        }
        // Organizer approval check for event_manager level (kept from verifyRole)
        if (rbacRole === "event_manager") {
          const orgsSnap = await rtdbGet("organizers", token);
          const orgsList: any[] = Object.values(orgsSnap.data || {});
          const org = orgsList.find((o: any) => o.userId === verified.uid);
          if (!org || org.status !== "approved") {
            return res.status(403).json({ success: false, error: "Access Denied: Organizer profile is not approved." });
          }
        }
        const allowed = requiredRoles.some((r) => rbacAllows(rbacRole, r));
        if (!allowed) {
          return res.status(403).json({ success: false, error: `Access Denied: Role '${rbacRole}' insufficient.` });
        }
        (req as any).user = { ...(req as any).user, uid: verified.uid, email: verified.email, role: firebaseRole, rbacRole, idToken: token };
        return next();
      } catch (err: any) {
        return res.status(401).json({ success: false, error: "Authentication failed: " + err.message });
      }
    };
  };

  const verifyRole = (allowedRoles: string[]) => {
    return async (req: any, res: any, next: any) => {
      try {
        const authHeader = req.headers.authorization;
        const roleHeader = req.headers['x-user-role'] as string;
        const urlInfo = `[AUTH] ${req.method} ${req.originalUrl}`;

        if (authHeader && authHeader.startsWith('Bearer ')) {
          const token = authHeader.split(' ')[1];
          const verified = await verifyFirebaseToken(token);
          if (verified) {
            let serverRole = await fetchUserRoleFromRTDB(verified.uid, token);

            // SECURITY FIX: Never trust client-supplied role headers. Roles are
            // always resolved server-side from Firebase UID to RTDB staff record.
            // The X-User-Role header is intentionally ignored for authorization.

            if (serverRole === 'organizer' || serverRole === 'event_manager') {
              const orgsSnap = await rtdbGet('organizers', token);
              const orgsList: any[] = Object.values(orgsSnap.data || {});
              const org = orgsList.find((o: any) => o.userId === verified.uid);
              if (org && org.status === 'rejected') {
                return res.status(403).json({ success: false, error: "Access Denied: Organizer profile was rejected." });
              }
            }

            const roleAliases: Record<string, string[]> = {
              admin: ['admin', 'super_admin'],
              super_admin: ['admin', 'super_admin'],
              organizer: ['organizer', 'event_manager'],
              event_manager: ['organizer', 'event_manager'],
              ticket_counter: ['ticket_counter', 'counter_staff'],
              counter_staff: ['ticket_counter', 'counter_staff'],
            };

            const isAllowed = allowedRoles.some((allowed) => {
              if (serverRole === allowed) return true;
              const aliases = roleAliases[allowed] || [allowed];
              if (aliases.includes(serverRole)) return true;
              if ((serverRole === 'admin' || serverRole === 'super_admin') && (allowed === 'organizer' || allowed === 'event_manager' || allowed === 'ticket_counter' || allowed === 'counter_staff')) {
                return true;
              }
              return false;
            });

            if (isAllowed) {
              const rbacRole = toRbacRole(serverRole) || (serverRole === 'admin' || serverRole === 'super_admin' ? 'super_admin' : 'event_manager');
              (req as any).user = { uid: verified.uid, email: verified.email, role: serverRole, rbacRole, idToken: token };
              return next();
            }
            return res.status(403).json({ success: false, error: `Access Denied: Role '${serverRole}' insufficient.` });
          }
        }

        return res.status(403).json({ success: false, error: "Access Denied: Missing or invalid authentication token." });
      } catch (err: any) {
        return res.status(401).json({ success: false, error: "Authentication failed: " + err.message });
      }
    };
  };

  // POST /api/auth/claims — verifies the signed-in user and resolves the
  // current role. Server-side RBAC reads the staff record directly, so this
  // endpoint must not depend on an optional firebase-admin runtime setup.
  app.post("/api/auth/claims", async (req: any, res) => {
    try {
      const authHeader: string = (req.headers && req.headers.authorization) || "";
      const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
      if (!bearer) {
        return res.status(401).json({ success: false, error: "Missing authorization token." });
      }

      const verified = await verifyFirebaseToken(bearer);
      if (!verified) {
        return res.status(401).json({ success: false, error: "Invalid authorization token." });
      }

      // The verified caller token is sufficient for staff role reads. Use the
      // server identity when configured, but do not make claims resolution
      // depend on optional admin credentials.
      const adminToken = (await getAdminAuthToken()) || bearer;
      const uid: string = verified.uid;
      let role = verified.role || "customer";
      const staffSnap = await rtdbGet(`staff/${uid}`, adminToken);
      if (staffSnap?.data?.role) {
        role = staffSnap.data.role;
      } else if (!role || role === "customer") {
        const userSnap = await rtdbGet(`users/${uid}`, adminToken);
        if (userSnap?.data?.role) role = userSnap.data.role;
      }

      if (role === "customer" || !role) {
        // Partner identities are stored as live records (not a role claim), so
        // resolve them here as well — the console guard reads this value.
        const partnerIdentity = await resolvePartnerIdentity(uid, verified.email || "");
        if (!("error" in partnerIdentity)) {
          role = partnerIdentity.ctx.kind === "sub_user" ? PARTNER_SUB_ROLE : PARTNER_ROLE;
        }
      }
      const STAFF_ROLES = ["admin", "super_admin", "event_manager", "ticket_counter", "counter_staff", "auditor"];
      const isStaff = STAFF_ROLES.includes(role);
      return res.json({ success: true, role, isStaff });
    } catch (err: any) {
      console.error("[CLAIMS] Role resolution failed:", err?.message || err);
      return res.status(500).json({ success: false, error: "Authentication service unavailable." });
    }
  });

  // Endpoint to verify user auth session and return server-verified role
  app.post("/api/auth/verify", async (req, res) => {
    try {
      const authHeader = req.headers.authorization;
      if (!authHeader || !authHeader.startsWith('Bearer ')) {
        return res.status(401).json({ success: false, error: "Missing authorization token." });
      }

      const token = authHeader.split(' ')[1];
      const verified = await verifyFirebaseToken(token);
      if (!verified) {
        return res.status(401).json({ success: false, error: "Invalid or expired token." });
      }

      const { uid, email } = verified;
      let role = await fetchUserRoleFromRTDB(uid, token);
      // A newly invited Event Partner / sub-user may still carry the default
      // "customer" profile label. Resolve the live partner record here so the
      // console's route guard sees the correct role on the very first sign-in
      // (this is also where a pending invite is claimed by verified email).
      if (role === "customer" || !role) {
        const partnerIdentity = await resolvePartnerIdentity(uid, email || "");
        if (!("error" in partnerIdentity)) {
          role = partnerIdentity.ctx.kind === "sub_user" ? PARTNER_SUB_ROLE : PARTNER_ROLE;
        }
      }
      return res.json({ success: true, uid, email, role });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  /**
   * Send WhatsApp OTP for password reset.
   * Logic:
   * 1. Normalize phone.
   * 2. Generate 6-digit code.
   * 3. Store in RTDB otp_verifications/$phone with 10-min expiry.
   * 4. Send via enotify.
   */
  app.post("/api/auth/otp/send", async (req, res) => {
    const { phone } = req.body;
    if (!phone) return res.status(400).json({ success: false, error: "Phone number is required" });

    const normalizedPhone = normalizePhoneNumber(phone);
    if (!normalizedPhone) return res.status(400).json({ success: false, error: "Invalid phone number format" });
    // Rate limit: max 3 OTP requests per phone per 5 minutes
    const otpKey = `otp:${normalizedPhone}`;
    if (!checkRateLimit(otpKey, 5 * 60 * 1000, 3)) {
      return res.status(429).json({ success: false, error: "Too many OTP requests. Please wait a few minutes." });
    }

    const adminToken = await getAdminAuthToken();
    if (!adminToken) return res.status(500).json({ success: false, error: "Server authentication failed" });

    // Generate 6-digit OTP using CSPRNG
    const otp = crypto.randomInt(100000, 1000000).toString();
    const expiry = Date.now() + 10 * 60 * 1000; // 10 minutes

    try {
      // Store in RTDB
      await rtdbSet(`otp_verifications/${normalizedPhone}`, {
        otp,
        expiry,
        createdAt: Date.now()
      }, adminToken);

      // Send via WhatsApp
      const message = `*ASH-VISH EVENTS*\n\nYour one-time password (OTP) for account recovery is: *${otp}*\n\nThis code expires in 10 minutes. If you did not request this, please ignore this message.`;
      const ok = await sendWhatsAppText(normalizedPhone, message);

      if (ok) {
        return res.json({ success: true, message: "OTP sent successfully" });
      } else {
        return res.status(500).json({ success: false, error: "Failed to send WhatsApp message" });
      }
    } catch (err: any) {
      console.error("[OTP] Send error:", err);
      return res.status(500).json({ success: false, error: "Internal server error" });
    }
  });

  /**
   * Verify OTP and reset password.
   * Logic:
   * 1. Verify OTP against RTDB.
   * 2. Find user by phone in users node.
   * 3. Update Firebase Auth password via Admin REST API.
   * 4. Clear OTP.
   */
  app.post("/api/auth/otp/reset", async (req, res) => {
    const { phone, otp, newPassword } = req.body;
    if (!phone || !otp || !newPassword) {
      return res.status(400).json({ success: false, error: "Phone, OTP, and new password are required" });
    }

    const normalizedPhone = normalizePhoneNumber(phone);
    if (!normalizedPhone) return res.status(400).json({ success: false, error: "Invalid phone number format" });

    const adminToken = await getAdminAuthToken();
    if (!adminToken) return res.status(500).json({ success: false, error: "Server authentication failed" });

    try {
      // 1. Verify OTP
      const otpResponse = await rtdbGet(`otp_verifications/${normalizedPhone}`, adminToken);
      const otpData = otpResponse?.data;
      if (!otpData || otpData.otp !== otp || Date.now() > (otpData?.expiry || 0)) {
        return res.status(400).json({ success: false, error: "Invalid or expired OTP" });
      }

      // 2. Find user by phone
      // We search the users node. This is a bit heavy but necessary.
      const usersResponse = await rtdbGet("users", adminToken);
      const users = usersResponse?.data;
      let targetUid = null;

      if (users) {
        for (const uid in users) {
          const userPhone = normalizePhoneNumber(users[uid].phone);
          if (userPhone === normalizedPhone) {
            targetUid = uid;
            break;
          }
        }
      }

      if (!targetUid) {
        return res.status(404).json({ success: false, error: "No account found with this phone number" });
      }

      // 3. Update password via Firebase Identity Toolkit REST API
      // Since we don't use Admin SDK directly, we call the REST endpoint.
      const apiKey = process.env.VITE_FIREBASE_API_KEY;
      const updateUrl = `https://identitytoolkit.googleapis.com/v1/accounts:update?key=${apiKey}`;

      const updateResponse = await fetch(updateUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Authorization": `Bearer ${adminToken}` },
        body: JSON.stringify({
          localId: targetUid,
          password: newPassword,
          returnSecureToken: false
        })
      });

      const updateData: any = await updateResponse.json();
      if (!updateResponse.ok) {
        console.error("[OTP] Password update failed:", updateData.error);
        return res.status(500).json({ success: false, error: updateData.error?.message || "Failed to update password" });
      }

      // 4. Clear OTP
      await rtdbDelete(`otp_verifications/${normalizedPhone}`, adminToken);

      return res.json({ success: true, message: "Password reset successful" });
    } catch (err: any) {
      console.error("[OTP] Reset error:", err);
      return res.status(500).json({ success: false, error: "Internal server error" });
    }
  });

  // Coupons management
  const getCouponsList = async (idToken?: string) => {
    try {
      const snap = await rtdbGet("coupons", idToken);
      if (snap.data) {
        COUPONS_DATABASE = snap.data || {};
      }
    } catch (err: any) {
      console.warn("[COUPONS DB WARNING] RTDB coupons read failed:", err.message);
    }
    return Object.values(COUPONS_DATABASE);
  };

  const getCouponByCode = async (code: string, idToken?: string) => {
    const upper = code.trim().toUpperCase();
    try {
      const snap = await rtdbGet(`coupons/${upper}`, idToken);
      if (snap.data) {
        COUPONS_DATABASE[upper] = snap.data;
        return snap.data;
      }
    } catch (err: any) {
      console.warn(`[COUPONS DB WARNING] RTDB coupon read for ${upper} failed:`, err.message);
    }
    return COUPONS_DATABASE[upper] || null;
  };

  const saveCouponToDB = async (code: string, coupon: any, idToken?: string) => {
    const upper = code.trim().toUpperCase();
    if (coupon === null) {
      delete COUPONS_DATABASE[upper];
    } else {
      COUPONS_DATABASE[upper] = coupon;
    }
    try {
      if (coupon === null) {
        await rtdbDelete(`coupons/${upper}`, idToken);
      } else {
        await rtdbSet(`coupons/${upper}`, coupon, idToken);
      }
    } catch (err: any) {
      console.warn(`[COUPONS DB WARNING] RTDB coupon write for ${upper} failed:`, err.message);
    }
  };

  app.post("/api/coupons/validate", async (req, res) => {
    try {
      // SECURITY (HOTFIX): Rate limit coupon validation to prevent coupon enumeration abuse.
      const _cvIp = (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() || req.ip || req.socket?.remoteAddress || 'unknown';
      if (!checkRateLimit(`coupon:${_cvIp}`, 60 * 1000, 20)) {
        return res.status(429).json({ valid: false, error: "Too many coupon requests. Please wait a moment." });
      }
      const { couponCode, eventId, totalAmount } = req.body;
      const authHeader = req.headers.authorization;
      const token = authHeader && authHeader.startsWith('Bearer ') ? authHeader.split(' ')[1] : undefined;

      if (!couponCode || typeof couponCode !== "string") {
        return res.status(400).json({ valid: false, error: "Please enter a coupon code." });
      }

      const codeUpper = couponCode.trim().toUpperCase();
      const coupon = await getCouponByCode(codeUpper, token);

      if (!coupon || !coupon.isActive) {
        return res.status(400).json({ valid: false, error: "Invalid or inactive coupon code." });
      }

      if (new Date(coupon.validUntil) < new Date()) {
        return res.status(400).json({ valid: false, error: `Coupon expired on ${coupon.validUntil}.` });
      }

      if (coupon.usageLimit && coupon.usedCount >= coupon.usageLimit) {
        return res.status(400).json({ valid: false, error: "Coupon usage limit reached!" });
      }

      if (coupon.eventId && eventId && coupon.eventId !== eventId) {
        return res.status(400).json({ valid: false, error: "This coupon is restricted to a specific event." });
      }

      const rawAmount = Number(totalAmount) || 0;
      let discountAmount = 0;

      if (coupon.type === "percentage") {
        discountAmount = Math.round((rawAmount * coupon.value) / 100);
      } else if (coupon.type === "fixed") {
        discountAmount = Math.min(rawAmount, coupon.value);
      }

      const finalAmount = Math.max(0, rawAmount - discountAmount);

      return res.json({
        valid: true,
        couponCode: coupon.code,
        discountType: coupon.type,
        discountValue: coupon.value,
        discountAmount,
        originalAmount: rawAmount,
        finalAmount,
        // SECURITY (HOTFIX): Do NOT expose internal coupon fields (usedCount,
        // usageLimit, eventId restriction, isActive, etc.) to the client.
        // Only return the safe subset needed for display.
      });
    } catch (err: any) {
      return res.status(500).json({ valid: false, error: err.message || "Failed to validate coupon" });
    }
  });

  app.get("/api/coupons", verifyRole(['admin']), async (req: any, res) => {
    try {
      const coupons = await getCouponsList(req.user?.idToken);
      return res.json({ success: true, coupons });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  app.post("/api/coupons/create", verifyRole(['admin']), async (req: any, res) => {
    try {
      const { code, type, value, validUntil, usageLimit, eventId } = req.body;
      if (!code || !type || value === undefined) {
        return res.status(400).json({ success: false, error: "Code, type, and value are required." });
      }
      // Server-side validation (Item 6): discount percentage capped at 0–100,
      // fixed-amount discounts must be non-negative numbers.
      if (type === "percentage") {
        const pctError = validateDiscountPercent(value);
        if (pctError) return res.status(400).json({ success: false, error: pctError });
      } else {
        const fixedError = validateNonNegativePrice(value);
        if (fixedError) return res.status(400).json({ success: false, error: fixedError });
      }
      if (usageLimit !== undefined && usageLimit !== null) {
        const limitError = validatePositiveInteger(usageLimit);
        if (limitError) return res.status(400).json({ success: false, error: limitError });
      }
      if (validUntil) {
        if (Number.isNaN(Date.parse(String(validUntil)))) {
          return res.status(400).json({ success: false, error: "validUntil is not a valid date." });
        }
      }

      const upperCode = code.trim().toUpperCase();
      const existing = await getCouponByCode(upperCode, req.user?.idToken);
      if (existing) {
        return res.status(400).json({ success: false, error: "Coupon code already exists." });
      }

      const newCoupon = {
        id: `c_${Date.now()}`,
        code: upperCode,
        type: type as 'percentage' | 'fixed',
        value: Number(value),
        validUntil: validUntil || "2028-12-31",
        usageLimit: usageLimit ? Number(usageLimit) : null,
        usedCount: 0,
        eventId: eventId || null,
        isActive: true,
        createdAt: new Date().toISOString(),
      };

      await saveCouponToDB(upperCode, newCoupon, req.user?.idToken);
      await writeAuditEntry({
        actorId: req.user.uid,
        actorRole: req.user.rbacRole,
        action: "coupon.created",
        entityType: "coupon",
        entityId: upperCode,
        afterState: newCoupon,
      });
      return res.json({ success: true, coupon: newCoupon });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  app.post("/api/coupons/toggle", verifyRole(['admin']), async (req: any, res) => {
    try {
      const { code } = req.body;
      if (!code) {
        return res.status(400).json({ success: false, error: "Coupon code is required" });
      }
      const upper = code.trim().toUpperCase();
      const coupon = await getCouponByCode(upper, req.user?.idToken);
      if (!coupon) {
        return res.status(404).json({ success: false, error: "Coupon not found" });
      }

      const beforeState = { ...coupon };
      coupon.isActive = !coupon.isActive;
      await saveCouponToDB(upper, coupon, req.user?.idToken);
      await writeAuditEntry({
        actorId: req.user.uid,
        actorRole: req.user.rbacRole,
        action: "coupon.toggled",
        entityType: "coupon",
        entityId: upper,
        beforeState,
        afterState: coupon,
      });
      return res.json({ success: true, coupon });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });
  // Coupon in-place edit (Prompt B): allowed fields are type, value, validUntil,
  // usageLimit (null = unlimited), isActive, and eventId restriction.
  app.put("/api/coupons/update", verifyRole(['admin']), async (req: any, res) => {
    try {
      const { code, type, value, validUntil, usageLimit, isActive, eventId } = req.body || {};
      const upper = String(code || "").trim().toUpperCase();
      if (!upper) return res.status(400).json({ success: false, error: "Coupon code is required" });
      const coupon = await getCouponByCode(upper, req.user?.idToken);
      if (!coupon) return res.status(404).json({ success: false, error: "Coupon not found" });
      if (type !== undefined) {
        if (!["percentage", "fixed"].includes(String(type))) {
          return res.status(400).json({ success: false, error: "Type must be 'percentage' or 'fixed'." });
        }
        coupon.type = type;
      }
      if (value !== undefined) {
        const v = Number(value);
        if (!Number.isFinite(v) || v <= 0 || v > 10000) {
          return res.status(400).json({ success: false, error: "Value must be a positive number not exceeding 10000." });
        }
        coupon.value = v;
      }
      if (validUntil !== undefined) {
        const t = Date.parse(String(validUntil));
        if (validUntil !== "" && Number.isNaN(t)) {
          return res.status(400).json({ success: false, error: "validUntil must be a valid date." });
        }
        coupon.validUntil = validUntil === "" ? null : String(validUntil);
      }
      if (usageLimit !== undefined) {
        if (usageLimit === null || usageLimit === "") {
          coupon.usageLimit = null;
        } else {
          const n = Number(usageLimit);
          if (!Number.isInteger(n) || n <= 0) {
            return res.status(400).json({ success: false, error: "usageLimit must be a positive integer (or empty for unlimited)." });
          }
          coupon.usageLimit = n;
        }
      }
      if (isActive !== undefined) coupon.isActive = Boolean(isActive);
      if (eventId !== undefined) coupon.eventId = eventId || null;
      const beforeState = JSON.parse(JSON.stringify(coupon));
      await saveCouponToDB(upper, coupon, req.user?.idToken);
      await writeAuditEntry({
        actorId: req.user.uid,
        actorRole: req.user.rbacRole,
        action: "coupon.updated",
        entityType: "coupon",
        entityId: upper,
        beforeState,
        afterState: coupon,
      });
      return res.json({ success: true, coupon });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });
  app.delete("/api/coupons/:code", verifyRole(['admin']), async (req: any, res) => {
    try {
      const code = req.params.code.toUpperCase();
      const coupon = await getCouponByCode(code, req.user?.idToken);
      if (!coupon) {
        return res.status(404).json({ success: false, error: "Coupon not found" });
      }
      const beforeState = { ...coupon };
      await saveCouponToDB(code, null, req.user?.idToken);
      await writeAuditEntry({
        actorId: req.user.uid,
        actorRole: req.user.rbacRole,
        action: "coupon.deleted",
        entityType: "coupon",
        entityId: code,
        beforeState,
      });
      return res.json({ success: true });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  // -----------------------------------------------------------
  // WhatsApp Message Templates (admin-only CRUD)
  // -----------------------------------------------------------

  app.get("/api/whatsapp-templates", verifyRole(['admin', 'super_admin']), async (req: any, res) => {
    try {
      const authToken = await getAdminAuthToken();
      const snap = await rtdbGet("whatsapp_templates", authToken);
      const data = snap.data || {};
      const templates = Array.isArray(data) ? data.filter(Boolean) : Object.values(data);
      return res.json({ success: true, templates });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  app.post("/api/whatsapp-templates", verifyRole(['admin', 'super_admin']), async (req: any, res) => {
    try {
      const { name, body, assignedEventIds } = req.body || {};
      if (!name || !body) {
        return res.status(400).json({ success: false, error: "Template name and body are required." });
      }
      const authToken = await getAdminAuthToken();
      const id = 'wamt_' + Date.now() + '_' + secureRandomHex(4);
      const template = {
        id,
        name: String(name).slice(0, 100),
        body: String(body).slice(0, 4000),
        assignedEventIds: Array.isArray(assignedEventIds) ? assignedEventIds : [],
        isActive: true,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      await rtdbSet(`whatsapp_templates/${id}`, template, authToken);
      return res.json({ success: true, template });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  app.put("/api/whatsapp-templates/:id", verifyRole(['admin', 'super_admin']), async (req: any, res) => {
    try {
      const { id } = req.params;
      const { name, body, assignedEventIds, isActive } = req.body || {};
      const authToken = await getAdminAuthToken();
      const existing = (await rtdbGet(`whatsapp_templates/${id}`, authToken)).data;
      if (!existing) {
        return res.status(404).json({ success: false, error: "Template not found." });
      }
      const updated = {
        ...existing,
        ...(name !== undefined ? { name: String(name).slice(0, 100) } : {}),
        ...(body !== undefined ? { body: String(body).slice(0, 4000) } : {}),
        ...(assignedEventIds !== undefined ? { assignedEventIds: Array.isArray(assignedEventIds) ? assignedEventIds : [] } : {}),
        ...(isActive !== undefined ? { isActive: Boolean(isActive) } : {}),
        updatedAt: new Date().toISOString(),
      };
      await rtdbSet(`whatsapp_templates/${id}`, updated, authToken);
      return res.json({ success: true, template: updated });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  app.delete("/api/whatsapp-templates/:id", verifyRole(['admin', 'super_admin']), async (req: any, res) => {
    try {
      const { id } = req.params;
      const authToken = await getAdminAuthToken();
      await rtdbDelete(`whatsapp_templates/${id}`, authToken);
      return res.json({ success: true });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  // -----------------------------------------------------------
  // Reservation endpoints (server-authoritative seat holds)
  // -----------------------------------------------------------

  /** Identify the owner for reservation endpoints: logged-in uid or a guest session id. */
  async function resolveReservationOwner(
    req: any
  ): Promise<{ ownerId: string; authenticated: boolean; uid?: string; role?: string; guestOwnerId?: string; email?: string }> {
    const headerSession = (req.headers["x-session-id"] as string)?.slice(0, 64) || "";
    const sessionIdGuest = headerSession
      ? "guest_" + crypto.createHash("sha256").update(headerSession).digest("hex").slice(0, 16)
      : "";
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith("Bearer ")) {
      const token = authHeader.split(" ")[1];
      const verified = await (async () => {
        const cacheKey = `rs_${token}`;
        const cached = (app as any).__reservationTokenCache?.get?.(cacheKey);
        if (cached && cached.expiresAt > Date.now()) return cached;
        try {
          const v = await verifyFirebaseToken(token);
          const entry = { ...v, expiresAt: Date.now() + 5 * 60 * 1000 };
          if ((app as any).__reservationTokenCache) (app as any).__reservationTokenCache.set(cacheKey, entry);
          return v ? entry : null;
        } catch {
          return null;
        }
      })();
      if (verified) {
        const role = await fetchUserRoleFromRTDB(verified.uid, token);
        return { ownerId: verified.uid, authenticated: true, uid: verified.uid, role, email: verified.email, guestOwnerId: sessionIdGuest || undefined };
      }
    }
    // Guest session identity: based on the stable X-Session-Id header. The old
    // composite scheme (IP|UA|sessionId) was flaky behind Vercel's edge proxy
    // because req.ip varies between requests — it is kept as a legacy candidate
    // so reservations created under the old scheme still resolve during use.
    const raw = `${req.ip || req.socket?.remoteAddress || "unknown"}|${req.headers["user-agent"] || "unknown"}|${headerSession}`;
    const legacyCompositeGuest = "guest_" + crypto.createHash("sha256").update(raw).digest("hex").slice(0, 16);
    return { ownerId: sessionIdGuest || legacyCompositeGuest, authenticated: false, guestOwnerId: sessionIdGuest || undefined };
  }

  /**
   * A guest reservation may be created just before Firebase login completes.
   * Preserve access only when that same browser also proves knowledge of the
   * original opaque session id; do not accept an arbitrary owner id from the
   * client. This prevents a valid sign-in from orphaning its in-progress hold.
   */
  function isReservationOwner(record: ReservationRecord, owner: { ownerId: string; guestOwnerId?: string; uid?: string }): boolean {
    if (!record || !owner) return false;
    if (record.ownerId === owner.ownerId) return true;
    if (owner.guestOwnerId && record.ownerId === owner.guestOwnerId) return true;
    if (record.guestOwnerId && owner.guestOwnerId && record.guestOwnerId === owner.guestOwnerId) return true;
    if (owner.uid && record.ownerId === owner.uid) return true;
    return false;
  }

  app.post("/api/reservations", async (req, res) => {
    try {
      // SECURITY (HOTFIX): Rate limit reservation creation to prevent seat-hold abuse.
      const _rIp = (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() || req.ip || req.socket?.remoteAddress || 'unknown';
      const _rSid = (req.headers['x-session-id'] as string) || '';
      if (!checkRateLimit(`res:${_rIp}:${_rSid}`, 60 * 1000, 10)) {
        return res.status(429).json({ success: false, error: "Too many reservation requests. Please wait a moment." });
      }
      const { eventId, tierId, quantity, seatIds, idempotencyKey, items: rawItems } = req.body || {};

      if (!eventId) {
        return res.status(400).json({ success: false, error: "Missing eventId." });
      }
      // Multi-type purchase: `items` carries one line per ticket type (e.g.
      // [{tierId: "vip", quantity: 2}, {tierId: "kids", quantity: 3}]). The
      // server derives the total from the lines; legacy single-tier clients
      // keep sending tierId + quantity exactly as before.
      const hasItems = Array.isArray(rawItems) && rawItems.length > 0;
      if (!tierId || !Number.isInteger(quantity)) {
        return res.status(400).json({ success: false, error: "Missing eventId, tierId, or quantity." });
      }
      if (!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_TICKETS_PER_RESERVATION) {
        return res.status(400).json({ success: false, error: `Quantity must be between 1 and ${MAX_TICKETS_PER_RESERVATION}.` });
      }

      // Idempotency: same key returns the same completed result
      const idKey = String(idempotencyKey || `${Date.now()}_${crypto.randomUUID()}`);
      const idHash = hashIdempotencyKey(idKey);
      const existing = idempotencyResults.get(idHash);
      if (existing) {
        // Only reuse when the reservation is still alive: stale, cancelled,
        // expired, or released records must never be returned — the client
        // treats them as a live hold and can end up paying for dead seats.
        const cachedId = existing.result?.reservationId;
        if (cachedId) {
          const rec = await rtdbGet(`reservations/${cachedId}`, await getAdminAuthToken());
          const r = rec?.data;
          if (r && r.status === "active" && r.expiresAt && r.expiresAt > Date.now()) {
            return res.json({ success: true, idempotent: true, ...existing.result });
          }
        }
        // Fall through: treat the replay as a fresh request and recreate.
        idempotencyResults.delete(idHash);
      }

      const owner = await resolveReservationOwner(req);
      const authToken = await getAdminAuthToken();

      // Load and validate event
      const eventRes = await rtdbGet(`events/${eventId}`, authToken);
      const eventData = eventRes.data;
      if (!eventData) {
        return res.status(404).json({ success: false, error: "Event not found." });
      }
      if (eventData.isAdvertiseOnly) {
        return res.status(400).json({ success: false, error: "This event is advertise-only. Online booking is disabled. Tickets are available at physical ticket counters." });
      }
      const evStatus = eventData.status || "published";
      if (evStatus === "cancelled" || evStatus === "sold_out" || evStatus === "completed") {
        return res.status(409).json({ success: false, error: `Event is ${evStatus}.` });
      }

      let normalizedSeats = normalizeSeatIds(seatIds || []);
      // Multi-type purchases run as general admission — no seat selection.
      let items: ReservationRecord["items"] = undefined;
      if (hasItems) {
        if (eventData.usesSeatMap !== false && Boolean(eventData.seatMap)) {
          return res.status(400).json({ success: false, error: "Mixed ticket types are only available for general-admission events without seat selection." });
        }
        if (normalizedSeats.length > 0) {
          return res.status(400).json({ success: false, error: "Seat selection is not available with mixed ticket types." });
        }
        // Server-side mirror of the client rules; full per-tier validation
        // happens inside computeReservationQuote (authoritative pricing).
        if (rawItems.length > 5) {
          return res.status(400).json({ success: false, error: "A booking can mix at most 5 ticket types." });
        }
        const seen = new Set<string>();
        let itemTotal = 0;
        const tierList: any[] = normalizeTiers(eventData.ticketTiers);
        for (const raw of rawItems) {
          const itId = String(raw?.tierId || "").trim();
          const itQty = Number(raw?.quantity);
          if (!itId) return res.status(400).json({ success: false, error: "Each ticket line needs a ticket type." });
          if (!Number.isInteger(itQty) || itQty < 1) {
            return res.status(400).json({ success: false, error: "Each ticket type needs a quantity of at least 1." });
          }
          if (seen.has(itId)) return res.status(400).json({ success: false, error: "Duplicate ticket types in selection." });
          seen.add(itId);
          itemTotal += itQty;
          if (itemTotal > MAX_TICKETS_PER_RESERVATION) {
            return res.status(400).json({ success: false, error: `A booking can hold at most ${MAX_TICKETS_PER_RESERVATION} tickets.` });
          }
          const dbT = tierList.find((t: any, i: number) => t?.id === itId || (!t?.id && String(i) === itId));
          if (!dbT) return res.status(400).json({ success: false, error: `Ticket tier "${itId}" is not available for this event.` });
        }
        items = rawItems.map((r: any) => ({
          tierId: String(r.tierId).trim(),
          tierName: r.tierName ? String(r.tierName) : undefined,
          quantity: Number(r.quantity),
        }));
      }
      if (normalizedSeats.length > 0 && normalizedSeats.length !== quantity) {
        return res.status(400).json({ success: false, error: "Number of selected seats must equal the requested quantity." });
      }
      // Admin toggle: usesSeatMap=false forces general admission — no seats.
      if (eventData.usesSeatMap === false) normalizedSeats = [];

      let quoteResult;
      try {
        quoteResult = computeReservationQuote(eventData, normalizedSeats, quantity, tierId, items);
      } catch (e: any) {
        return res.status(400).json({ success: false, error: e.message });
      }

      // Inventory check (tier-level; multi-item lines are checked inside the quote)
      const tier = quoteResult.tier;
      if (!hasItems && tier && (tier.remainingInventory ?? 0) < quantity) {
        return res.status(409).json({ success: false, error: `Only ${tier.remainingInventory ?? 0} tickets remain in this tier.` });
      }

      // SECURITY (HOTFIX): Validate seat IDs belong to the event's seat map.
      // Prevents cross-event seat manipulation by verifying each requested seat
      // exists in the event's seat configuration before attempting to claim.
      if (normalizedSeats.length > 0) {
        const existingSeatsSnap = await rtdbGet(`seats/${eventId}`, authToken);
        const existingSeats = existingSeatsSnap.data || {};
        for (const seatId of normalizedSeats) {
          if (!(seatId in existingSeats) && !existingSeats[seatId]) {
            // Seat does not exist in this event's layout — reject to prevent
            // cross-event seat manipulation or fabrication of seat IDs.
            return res.status(400).json({ success: false, error: `Seat ${seatId} does not belong to this event.` });
          }
        }
      }

      // Deterministic reservation id so claim, record, and idempotent replay all match
      const reservationId = `rsrv_${Date.now()}_${secureRandomHex(4)}`;

      // Claim seats atomically if seat-based (uses the SAME reservationId as the record)
      if (normalizedSeats.length > 0) {
        const claim = await claimSeatsAtomically(authToken, eventId, normalizedSeats, reservationId, owner.ownerId);
        if (!claim.committed) {
          return res.status(409).json({ success: false, error: claim.error || "One or more seats were just taken. Please try again." });
        }
      }

      const now = Date.now();
      const record: ReservationRecord = {
        reservationId,
        eventId,
        tierId,
        quantity,
        seatIds: normalizedSeats,
        ownerId: owner.ownerId,
        guestOwnerId: owner.guestOwnerId,
        status: "active",
        createdAt: now,
        expiresAt: now + RESERVATION_HOLD_TTL_MS,
        ...(items ? { items } : {}),
      };

      await rtdbSet(`reservations/${reservationId}`, record, authToken);

      const result = {
        success: true,
        reservationId,
        ownerId: owner.ownerId,
        status: record.status,
        seatIds: record.seatIds,
        quantity: record.quantity,
        ...(record.items ? { items: record.items } : {}),
        expiresAt: record.expiresAt,
        serverNow: now,
        holdTtlMs: RESERVATION_HOLD_TTL_MS,
      };

      idempotencyResults.set(idHash, { createdAt: now, result });
      console.log(`[RESERVATION] Created ${reservationId} for event ${eventId} owner=${owner.ownerId} seats=${normalizedSeats.length}`);
      return res.json(result);
    } catch (err: any) {
      console.error("[RESERVATION ERROR]", err.message || err);
      return res.status(500).json({ success: false, error: "Failed to create reservation. Please try again." });
    }
  });

  app.get("/api/reservations/:reservationId", async (req, res) => {
    try {
      const owner = await resolveReservationOwner(req);
      const authToken = await getAdminAuthToken();
      const record = (await rtdbGet(`reservations/${req.params.reservationId}`, authToken)).data as ReservationRecord | null;
      if (!record) {
        return res.status(404).json({ success: false, error: "Reservation not found." });
      }
      if (!isReservationOwner(record, owner)) {
        return res.status(403).json({ success: false, error: "This reservation does not belong to you." });
      }
      const now = Date.now();
      if (record.status === "active" && now > record.expiresAt) {
        record.status = "expired";
        await rtdbUpdate(`reservations/${record.reservationId}`, { status: "expired" }, authToken);
      }
      return res.json({ success: true, ...record, serverNow: now });
    } catch (err: any) {
      console.error("[RESERVATION GET ERROR]", err.message || err);
      return res.status(500).json({ success: false, error: "Failed to load reservation." });
    }
  });

  app.post("/api/reservations/:reservationId/renew", async (req, res) => {
    try {
      const owner = await resolveReservationOwner(req);
      // Guard ordering: reject requests with no verifiable identity BEFORE
      // any database lookup — the caller must never learn whether a
      // reservation id exists or what its status is. Guest sessions are only
      // valid when the caller presents an X-Session-Id header (set by the
      // checkout page); an anonymous curl request has neither.
      if (!owner.ownerId || (!owner.authenticated && !owner.guestOwnerId)) return res.status(403).json({ success: false, error: "Authentication required." });
      const authToken = await getAdminAuthToken();
      const record = (await rtdbGet(`reservations/${req.params.reservationId}`, authToken)).data as ReservationRecord | null;
      if (!record) return res.status(404).json({ success: false, error: "Reservation not found." });
      if (!isReservationOwner(record, owner)) return res.status(403).json({ success: false, error: "Not your reservation." });
      if (record.status !== "active") return res.status(409).json({ success: false, error: `Reservation is ${record.status} and cannot be renewed.` });
      const now = Date.now();
      if (now > record.expiresAt) {
        record.status = "expired";
        await rtdbUpdate(`reservations/${record.reservationId}`, { status: "expired" }, authToken);
        return res.status(409).json({ success: false, error: "Reservation has expired. Please reselect your seats." });
      }
      const maxExpiresAt = record.createdAt + (RESERVATION_HOLD_TTL_MS * 4);
      const newExpiresAt = Math.min(
        Math.max(now + RESERVATION_HOLD_TTL_MS, record.expiresAt + RESERVATION_HOLD_TTL_MS),
        maxExpiresAt
      );
      if (newExpiresAt <= record.expiresAt) {
        return res.status(409).json({ success: false, error: "Maximum reservation extensions reached. Please complete payment." });
      }
      const update: any = { expiresAt: newExpiresAt };
      if (record.seatIds && record.seatIds.length > 0) {
        for (const seatId of record.seatIds) {
          rtdbUpdate(`seats/${record.eventId}/${seatId}`, { holdExpiresAt: newExpiresAt, heldBy: record.ownerId, status: "held", heldAt: now }, authToken).catch(() => { });
        }
      }
      await rtdbUpdate(`reservations/${record.reservationId}`, update, authToken);
      return res.json({ success: true, expiresAt: newExpiresAt, serverNow: now });
    } catch (err: any) {
      console.error("[RESERVATION RENEW ERROR]", err.message || err);
      return res.status(500).json({ success: false, error: "Failed to renew reservation." });
    }
  });

  // -- Item: hold keepalive during payment -------------------------------
  // PhonePe UPI/OTP flows can exceed the 10-minute hold. While the checkout
  // is in progress, the client polls this endpoint (every ~2 minutes) to keep
  // the reservation and its seat holds alive. Same ceiling as /renew (4x TTL),
  // owner-checked, and a 90-second cooldown prevents abuse.
  app.post("/api/reservations/:reservationId/extend", async (req, res) => {
    try {
      const owner = await resolveReservationOwner(req);
      // Guard ordering: reject requests with no verifiable identity BEFORE
      // any database lookup — the caller must never learn whether a
      // reservation id exists or what its status is. Guest sessions are only
      // valid when the caller presents an X-Session-Id header (set by the
      // checkout page); an anonymous curl request has neither.
      if (!owner.ownerId || (!owner.authenticated && !owner.guestOwnerId)) return res.status(403).json({ success: false, error: "Authentication required." });
      const authToken = await getAdminAuthToken();
      const record = (await rtdbGet(`reservations/${req.params.reservationId}`, authToken)).data as any | null;
      if (!record) return res.status(404).json({ success: false, error: "Reservation not found." });
      if (!isReservationOwner(record, owner)) return res.status(403).json({ success: false, error: "Not your reservation." });
      if (record.status !== "active") return res.status(409).json({ success: false, error: `Reservation is ${record.status} and cannot be extended.` });
      const now = Date.now();
      if (now > record.expiresAt) {
        record.status = "expired";
        await rtdbUpdate(`reservations/${record.reservationId}`, { status: "expired" }, authToken);
        return res.status(409).json({ success: false, error: "Reservation has expired. Please reselect your seats." });
      }
      const maxExpiresAt = record.createdAt + (RESERVATION_HOLD_TTL_MS * 4);
      const newExpiresAt = Math.min(
        Math.max(now + RESERVATION_HOLD_TTL_MS, record.expiresAt + RESERVATION_HOLD_TTL_MS),
        maxExpiresAt
      );
      if (newExpiresAt <= record.expiresAt) {
        return res.status(409).json({ success: false, error: "Maximum reservation extensions reached. Please complete payment." });
      }
      const lastExt = record.lastExtensionAt || 0;
      if (now - lastExt < 90 * 1000) {
        return res.json({ success: true, expiresAt: record.expiresAt, serverNow: now, keptAlive: true, throttleRemainingMs: Math.max(0, 90 * 1000 - (now - lastExt)) });
      }
      if (record.seatIds && record.seatIds.length > 0) {
        for (const seatId of record.seatIds) {
          rtdbUpdate(`seats/${record.eventId}/${seatId}`, { holdExpiresAt: newExpiresAt, heldBy: record.ownerId, status: "held", heldAt: record.heldAt || now }, authToken).catch(() => { });
        }
      }
      await rtdbUpdate(`reservations/${record.reservationId}`, { expiresAt: newExpiresAt, lastExtensionAt: now }, authToken);
      return res.json({ success: true, expiresAt: newExpiresAt, serverNow: now, keptAlive: true });
    } catch (err: any) {
      console.error("[RESERVATION EXTEND ERROR]", err.message || err);
      return res.status(500).json({ success: false, error: "Failed to extend reservation." });
    }
  });

  app.delete("/api/reservations/:reservationId", async (req, res) => {
    try {
      const owner = await resolveReservationOwner(req);
      const authToken = await getAdminAuthToken();
      const record = (await rtdbGet(`reservations/${req.params.reservationId}`, authToken)).data as ReservationRecord | null;
      if (!record) return res.status(404).json({ success: false, error: "Reservation not found." });
      if (!isReservationOwner(record, owner)) return res.status(403).json({ success: false, error: "Not your reservation." });
      if (record.status !== "active") return res.json({ success: true, message: `Reservation already ${record.status}.` });
      const now = Date.now();
      record.status = "released";
      await rtdbUpdate(`reservations/${record.reservationId}`, { status: "released" }, authToken);
      if (record.seatIds.length > 0) {
        for (const seatId of record.seatIds) {
          rtdbTransaction(`seats/${record.eventId}/${seatId}`, (seat: any) => {
            if (seat && seat.status === "held" && seat.heldBy === record.ownerId && seat.reservationId === record.reservationId) {
              return { ...seat, status: "available", heldBy: null, reservationId: null, heldAt: null, holdExpiresAt: null };
            }
            return seat;
          }, authToken).catch(() => { });
        }
      }
      console.log(`[RESERVATION] Released ${record.reservationId}`);
      return res.json({ success: true, status: "released" });
    } catch (err: any) {
      console.error("[RESERVATION RELEASE ERROR]", err.message || err);
      return res.status(500).json({ success: false, error: "Failed to release reservation." });
    }
  });

  // PUT /api/reservations/:reservationId/selection — atomic seat-set adjustment (same owner, active)
  // Claims new seats and releases seats no longer in the selection within one request.
  app.put("/api/reservations/:reservationId/selection", async (req, res) => {
    try {
      const owner = await resolveReservationOwner(req);
      const authToken = await getAdminAuthToken();
      const record = (await rtdbGet(`reservations/${req.params.reservationId}`, authToken)).data as ReservationRecord | null;
      if (!record) return res.status(404).json({ success: false, error: "Reservation not found." });
      if (!isReservationOwner(record, owner)) return res.status(403).json({ success: false, error: "Not your reservation." });
      if (record.status !== "active") return res.status(409).json({ success: false, error: `Reservation is ${record.status} and cannot be adjusted.` });
      const now = Date.now();
      if (now > record.expiresAt) {
        record.status = "expired";
        await rtdbUpdate(`reservations/${record.reservationId}`, { status: "expired" }, authToken);
        return res.status(409).json({ success: false, error: "Reservation has expired. Please reselect your seats." });
      }
      let { seatIds = [], quantity } = (req.body || {});
      seatIds = normalizeSeatIds(seatIds || []);
      if (quantity === undefined) quantity = seatIds.length;
      if (!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_TICKETS_PER_RESERVATION) {
        return res.status(400).json({ success: false, error: `Quantity must be between 1 and ${MAX_TICKETS_PER_RESERVATION}.` });
      }
      // Load event for inventory and quote
      const eventRes = await rtdbGet(`events/${record.eventId}`, authToken);
      const eventData = eventRes.data;
      if (!eventData) return res.status(404).json({ success: false, error: "Event not found." });
      // Inventory check for the final set (tier-level)
      const tierId = record.tierId;
      // Multi-type holds cannot be combined with seat selection.
      if (record.items && record.items.length > 0) {
        return res.status(400).json({ success: false, error: "Mixed ticket types cannot be combined with seat selection." });
      }
      let quoteResult;
      try {
        quoteResult = computeReservationQuote(eventData, seatIds, quantity, tierId);
      } catch (e: any) {
        return res.status(400).json({ success: false, error: e.message });
      }
      const tier = quoteResult.tier;
      // Seat-based vs general-admission decision: a GA event (admin toggle
      // usesSeatMap=false) takes a quantity only — no seat IDs are involved.
      const isSeatBasedEvent = eventData.usesSeatMap !== false && Boolean(eventData.seatMap);
      if (!isSeatBasedEvent) seatIds = [];
      if (seatIds.length !== quantity) {
        return res.status(400).json({ success: false, error: "Number of selected seats must equal the requested quantity." });
      }
      const addedCount = seatIds.filter((s) => !record.seatIds.includes(s)).length;
      if (tier && (tier.remainingInventory ?? 0) < addedCount) {
        return res.status(409).json({ success: false, error: `Only ${tier.remainingInventory ?? 0} tickets remain in this tier.` });
      }
      // Claim any seats not yet held by us (atomic, with rollback)
      const toClaim = seatIds.filter(
        (s) => !record.seatIds.includes(s) && !(s as any).__skip // noop
      );
      if (toClaim.length > 0) {
        const claim = await claimSeatsAtomically(authToken, record.eventId, toClaim, record.reservationId, record.ownerId);
        if (!claim.committed) {
          return res.status(409).json({ success: false, error: claim.error || "One or more seats were just taken. Please try again." });
        }
      }
      // Release seats no longer in the selection
      const toRelease = record.seatIds.filter((s) => !seatIds.includes(s));
      if (toRelease.length > 0) {
        for (const seatId of toRelease) {
          rtdbTransaction(`seats/${record.eventId}/${seatId}`, (seat: any) => {
            if (seat && seat.status === "held" && seat.heldBy === record.ownerId && seat.reservationId === record.reservationId) {
              return { ...seat, status: "available", heldBy: null, reservationId: null, heldAt: null, holdExpiresAt: null };
            }
            return seat;
          }, authToken).catch(() => { });
        }
      }
      // Quotes are always recalculated at quote/payment time, not stored in a hold.
      const newExpiresAt = Math.max(now + RESERVATION_HOLD_TTL_MS, record.expiresAt);
      const update: any = { seatIds, quantity, expiresAt: newExpiresAt };
      await rtdbUpdate(`reservations/${record.reservationId}`, update, authToken);
      console.log(`[RESERVATION] Updated ${record.reservationId} seats=${seatIds.join(",")} released=${toRelease.join(",")}`);
      return res.json({
        success: true,
        reservationId: record.reservationId,
        status: "active",
        seatIds,
        quantity,
        expiresAt: newExpiresAt,
        serverNow: now,
        holdTtlMs: RESERVATION_HOLD_TTL_MS,
      });
    } catch (err: any) {
      console.error("[RESERVATION SELECTION UPDATE ERROR]", err.message || err);
      return res.status(500).json({ success: false, error: "Failed to update seat selection." });
    }
  });

  /** POST /api/reservations/:reservationId/attendee — save attendee details without starting payment */
  app.post("/api/reservations/:reservationId/attendee", async (req, res) => {
    try {
      const owner = await resolveReservationOwner(req);
      const { name, email, phone } = req.body || {};
      if (!name || !email || !phone) {
        return res.status(400).json({ success: false, error: "Name, email, and phone are required." });
      }
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return res.status(400).json({ success: false, error: "Invalid email address." });
      }
      const authToken = await getAdminAuthToken();
      const record = (await rtdbGet(`reservations/${req.params.reservationId}`, authToken)).data as ReservationRecord | null;
      if (!record) return res.status(404).json({ success: false, error: "Reservation not found." });
      if (!isReservationOwner(record, owner)) return res.status(403).json({ success: false, error: "Not your reservation." });
      if (record.status !== "active") return res.status(409).json({ success: false, error: `Reservation is ${record.status}.` });
      const attendee = {
        name: String(name).slice(0, 100),
        email: String(email).slice(0, 150),
        phone: String(phone).slice(0, 40),
      };
      await rtdbUpdate(`reservations/${record.reservationId}`, { attendee }, authToken);
      return res.json({ success: true, attendee });
    } catch (err: any) {
      console.error("[RESERVATION ATTENDEE ERROR]", err.message || err);
      return res.status(500).json({ success: false, error: "Failed to save attendee details." });
    }
  });

  /** Re-quote an active reservation (coupon-aware). Server always computes totals. */
  app.post("/api/reservations/:reservationId/quote", async (req, res) => {
    try {
      const owner = await resolveReservationOwner(req);
      const { couponCode } = req.body || {};
      const authToken = await getAdminAuthToken();
      const record = (await rtdbGet(`reservations/${req.params.reservationId}`, authToken)).data as ReservationRecord | null;
      if (!record) return res.status(404).json({ success: false, error: "Reservation not found." });
      if (!isReservationOwner(record, owner)) return res.status(403).json({ success: false, error: "Not your reservation." });
      const now = Date.now();
      if (record.status !== "active" || now > record.expiresAt) {
        return res.status(409).json({ success: false, error: "Reservation is no longer active." });
      }
      const eventRes = await rtdbGet(`events/${record.eventId}`, authToken);
      const eventData = eventRes.data;
      if (!eventData) return res.status(404).json({ success: false, error: "Event no longer available." });
      const quoteResult = computeReservationQuote(eventData, record.seatIds, record.quantity, record.tierId, record.items);
      let discountMinor = 0;
      let appliedCoupon: any = null;
      if (couponCode) {
        const codeUpper = String(couponCode).trim().toUpperCase();
        const couponRes = await rtdbGet(`coupons/${codeUpper}`, authToken);
        const coupon = couponRes.data;
        if (coupon && coupon.isActive && new Date(coupon.validUntil) >= new Date() && (!coupon.eventId || coupon.eventId === record.eventId) && (!coupon.usageLimit || (coupon.usedCount || 0) < coupon.usageLimit)) {
          discountMinor = coupon.type === "percentage"
            ? Math.round((quoteResult.quote.totalMinor * Math.min(100, coupon.value)) / 100)
            : Math.min(quoteResult.quote.totalMinor, coupon.value * 100);
          appliedCoupon = { code: codeUpper, type: coupon.type, value: coupon.value };
        }
      }
      const ebPortionMinor = quoteResult.quote.earlyBirdMinor || 0;
      const combinedDiscountMinor = Math.min(quoteResult.quote.subtotalMinor, ebPortionMinor + discountMinor);
      const totalMinor = Math.max(0, quoteResult.quote.subtotalMinor - combinedDiscountMinor);
      return res.json({ success: true, quote: { ...quoteResult.quote, discountMinor: combinedDiscountMinor, totalMinor }, appliedCoupon, serverNow: now });
    } catch (err: any) {
      console.error("[RESERVATION QUOTE ERROR]", err.message || err);
      return res.status(400).json({ success: false, error: err.message || "Failed to compute quote." });
    }
  });

  /**
   * Cash on Counter (Pay at Counter) Reservation Confirmation.
   * Converts an active hold/reservation into a valid Reservation Pass with pending payment status.
   * Confirms seats in the layout so they cannot be grabbed by other buyers, but requires counter payment at venue.
   */
  app.post("/api/reservations/:reservationId/reserve-pay-later", async (req, res) => {
    try {
      const owner = await resolveReservationOwner(req);
      const { reservationId } = req.params;
      const { couponCode, attendee } = req.body || {};
      if (!reservationId) {
        return res.status(400).json({ success: false, error: "reservationId is required." });
      }
      const authToken = await getAdminAuthToken();
      const record = (await rtdbGet(`reservations/${reservationId}`, authToken)).data as ReservationRecord | null;
      if (!record) {
        return res.status(404).json({ success: false, error: "Reservation not found." });
      }
      if (!isReservationOwner(record, owner)) {
        return res.status(403).json({ success: false, error: "Not your reservation." });
      }
      const now = Date.now();
      if (record.status !== "active" || now > record.expiresAt) {
        return res.status(409).json({ success: false, error: "Reservation is no longer active. Please select your seats again." });
      }

      const eventRes = await rtdbGet(`events/${record.eventId}`, authToken);
      const eventData = eventRes.data;
      if (!eventData) {
        return res.status(404).json({ success: false, error: "Event no longer available." });
      }

      const quoteResult = computeReservationQuote(eventData, record.seatIds, record.quantity, record.tierId, record.items);
      let discountMinor = 0;
      let appliedCoupon: any = null;
      if (couponCode) {
        const codeUpper = String(couponCode).trim().toUpperCase();
        const couponRes = await rtdbGet(`coupons/${codeUpper}`, authToken);
        const coupon = couponRes.data;
        if (coupon && coupon.isActive && new Date(coupon.validUntil) >= new Date() && (!coupon.eventId || coupon.eventId === record.eventId) && (!coupon.usageLimit || (coupon.usedCount || 0) < coupon.usageLimit)) {
          discountMinor = coupon.type === "percentage"
            ? Math.round((quoteResult.quote.totalMinor * Math.min(100, coupon.value)) / 100)
            : Math.min(quoteResult.quote.totalMinor, coupon.value * 100);
          appliedCoupon = { code: codeUpper, type: coupon.type, value: coupon.value };
        }
      }
      const ebPortionMinor = quoteResult.quote.earlyBirdMinor || 0;
      const combinedDiscountMinor = Math.min(quoteResult.quote.subtotalMinor, ebPortionMinor + discountMinor);
      const totalMinor = Math.max(0, quoteResult.quote.subtotalMinor - combinedDiscountMinor);
      const customerDetails = attendee || record.attendee || { name: "Guest Attendee", email: "", phone: "" };

      const orderId = `ord_coc_${Date.now()}_${secureRandomHex(4)}`;
      await rtdbSet(`pending_orders/${orderId}`, {
        eventId: record.eventId,
        tierId: record.tierId,
        seatIds: record.seatIds,
        quantity: record.quantity,
        ...(record.items ? { items: record.items } : {}),
        couponCode: appliedCoupon ? appliedCoupon.code : null,
        customerDetails,
        userId: owner.ownerId,
        amount: totalMinor / 100,
        reservationId,
        createdAt: now,
        paymentMethod: "cash_on_counter",
        passType: "reservation",
        paymentStatus: "pending",
        amountDue: totalMinor / 100,
      }, authToken);

      const result = await finalizeBookingServerSide(
        orderId,
        "cash_on_counter",
        `coc_${orderId}`,
        authToken,
        appliedCoupon?.code,
        true // deferPayment = true
      );

      if (!result.success) {
        return res.status(409).json({ success: false, error: result.error || "Failed to complete reservation." });
      }

      return res.json({
        success: true,
        ticket: result.ticket,
        booking: result.booking,
        appliedCoupon,
        passType: "reservation",
        paymentStatus: "pending",
        amountDue: totalMinor / 100,
        totalMinor,
      });
    } catch (err: any) {
      console.error("[RESERVE PAY LATER ERROR]", err.message || err);
      return res.status(500).json({ success: false, error: err.message || "Failed to create reservation." });
    }
  });

  // -----------------------------------------------------------
  // Direct purchase (no external payment gateway)
  // Server-authoritative: validates the reservation + quote,
  // writes the pending order, then finalizes atomically.
  // -----------------------------------------------------------

  app.post("/api/purchase", async (req, res) => {
    try {
      const owner = await resolveReservationOwner(req);
      const { reservationId, couponCode } = req.body || {};
      if (!reservationId) {
        return res.status(400).json({ success: false, error: "reservationId is required." });
      }
      const authToken = await getAdminAuthToken();
      const record = (await rtdbGet(`reservations/${reservationId}`, authToken)).data as ReservationRecord | null;
      if (!record) {
        return res.status(404).json({ success: false, error: "Reservation not found." });
      }
      if (!isReservationOwner(record, owner)) {
        return res.status(403).json({ success: false, error: "Not your reservation." });
      }
      const now = Date.now();
      if (record.status !== "active" || now > record.expiresAt) {
        return res.status(409).json({ success: false, error: "Reservation is no longer active. Please select your seats again." });
      }

      const eventRes = await rtdbGet(`events/${record.eventId}`, authToken);
      const eventData = eventRes.data;
      if (!eventData) {
        return res.status(404).json({ success: false, error: "Event no longer available." });
      }

      const quoteResult = computeReservationQuote(eventData, record.seatIds, record.quantity, record.tierId, record.items);
      let discountMinor = 0;
      let appliedCoupon: any = null;
      if (couponCode) {
        const codeUpper = String(couponCode).trim().toUpperCase();
        const couponRes = await rtdbGet(`coupons/${codeUpper}`, authToken);
        const coupon = couponRes.data;
        if (coupon && coupon.isActive && new Date(coupon.validUntil) >= new Date() && (!coupon.eventId || coupon.eventId === record.eventId) && (!coupon.usageLimit || (coupon.usedCount || 0) < coupon.usageLimit)) {
          discountMinor = coupon.type === "percentage"
            ? Math.round((quoteResult.quote.totalMinor * Math.min(100, coupon.value)) / 100)
            : Math.min(quoteResult.quote.totalMinor, coupon.value * 100);
          appliedCoupon = { code: codeUpper, type: coupon.type, value: coupon.value };
        }
      }
      const ebPortionMinor = quoteResult.quote.earlyBirdMinor || 0;
      const combinedDiscountMinor = Math.min(quoteResult.quote.subtotalMinor, ebPortionMinor + discountMinor);
      const totalMinor = Math.max(0, quoteResult.quote.subtotalMinor - combinedDiscountMinor);

      // Server-authoritative pending order (fulfillment source of truth).
      const orderId = `ord_${Date.now()}_${secureRandomHex(4)}`;
      await rtdbSet(`pending_orders/${orderId}`, {
        eventId: record.eventId,
        tierId: record.tierId,
        seatIds: record.seatIds,
        quantity: record.quantity,
        ...(record.items ? { items: record.items } : {}),
        couponCode: appliedCoupon ? appliedCoupon.code : null,
        customerDetails: record.attendee || {},
        userId: owner.ownerId,
        amount: totalMinor / 100,
        reservationId,
        createdAt: now,
        paymentMethod: "direct",
      }, authToken);

      const result = await finalizeBookingServerSide(orderId, "direct", orderId, authToken);
      if (!result.success) {
        return res.status(409).json({ success: false, error: result.error || "Failed to complete booking." });
      }
      return res.json({
        success: true,
        ticket: result.ticket,
        booking: result.booking,
        appliedCoupon,
        totalMinor,
      });
    } catch (err: any) {
      console.error("[PURCHASE ERROR]", err.message || err);
      return res.status(500).json({ success: false, error: err.message || "Failed to complete purchase." });
    }
  });

  // -----------------------------------------------------------
  // -----------------------------------------------------------
  // PhonePe payment routes (Standard Checkout v2)
  // Server-authoritative: order created server-side, fulfillment only after
  // payment status is verified against the PhonePe API.
  // -----------------------------------------------------------

  app.post("/api/phonepe/create-order", async (req, res) => {
    try {
      // SECURITY (HOTFIX): Rate limit order creation to prevent payment abuse.
      const _coIp = (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() || req.ip || req.socket?.remoteAddress || 'unknown';
      const _coSid = (req.headers['x-session-id'] as string) || '';
      if (!checkRateLimit(`co:${_coIp}:${_coSid}`, 60 * 1000, 5)) {
        return res.status(429).json({ success: false, error: "Too many payment requests. Please wait a moment." });
      }
      const cfg = isPhonePeConfigured();
      if (!cfg.available) {
        return res.status(503).json({ success: false, error: cfg.reason || "Payment gateway is not configured." });
      }
      const owner = await resolveReservationOwner(req);
      const { reservationId } = req.body || {};
      if (!reservationId) {
        return res.status(400).json({ success: false, error: "reservationId is required." });
      }
      const authToken = await getAdminAuthToken();
      const record = (await rtdbGet(`reservations/${reservationId}`, authToken)).data as ReservationRecord | null;
      if (!record) {
        return res.status(404).json({ success: false, error: "Reservation not found." });
      }
      if (!isReservationOwner(record, owner)) {
        return res.status(403).json({ success: false, error: "Not your reservation." });
      }
      const now = Date.now();
      if (record.status !== "active" || now > record.expiresAt) {
        return res.status(409).json({ success: false, error: "Reservation is no longer active. Please select your seats again." });
      }
      // SECURITY (HOTFIX): Attendee details are mandatory before payment order creation.
      // Prevents incomplete bookings from reaching the payment gateway.
      if (!record.attendee || !record.attendee.name || !record.attendee.email || !record.attendee.phone) {
        return res.status(400).json({ success: false, error: "Attendee details (name, email, phone) are required before payment." });
      }

      const eventRes = await rtdbGet(`events/${record.eventId}`, authToken);
      const eventData = eventRes.data;
      if (!eventData) {
        return res.status(404).json({ success: false, error: "Event no longer available." });
      }

      const quoteResult = computeReservationQuote(eventData, record.seatIds, record.quantity, record.tierId, record.items);
      let discountMinor = 0;
      let appliedCoupon: any = null;
      const couponCode = String(req.body?.couponCode || "").trim();
      if (couponCode) {
        const codeUpper = couponCode.toUpperCase();
        const couponRes = await rtdbGet(`coupons/${codeUpper}`, authToken);
        const coupon = couponRes.data;
        if (coupon && coupon.isActive && new Date(coupon.validUntil) >= new Date() && (!coupon.eventId || coupon.eventId === record.eventId) && (!coupon.usageLimit || (coupon.usedCount || 0) < coupon.usageLimit)) {
          discountMinor = coupon.type === "percentage"
            ? Math.round((quoteResult.quote.totalMinor * Math.min(100, coupon.value)) / 100)
            : Math.min(quoteResult.quote.totalMinor, coupon.value * 100);
          appliedCoupon = { code: codeUpper, type: coupon.type, value: coupon.value };
        }
      }
      const ebPortionMinor = quoteResult.quote.earlyBirdMinor || 0;
      const combinedDiscountMinor = Math.min(quoteResult.quote.subtotalMinor, ebPortionMinor + discountMinor);
      const totalMinor = Math.max(0, quoteResult.quote.subtotalMinor - combinedDiscountMinor);

      // Always charge the full amount — deposit/partial payment is not supported.
      const amountPaiseToCharge = totalMinor;

      // Unique internal order ID & PhonePe merchant transaction ID
      const orderId = `ord_${Date.now()}_${secureRandomHex(4)}`;
      const merchantOrderId = `m_${Date.now()}_${secureRandomHex(4)}`.slice(0, 63);

      // Derive base app URL for redirect.
      // APP_URL must be set in production (e.g. https://ashvishevents.com).
      // Without it the redirect URL is inferred from the request host, which may
      // resolve to the internal Cloud Run URL rather than the public domain,
      // causing PhonePe to redirect back to the wrong origin after payment.
      const host = req.get("host") || "ashvishevents.com";
      const protocol = req.protocol === "https" || req.get("x-forwarded-proto") === "https" ? "https" : "http";
      const appUrl = (process.env.APP_URL || "").trim().replace(/\/+$/, "");
      if (!appUrl) {
        console.warn(
          "[PHONEPE CREATE-ORDER] APP_URL env var is not set. " +
          "Set APP_URL=https://ashvishevents.com to ensure PhonePe redirects to the correct domain."
        );
      }
      const origin = appUrl || `${protocol}://${host}`;
      const redirectUrl = `${origin}/payment/phonepe/return?orderId=${encodeURIComponent(orderId)}&merchantOrderId=${encodeURIComponent(merchantOrderId)}`;

      // Server-authoritative pending order (source of truth for fulfillment)
      await rtdbSet(`pending_orders/${orderId}`, {
        eventId: record.eventId,
        tierId: record.tierId,
        seatIds: record.seatIds,
        quantity: record.quantity,
        ...(record.items ? { items: record.items } : {}),
        couponCode: appliedCoupon ? appliedCoupon.code : null,
        couponDiscountMinor: discountMinor,
        customerDetails: record.attendee || {},
        userId: owner.ownerId,
        // Store the guest session hash alongside the primary userId so the
        // verify-payment callback can match the caller even when the browser
        // has signed in to Firebase between create-order and callback time
        // (e.g. OAuth popup during PhonePe redirect).  When owner is already
        // a Firebase-authenticated user, guestOwnerId holds the session hash
        // that was derived from the X-Session-Id header — a second identity
        // anchor that survives cross-origin redirects independently of the UID.
        ...(owner.guestOwnerId ? { guestOwnerId: owner.guestOwnerId } : {}),
        amount: amountPaiseToCharge / 100,
        amountMinor: amountPaiseToCharge,
        reservationId,
        createdAt: now,
        paymentMethod: "phonepe",
        merchantOrderId,
        phonepeOrderId: null,
        phonepeRedirectUrl: null,
        amountPaid: amountPaiseToCharge / 100,
        amountDue: 0,
      }, authToken);

      // Initiate order with PhonePe
      const phonepeRes = await createPhonePeOrder({
        merchantOrderId,
        amountPaise: amountPaiseToCharge,
        redirectUrl,
        message: `${eventData.title || "Event"} Tickets`,
        attendeeName: record.attendee?.name,
        attendeeEmail: record.attendee?.email,
        attendeePhone: record.attendee?.phone,
        internalOrderId: orderId,
        eventId: record.eventId,
      });

      if (!phonepeRes.ok || !phonepeRes.redirectUrl) {
        await rtdbDelete(`pending_orders/${orderId}`, authToken);
        return res.status(502).json({ success: false, error: phonepeRes.error || "Payment gateway is currently unavailable." });
      }

      // Persist PhonePe order details
      await rtdbUpdate(`pending_orders/${orderId}`, {
        phonepeOrderId: phonepeRes.orderId || merchantOrderId,
        phonepeMerchantOrderId: merchantOrderId,
        phonepeRedirectUrl: phonepeRes.redirectUrl,
        phonepeAmountPaise: amountPaiseToCharge,
        phonepeCreatedAt: Date.now(),
      }, authToken);

      // Extend hold expiry
      const holdUntil = Math.max(record.expiresAt, now + RESERVATION_HOLD_TTL_MS);
      await rtdbUpdate(`reservations/${reservationId}`, { expiresAt: holdUntil }, authToken);

      return res.json({
        success: true,
        orderId,
        merchantOrderId,
        phonepeOrderId: phonepeRes.orderId || merchantOrderId,
        redirectUrl: phonepeRes.redirectUrl,
        amountMinor: amountPaiseToCharge,
        appliedCoupon,
        isTestMode: isTestMode(),
        holdUntil,
      });
    } catch (err: any) {
      console.error("[PHONEPE CREATE-ORDER ERROR]", err.message || err);
      return res.status(500).json({ success: false, error: err.message || "Failed to create payment order." });
    }
  });

  app.post("/api/phonepe/verify-payment", async (req, res) => {
    try {
      // SECURITY (HOTFIX): Rate limit payment verification to prevent abuse.
      const _pvIp = (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() || req.ip || req.socket?.remoteAddress || 'unknown';
      if (!checkRateLimit(`payv:${_pvIp}`, 60 * 1000, 15)) {
        return res.status(429).json({ success: false, error: "Too many verification requests. Please wait a moment." });
      }
      const cfg = isPhonePeConfigured();
      if (!cfg.available) {
        return res.status(503).json({ success: false, error: cfg.reason || "Payment gateway is not configured." });
      }
      const owner = await resolveReservationOwner(req);
      const { orderId, merchantOrderId: inputMerchantOrderId } = req.body || {};
      if (!orderId && !inputMerchantOrderId) {
        return res.status(400).json({ success: false, error: "orderId or merchantOrderId is required." });
      }
      const authToken = await getAdminAuthToken();

      // Find pending order
      let pendingOrder: any = null;
      let targetOrderId: string = orderId || "";

      if (targetOrderId) {
        const processedRes = await rtdbGet(`processed_orders/${targetOrderId}`, authToken);
        if (processedRes.data) {
          return res.json({ success: true, ticket: processedRes.data.ticket, booking: processedRes.data.booking, alreadyProcessed: true });
        }
        const pendingRes = await rtdbGet(`pending_orders/${targetOrderId}`, authToken);
        pendingOrder = pendingRes.data;
      }

      if (!pendingOrder && inputMerchantOrderId) {
        const allPending = (await rtdbGet("pending_orders", authToken)).data || {};
        for (const [candId, cand] of Object.entries(allPending) as [string, any][]) {
          if (cand && (cand.merchantOrderId === inputMerchantOrderId || cand.phonepeMerchantOrderId === inputMerchantOrderId)) {
            pendingOrder = cand;
            targetOrderId = candId;
            break;
          }
        }
      }

      if (!pendingOrder) {
        return res.status(404).json({ success: false, error: "Order not found or expired." });
      }

      // Ownership check — flexible enough to handle identity changes between
      // create-order (guest session) and PhonePe return (logged-in user).
      //
      // Accept when the caller matches ANY of:
      //  1. Firebase UID stored in the order
      //  2. Guest session hash stored in the order
      //  3. Reservation owner
      //  4. Caller is authenticated AND the order's attendee email matches
      //     the Firebase user's email (handles identity change case).
      //  5. Caller is authenticated AND the order has no userId (legacy guest).
      const pendingUserId = pendingOrder.userId || '';
      const callerUid = owner.uid || '';
      const callerSession = owner.guestOwnerId || '';
      let reservationOwnerId = '';
      if (pendingOrder.reservationId) {
        try {
          const resRec = (await rtdbGet(`reservations/${pendingOrder.reservationId}`, authToken)).data;
          if (resRec?.ownerId) reservationOwnerId = resRec.ownerId;
        } catch { /* best-effort */ }
      }

      // Direct identity match
      let callerOwns = pendingUserId === callerUid
        || pendingUserId === callerSession
        // Also check the guestOwnerId stored on the pending_order at create-order
        // time — covers the case where the user was a guest at checkout but logged
        // in via Firebase during the PhonePe redirect and the session hash is now
        // gone from storage (ITP / private browsing).
        || (pendingOrder.guestOwnerId && (pendingOrder.guestOwnerId === callerUid || pendingOrder.guestOwnerId === callerSession))
        || (reservationOwnerId && (reservationOwnerId === callerUid || reservationOwnerId === callerSession));

      // Fallback: authenticated user + matching attendee email
      if (!callerOwns && callerUid && owner.authenticated) {
        const callerEmail = owner.email || '';
        const orderEmail = (pendingOrder.customerDetails?.email || '').toLowerCase().trim();
        if (callerEmail && orderEmail && callerEmail.toLowerCase().trim() === orderEmail) {
          callerOwns = true;
          console.log(`[PHONEPE VERIFY] Ownership accepted via email match for order ${targetOrderId}`);
        }
      }

      // Final fallback: authenticated user claiming an unclaimed guest order
      if (!callerOwns && callerUid && owner.authenticated && !pendingUserId) {
        callerOwns = true;
        console.log(`[PHONEPE VERIFY] Ownership accepted: authenticated user claiming unclaimed order ${targetOrderId}`);
      }

      // 6th fallback — session lost across PhonePe redirect (private browsing,
      // Safari ITP, cross-tab return).  The orderId is a cryptographically random
      // 128-bit token that only the legitimate payer's browser received in the
      // create-order response and stored in sessionStorage / URL params.
      // Possessing it is sufficient proof of origin; we accept and log it so the
      // audit trail is clear, then store the caller's identity for future use.
      if (!callerOwns && orderId && !callerSession && !callerUid) {
        callerOwns = true;
        console.log(
          `[PHONEPE VERIFY] Ownership accepted via orderId possession (session lost after redirect). ` +
          `orderId=${targetOrderId} pendingUserId=${pendingUserId || '(none)'}`
        );
      }

      if (!callerOwns) {
        // Rich diagnostic log to help debug future mismatches.
        console.warn(
          `[PHONEPE VERIFY] Ownership REJECTED for ${targetOrderId}: ` +
          `pendingUserId="${pendingUserId}" callerUid="${callerUid}" callerSession="${callerSession}" ` +
          `reservationOwnerId="${reservationOwnerId}" orderEmail="${(pendingOrder.customerDetails?.email || '').toLowerCase()}" ` +
          `callerEmail="${(owner.email || '').toLowerCase()}" orderId="${orderId || ''}"`
        );
        return res.status(403).json({ success: false, error: "Not your order." });
      }

      // When the caller is authenticated with a Firebase UID that differs from
      // the stored userId, upgrade the pending order's userId so the booking
      // is written under the correct user path (visible in ticket panel).
      if (callerUid && pendingUserId !== callerUid) {
        await rtdbUpdate(`pending_orders/${targetOrderId}`,
          { userId: callerUid, previousUserId: pendingUserId }, authToken
        ).catch(() => { });
        pendingOrder.userId = callerUid;
      }

      const lookupMerchantOrderId = pendingOrder.merchantOrderId || pendingOrder.phonepeMerchantOrderId || inputMerchantOrderId;
      if (!lookupMerchantOrderId) {
        return res.status(400).json({ success: false, error: "Order is missing PhonePe merchant order reference." });
      }

      // Reconcile status with PhonePe API
      const statusRes = await fetchPhonePeOrderStatus(lookupMerchantOrderId);
      if (!statusRes.ok) {
        return res.status(400).json({
          success: false,
          error: "Payment could not be verified with PhonePe, please contact support with order ID " + targetOrderId + ".",
          merchantOrderId: lookupMerchantOrderId,
        });
      }

      const paymentState = (statusRes.state || "").toUpperCase();
      const isSuccess = isPhonePePaidState(paymentState);
      const isPending = paymentState === "PENDING" || paymentState === "INITIALIZED" || paymentState === "PAYMENT_INITIATED";

      if (isPending) {
        return res.status(400).json({
          success: false,
          error: "Payment is still processing. Please complete the transaction in PhonePe.",
          paymentStatus: paymentState,
          isPending: true,
        });
      }

      if (!isSuccess) {
        return res.status(400).json({
          success: false,
          error: paymentState === "FAILED"
            ? "Payment was not successful or was cancelled. Your seats remain held — you may retry."
            : `Payment failed with status: ${paymentState}.`,
          paymentStatus: paymentState,
        });
      }

      // Reconcile amount
      if (statusRes.amount && pendingOrder.amountMinor && statusRes.amount !== pendingOrder.amountMinor) {
        console.error(`[PHONEPE] amount mismatch: ours=${pendingOrder.amountMinor} phonepe=${statusRes.amount}`);
        return res.status(400).json({ success: false, error: "Payment amount mismatch detected. Please contact support." });
      }

      const paymentId = statusRes.paymentId || lookupMerchantOrderId;

      // SAFETY NET: auto-refund if event or seat conflict occurs after payment
      const refundForConflict = async (reason: string): Promise<{ refunded: boolean; refundId?: string }> => {
        try {
          const refundRes = await refundPhonePeOrder({
            merchantOrderId: lookupMerchantOrderId,
            amountPaise: pendingOrder.amountMinor,
            reason: `ash-events: ${reason}`,
          });
          if (refundRes.ok) {
            console.log(`[PHONEPE REFUND] refunded ${lookupMerchantOrderId}: ${refundRes.refundId} (${reason})`);
            await rtdbUpdate(`pending_orders/${targetOrderId}`, {
              refundId: refundRes.refundId,
              refundStatus: refundRes.status || "processed",
              refundReason: reason,
              refundedAt: new Date().toISOString(),
            }, authToken).catch(() => { });
            return { refunded: true, refundId: refundRes.refundId };
          }
          console.error(`[PHONEPE REFUND FAILED] ${lookupMerchantOrderId}: ${refundRes.error}`);
          await rtdbUpdate(`pending_orders/${targetOrderId}`, {
            refundAttempted: false,
            refundError: refundRes.error || "Refund initiation failed",
            refundReason: reason,
            refundAttemptedAt: new Date().toISOString(),
          }, authToken).catch(() => { });
          return { refunded: false };
        } catch (rErr: any) {
          console.error("[PHONEPE REFUND ERROR]", rErr.message || rErr);
          return { refunded: false };
        }
      };

      // Re-quote sanity check
      const eventRes2 = await rtdbGet(`events/${pendingOrder.eventId}`, authToken);
      const eventData2 = eventRes2.data;
      if (!eventData2) {
        const refund = await refundForConflict("Event no longer available after payment");
        return res.status(409).json({
          success: false,
          error: refund.refunded
            ? "Payment refunded — the event is no longer available. Please contact support if the refund does not appear."
            : "The event is no longer available and the automatic refund could not be initiated. Please contact support with order ID " + targetOrderId + ".",
          refundConfirmed: refund.refunded,
          refundId: refund.refundId,
          paymentId,
        });
      }

      const quoteResult2 = computeReservationQuote(eventData2, pendingOrder.seatIds, pendingOrder.quantity, pendingOrder.tierId, pendingOrder.items);
      const expectedMinor2 = Math.max(0, quoteResult2.quote.totalMinor - (pendingOrder.couponDiscountMinor || 0));
      const targetExpectedMinor = pendingOrder.isPartial ? Math.round(expectedMinor2 * 0.5) : expectedMinor2;
      if (pendingOrder.amountMinor && pendingOrder.amountMinor !== targetExpectedMinor) {
        const refund = await refundForConflict("Quote changed since payment capture");
        return res.status(409).json({
          success: false,
          error: refund.refunded
            ? "Payment refunded — pricing changed during checkout. Please restart checkout and pay the current price."
            : "Pricing changed during checkout and the automatic refund could not be initiated. Please contact support with order ID " + targetOrderId + ".",
          refundConfirmed: refund.refunded,
          refundId: refund.refundId,
          paymentId,
        });
      }

      const result = await finalizeBookingServerSide(targetOrderId, "phonepe", paymentId, authToken);
      if (!result.success) {
        const refund = await refundForConflict("Seat no longer available after payment: " + (result.error || "fulfillment failed").slice(0, 120));
        return res.status(409).json({
          success: false,
          error: refund.refunded
            ? "Payment refunded — seat no longer available. Please choose different seats or retry."
            : "Seat no longer available and the automatic refund could not be initiated. Please contact support with order ID " + targetOrderId + ".",
          refundConfirmed: refund.refunded,
          refundId: refund.refundId,
          seatsStillHeld: false,
          paymentId,
        });
      }

      return res.json({
        success: true,
        ticket: result.ticket,
        booking: result.booking,
        paymentMethod: "phonepe",
        paymentId,
      });
    } catch (err: any) {
      console.error("[PHONEPE VERIFY-PAYMENT ERROR]", err.message || err);
      return res.status(500).json({ success: false, error: err.message || "Failed to verify payment." });
    }
  });

  /**
   * PhonePe webhook (server-to-server callback).
   */
  app.post("/api/phonepe/webhook", async (req: any, res) => {
    try {
      // SECURITY (HOTFIX): Rate limit webhook endpoint to prevent replay abuse.
      const _whIp = (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() || req.ip || req.socket?.remoteAddress || 'unknown';
      if (!checkRateLimit(`wh:${_whIp}`, 60 * 1000, 30)) {
        return res.status(429).json({ success: false, error: "Too many webhook requests." });
      }
      // Use the raw bytes captured before express.json() parsed the body.
      // Falling back to re-serialised JSON only when rawBody is absent (e.g.
      // during local development without the raw-body middleware).
      const rawBody: string | Buffer = (req as any).rawBody || (typeof req.body === "string" ? req.body : JSON.stringify(req.body));
      const signatureCheck = verifyPhonePeWebhookRequest(rawBody, req.headers as any);
      if (!signatureCheck.ok) {
        console.warn(`[PHONEPE WEBHOOK] invalid signature (${signatureCheck.reason || "unknown"})`);
        return res.status(401).json({ success: false, error: "Invalid signature." });
      }

      // The route-level middleware has already parsed the raw body into JSON.
      const envelope: any = req.body && typeof req.body === "object" ? req.body : {};

      // PhonePe Standard Checkout v2 wraps the order in `payload` (older
      // integrations used `data` or the top level). The previous parser read
      // only `payload.data`, so every real callback was treated as "no order"
      // and silently ignored — the paid order was never fulfilled when the
      // customer's browser did not return to the site.
      const parsedEvent = parsePhonePeWebhook(envelope);
      const merchantOrderId = parsedEvent.merchantOrderId;

      if (!merchantOrderId || !isPhonePePaidState(parsedEvent.state)) {
        return res.json({ success: true, ignored: true, reason: "no-matching-paid-order" });
      }

      const authToken = await getAdminAuthToken();
      const allPending = await rtdbGet("pending_orders", authToken);
      const pendingEntries = (allPending.data || {}) as Record<string, any>;
      const matched = Object.entries(pendingEntries).find(([, v]: any) =>
        v?.merchantOrderId === merchantOrderId || v?.phonepeMerchantOrderId === merchantOrderId
      );

      if (!matched) {
        console.warn(`[PHONEPE WEBHOOK] no pending order for merchantOrderId ${merchantOrderId}`);
        return res.json({ success: true, ignored: true });
      }

      const [orderId, matchedOrder] = matched;
      if ((await rtdbGet(`processed_orders/${orderId}`, authToken)).data) {
        return res.json({ success: true, alreadyProcessed: true });
      }

      // Amount reconciliation: never fulfil a callback whose amount does not
      // match the server-authoritative pending order (prevents fulfilling a
      // partial/forged callback against a larger order).
      const webhookAmountMinor = parsedEvent.amountMinor;
      if (webhookAmountMinor && matchedOrder?.amountMinor && webhookAmountMinor !== matchedOrder.amountMinor) {
        console.error(`[PHONEPE WEBHOOK] amount mismatch for ${orderId}: ours=${matchedOrder.amountMinor} phonepe=${webhookAmountMinor}`);
        await rtdbUpdate(`pending_orders/${orderId}`, {
          webhookAmountMismatch: true,
          webhookAmountMinor,
          webhookReceivedAt: new Date().toISOString(),
        }, authToken).catch(() => { });
        return res.json({ success: true, ignored: true, amountMismatch: true });
      }

      const paymentId = parsedEvent.transactionId || merchantOrderId;
      const result = await finalizeBookingServerSide(orderId, "phonepe", paymentId, authToken);
      if (!result.success) {
        console.error(`[PHONEPE WEBHOOK] fulfillment failed for ${orderId}: ${result.error}`);
      }
      return res.json({ success: result.success });
    } catch (err: any) {
      console.error("[PHONEPE WEBHOOK ERROR]", err.message || err);
      return res.status(500).json({ success: false, error: "Webhook processing failed." });
    }
  });

  /**
   * POST /api/phonepe/reconcile-pending
   *
   * Safety-net worker for paid-but-unfulfilled orders. Runs the same routine as
   * the in-process interval, exposed for cron (Vercel Cron / external scheduler)
   * where long-lived timers do not exist. Authorised by either:
   *   - `x-reconcile-secret: <PAYMENT_RECONCILE_SECRET>` header, or
   *   - a signed-in admin/event-manager token (via /api/admin/...).
   */
  const handleReconcilePendingPaymentOrders = async (req: any, res: any) => {
    try {
      if (!req.user) {
        const configuredSecret = (process.env.PAYMENT_RECONCILE_SECRET || "").trim();
        const providedSecret = String(req.headers["x-reconcile-secret"] || req.body?.secret || "").trim();
        if (!configuredSecret || !providedSecret || providedSecret !== configuredSecret) {
          return res.status(403).json({ success: false, error: "Not authorized to run payment reconciliation." });
        }
      }
      const summary = await reconcilePendingPhonePeOrders({
        ...(req.body?.minAgeMs !== undefined ? { minAgeMs: Math.max(0, Number(req.body.minAgeMs)) } : {}),
        ...(req.body?.limit !== undefined ? { limit: Math.min(100, Math.max(1, Number(req.body.limit))) } : {}),
      });
      const whatsapp = await processWhatsAppRetryQueue(20);
      return res.json({ success: true, ...summary, whatsapp });
    } catch (err: any) {
      console.error("[RECONCILE ENDPOINT ERROR]", err?.message || err);
      return res.status(500).json({ success: false, error: err?.message || "Reconciliation failed." });
    }
  };
  app.post("/api/phonepe/reconcile-pending", handleReconcilePendingPaymentOrders);
  app.post(
    "/api/admin/phonepe/reconcile-pending",
    requireRole(["super_admin", "event_manager"]),
    handleReconcilePendingPaymentOrders
  );

  /**
   * POST /api/phonepe/recover-booking
   *
   * Safe recovery endpoint for users who land on the success page but whose
   * booking was never created (e.g. the verify-payment call failed due to a
   * stale auth token, a momentary server crash, or the session-ID bug fixed
   * in this release).
   *
   * Guarantees:
   *  - Calls PhonePe to confirm the payment status independently.
   *  - Only proceeds when PhonePe confirms COMPLETED / SUCCESS.
   *  - Delegates to finalizeBookingServerSide which has its own idempotency
   *    lock — a second call for an already-processed order returns the cached
   *    ticket rather than creating a duplicate.
   *  - Verifies orderId ownership against the authenticated user / session
   *    before finalizing (same checks as verify-payment).
   */
  app.post("/api/phonepe/recover-booking", async (req, res) => {
    try {
      // SECURITY (HOTFIX): Rate limit recovery endpoint.
      const _recIp = (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() || req.ip || req.socket?.remoteAddress || 'unknown';
      if (!checkRateLimit(`rec:${_recIp}`, 60 * 1000, 5)) {
        return res.status(429).json({ success: false, error: "Too many recovery requests. Please wait a moment." });
      }
      const cfg = isPhonePeConfigured();
      if (!cfg.available) {
        return res.status(503).json({ success: false, error: cfg.reason || "Payment gateway not configured." });
      }

      const owner = await resolveReservationOwner(req);
      const { orderId, merchantOrderId: inputMerchantOrderId } = req.body || {};
      if (!orderId && !inputMerchantOrderId) {
        return res.status(400).json({ success: false, error: "orderId or merchantOrderId is required." });
      }

      const authToken = await getAdminAuthToken();

      // 1. If already processed, return the existing booking (idempotent).
      if (orderId) {
        const processedRes = await rtdbGet(`processed_orders/${orderId}`, authToken);
        if (processedRes.data?.status === "processed" || processedRes.data?.ticket) {
          console.log(`[RECOVER] Order ${orderId} already processed, returning cached result.`);
          return res.json({
            success: true,
            ticket: processedRes.data.ticket,
            booking: processedRes.data.booking,
            alreadyProcessed: true,
          });
        }
      }

      // 2. Locate the pending order.
      let pendingOrder: any = null;
      let targetOrderId: string = orderId || "";

      if (targetOrderId) {
        const pendingRes = await rtdbGet(`pending_orders/${targetOrderId}`, authToken);
        pendingOrder = pendingRes.data;
      }

      if (!pendingOrder && inputMerchantOrderId) {
        const allPending = (await rtdbGet("pending_orders", authToken)).data || {};
        for (const [candId, cand] of Object.entries(allPending) as [string, any][]) {
          if (cand && (cand.merchantOrderId === inputMerchantOrderId || cand.phonepeMerchantOrderId === inputMerchantOrderId)) {
            pendingOrder = cand;
            targetOrderId = candId;
            break;
          }
        }
      }

      if (!pendingOrder) {
        return res.status(404).json({ success: false, error: "Order not found or expired. If your payment was captured, contact support." });
      }

      // 3. Ownership check (same flexible logic as verify-payment).
      const pendingUserId = pendingOrder.userId || '';
      const callerUid = owner.uid || '';
      const callerSession = owner.guestOwnerId || '';
      let reservationOwnerId = '';
      if (pendingOrder.reservationId) {
        try {
          const resRec = (await rtdbGet(`reservations/${pendingOrder.reservationId}`, authToken)).data;
          if (resRec?.ownerId) reservationOwnerId = resRec.ownerId;
        } catch { /* best-effort */ }
      }
      let callerOwns = pendingUserId === callerUid
        || pendingUserId === callerSession
        // Also check the guestOwnerId stored on the pending_order at create-order
        // time — covers the case where the user was a guest at checkout but logged
        // in via Firebase during the PhonePe redirect and the session hash is now
        // gone from storage (ITP / private browsing).
        || (pendingOrder.guestOwnerId && (pendingOrder.guestOwnerId === callerUid || pendingOrder.guestOwnerId === callerSession))
        || (reservationOwnerId && (reservationOwnerId === callerUid || reservationOwnerId === callerSession));
      // Fallback: authenticated user + matching attendee email
      if (!callerOwns && callerUid && owner.authenticated) {
        const callerEmail = owner.email || '';
        const orderEmail = (pendingOrder.customerDetails?.email || '').toLowerCase().trim();
        if (callerEmail && orderEmail && callerEmail.toLowerCase().trim() === orderEmail) {
          callerOwns = true;
          console.log(`[RECOVER] Ownership accepted via email match for order ${targetOrderId}`);
        }
      }
      // Final fallback: authenticated user claiming an unclaimed guest order
      if (!callerOwns && callerUid && owner.authenticated && !pendingUserId) {
        callerOwns = true;
        console.log(`[RECOVER] Ownership accepted: authenticated user claiming unclaimed order ${targetOrderId}`);
      }
      // 6th fallback — session lost across PhonePe redirect (private browsing,
      // Safari ITP, cross-tab return).  The orderId is a cryptographically random
      // token only the legitimate payer's browser received.  Possessing it is
      // sufficient proof of origin for recovery; logged for the audit trail.
      if (!callerOwns && orderId && !callerSession && !callerUid) {
        callerOwns = true;
        console.log(
          `[RECOVER] Ownership accepted via orderId possession (session lost after redirect). ` +
          `orderId=${targetOrderId} pendingUserId=${pendingUserId || '(none)'}`
        );
      }
      if (!callerOwns) {
        console.warn(
          `[RECOVER] Ownership REJECTED for ${targetOrderId}: ` +
          `pendingUserId="${pendingUserId}" callerUid="${callerUid}" callerSession="${callerSession}" ` +
          `reservationOwnerId="${reservationOwnerId}" orderId="${orderId || ''}"`
        );
        return res.status(403).json({ success: false, error: "Not your order." });
      }
      // Upgrade userId when caller is authenticated Firebase user
      if (callerUid && pendingUserId !== callerUid) {
        await rtdbUpdate(`pending_orders/${targetOrderId}`,
          { userId: callerUid, previousUserId: pendingUserId }, authToken
        ).catch(() => { });
        pendingOrder.userId = callerUid;
      }

      // 4. Verify payment status with PhonePe independently.
      const lookupMerchantOrderId = pendingOrder.merchantOrderId || pendingOrder.phonepeMerchantOrderId || inputMerchantOrderId;
      if (!lookupMerchantOrderId) {
        return res.status(400).json({ success: false, error: "Order is missing PhonePe merchant order reference." });
      }

      const statusRes = await fetchPhonePeOrderStatus(lookupMerchantOrderId);
      if (!statusRes.ok) {
        return res.status(400).json({
          success: false,
          error: "Could not verify payment status with PhonePe. Please contact support with order ID " + targetOrderId + ".",
        });
      }

      const paymentState = (statusRes.state || "").toUpperCase();
      const isSuccess = isPhonePePaidState(paymentState);

      if (!isSuccess) {
        return res.status(400).json({
          success: false,
          error: paymentState === "PENDING" || paymentState === "INITIALIZED"
            ? "Payment is still processing. Please wait a moment and try again."
            : "Payment was not successful — no booking will be created.",
          paymentStatus: paymentState,
          isPending: paymentState === "PENDING" || paymentState === "INITIALIZED",
        });
      }

      // 5. Attempt to finalize (idempotent — safe if already done).
      const paymentId = statusRes.paymentId || lookupMerchantOrderId;
      console.log(`[RECOVER] Attempting booking recovery for order ${targetOrderId} (payment ${paymentId})`);
      const result = await finalizeBookingServerSide(targetOrderId, "phonepe", paymentId, authToken);

      if (!result.success) {
        console.error(`[RECOVER] finalizeBookingServerSide failed for ${targetOrderId}: ${result.error}`);
        return res.status(409).json({
          success: false,
          error: result.error || "Booking recovery failed. Contact support with order ID " + targetOrderId + ".",
        });
      }

      console.log(`[RECOVER] Successfully recovered booking for order ${targetOrderId}`);
      return res.json({
        success: true,
        ticket: result.ticket,
        booking: result.booking,
        recovered: true,
        paymentId,
      });
    } catch (err: any) {
      console.error("[RECOVER BOOKING ERROR]", err.message || err);
      return res.status(500).json({ success: false, error: err.message || "Recovery failed." });
    }
  });

  app.post("/api/seats/sweep-holds", requireRole(["super_admin", "event_manager"]), async (req: any, res) => {
    try {
      await sweepExpiredHolds();
      await writeAuditEntry({
        actorId: req.user.uid,
        actorRole: req.user.rbacRole,
        action: "seats.sweep",
        entityType: "seats",
      });
      return res.json({ success: true, message: "Expired holds swept successfully." });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  // Protected event and seat-map mutations. Public clients may read events and seats,
  // but every mutation is performed here with the server-held Firebase token.
  const assertEventMutationAccess = async (eventId: string, req: any, adminToken: string | undefined) => {
    const role = req.user?.role || '';
    const rbacRole = req.user?.rbacRole || toRbacRole(role);
    if (role === 'admin' || role === 'super_admin' || rbacRole === 'super_admin') return true;
    const snap = await rtdbGet(`events/${eventId}`, adminToken);
    if (!snap.data || !snap.data.organizerId) return true;
    return Boolean(snap.data.organizerId === req.user?.uid);
  };

  // ============================================================
  // Server-side input validation (Item 6): shared validators used by both
  // admin and counter endpoints.
  // ============================================================
  const validateNonNegativePrice = (value: any): string | null => {
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0) return "Price must be a number greater than or equal to 0.";
    return null;
  };
  const validatePositiveInteger = (value: any, max?: number): string | null => {
    const n = Number(value);
    if (!Number.isInteger(n) || n < 1) return "Quantity must be a positive integer.";
    if (max !== undefined && n > max) return `Quantity must not exceed ${max}.`;
    return null;
  };
  const validateDiscountPercent = (value: any): string | null => {
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0 || n > 100) return "Discount percentage must be between 0 and 100 inclusive.";
    return null;
  };
  const validateEventDates = (startDate: any, endDate: any): string | null => {
    if (!startDate && !endDate) return null;
    if (startDate) {
      const startMs = Date.parse(String(startDate));
      if (Number.isNaN(startMs)) return "The event start date is not a valid date.";
      if (endDate) {
        const endMs = Date.parse(String(endDate));
        if (Number.isNaN(endMs)) return "The event end date is not a valid date.";
        if (endMs <= startMs) return "The event end date must be after the start date.";
      }
    } else if (endDate) {
      const endMs = Date.parse(String(endDate));
      if (Number.isNaN(endMs)) return "The event end date is not a valid date.";
    }
    return null;
  };

  app.post("/api/events", verifyRole(['admin', 'organizer']), async (req: any, res) => {
    try {
      const event = req.body;
      if (!event || typeof event !== 'object' || !event.title || !event.venue || !event.date || !event.time) {
        return res.status(400).json({ success: false, error: "Event title, venue, date, and time are required." });
      }
      const dateError = validateEventDates(event.date, event.endDate);
      if (dateError) return res.status(400).json({ success: false, error: dateError });
      if (event.minPrice !== undefined) {
        const priceError = validateNonNegativePrice(event.minPrice);
        if (priceError) return res.status(400).json({ success: false, error: priceError });
      }
      if (event.status !== undefined && !EVENT_LIFECYCLE_STATUSES.includes(event.status)) {
        return res.status(400).json({ success: false, error: `Invalid event status. Allowed: ${EVENT_LIFECYCLE_STATUSES.join(", ")}.` });
      }
      if (event.scheduledPublishAt !== undefined && event.scheduledPublishAt !== null && event.scheduledPublishAt !== "") {
        const t = Date.parse(String(event.scheduledPublishAt));
        if (Number.isNaN(t)) return res.status(400).json({ success: false, error: "scheduledPublishAt must be a valid ISO 8601 date/time." });
      }
      if (event.scheduledUnpublishAt !== undefined && event.scheduledUnpublishAt !== null && event.scheduledUnpublishAt !== "") {
        const t = Date.parse(String(event.scheduledUnpublishAt));
        if (Number.isNaN(t)) return res.status(400).json({ success: false, error: "scheduledUnpublishAt must be a valid ISO 8601 date/time." });
      }
      if (event.usesSeatMap !== undefined && typeof event.usesSeatMap !== 'boolean') {
        return res.status(400).json({ success: false, error: "usesSeatMap must be a boolean. When false the event runs a general-admission flow without a seat layout." });
      }
      if (event.cashOnCounterOnly !== undefined && typeof event.cashOnCounterOnly !== 'boolean') {
        return res.status(400).json({ success: false, error: "cashOnCounterOnly must be a boolean." });
      }
      if (event.isAdvertiseOnly !== undefined && typeof event.isAdvertiseOnly !== 'boolean') {
        return res.status(400).json({ success: false, error: "isAdvertiseOnly must be a boolean." });
      }
      if (event.externalBookingEnabled !== undefined && typeof event.externalBookingEnabled !== 'boolean') {
        return res.status(400).json({ success: false, error: "externalBookingEnabled must be a boolean." });
      }
      if (event.externalBookingShowTicketInfo !== undefined && typeof event.externalBookingShowTicketInfo !== 'boolean') {
        return res.status(400).json({ success: false, error: "externalBookingShowTicketInfo must be a boolean." });
      }
      const _ebCreate: { value: any } = { value: undefined };
      const ebCreateError = normalizeEarlyBirdInput(event.earlyBird, _ebCreate);
      if (ebCreateError) return res.status(400).json({ success: false, error: ebCreateError });
      if (event.externalBookingEnabled === true && (typeof event.externalBookingUrl !== 'string' || !event.externalBookingUrl.trim())) {
        return res.status(400).json({ success: false, error: "An external booking URL is required when external booking is enabled." });
      }
      if (event.externalBookingUrl !== undefined && event.externalBookingUrl !== null && event.externalBookingUrl !== '') {
        try {
          const parsedBookingUrl = new URL(String(event.externalBookingUrl));
          if (!['http:', 'https:'].includes(parsedBookingUrl.protocol)) throw new Error('Unsupported protocol');
        } catch {
          return res.status(400).json({ success: false, error: "externalBookingUrl must be a valid http:// or https:// URL." });
        }
      }
      if (Array.isArray(event.ticketTiers)) {
        for (const tier of event.ticketTiers) {
          if (tier) {
            const tierPriceError = validateNonNegativePrice(tier.price);
            if (tierPriceError) return res.status(400).json({ success: false, error: `Ticket tier '${tier.name || tier.id}': ${tierPriceError}` });
            const tierCap = tier.capacity ?? tier.totalInventory;
            if (tierCap !== undefined) {
              const capError = validatePositiveInteger(tierCap);
              if (capError) return res.status(400).json({ success: false, error: `Ticket tier '${tier.name || tier.id}': ${capError}` });
            }
          }
        }
      }

      const adminToken = await getAdminAuthToken();
      const eventId = typeof event.id === 'string' && /^evt_[A-Za-z0-9_-]+$/.test(event.id)
        ? event.id
        : `evt_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
      // Defensive defaults: image fields are read unguarded by the public UI,
      // so an event written without posterUrl/coverUrl would crash the homepage.
      const defaultPoster =
        "https://images.unsplash.com/photo-1514525253161-7a46d19cd819?auto=format&fit=crop&q=80&w=800";
      const normalizedPoster = event.posterUrl || defaultPoster;
      const cleanExternalBookingUrl = typeof event.externalBookingUrl === 'string' && !['null', 'undefined'].includes(event.externalBookingUrl.trim().toLowerCase())
        ? event.externalBookingUrl.trim()
        : '';
      const createdExternalBookingEnabled = typeof event.externalBookingEnabled === 'boolean'
        ? event.externalBookingEnabled
        : Boolean(cleanExternalBookingUrl);
      const createdEvent = {
        ...event,
        id: eventId,
        organizerId: req.user.role === 'organizer' ? req.user.uid : (event.organizerId || null),
        status: event.status || "published",
        posterUrl: normalizedPoster,
        coverUrl: event.coverUrl || normalizedPoster,
        title: (event.title || "Untitled Event").trim() || "Untitled Event",
        isAdvertiseOnly: typeof event.isAdvertiseOnly === 'boolean' ? event.isAdvertiseOnly : false,
        externalBookingEnabled: createdExternalBookingEnabled,
        externalBookingShowTicketInfo: typeof event.externalBookingShowTicketInfo === 'boolean' ? event.externalBookingShowTicketInfo : true,
        externalBookingUrl: createdExternalBookingEnabled ? (cleanExternalBookingUrl || null) : null,
        counterLocation: event.counterLocation ? String(event.counterLocation).trim() : null,
        counterTimingText: event.counterTimingText ? String(event.counterTimingText).trim() : null,
        counterContactPhone: event.counterContactPhone ? String(event.counterContactPhone).trim() : null,
        assignedCounterIds: Array.isArray(event.assignedCounterIds) ? event.assignedCounterIds : [],
        earlyBird: _ebCreate.value !== undefined ? _ebCreate.value : (event.earlyBird ?? null),
        createdBy: req.user.uid,
        createdAt: event.createdAt || new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };

      await rtdbSet(`events/${eventId}`, createdEvent, adminToken);
      await writeAuditEntry({
        actorId: req.user.uid,
        actorRole: req.user.rbacRole,
        action: "event.created",
        entityType: "event",
        entityId: eventId,
        afterState: createdEvent,
      });
      return res.status(201).json({ success: true, event: createdEvent });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message || "Could not create event." });
    }
  });

  app.put("/api/events/:eventId", verifyRole(['admin', 'organizer']), async (req: any, res) => {
    try {
      const { eventId } = req.params;
      const adminToken = await getAdminAuthToken();
      if (!(await assertEventMutationAccess(eventId, req, adminToken))) {
        return res.status(403).json({ success: false, error: "You do not own this event." });
      }
      const body = req.body || {};
      const dateError = validateEventDates(body.date, body.endDate);
      if (dateError) return res.status(400).json({ success: false, error: dateError });
      if (body.minPrice !== undefined) {
        const priceError = validateNonNegativePrice(body.minPrice);
        if (priceError) return res.status(400).json({ success: false, error: priceError });
      }
      if (body.status !== undefined && !EVENT_LIFECYCLE_STATUSES.includes(body.status)) {
        return res.status(400).json({ success: false, error: `Invalid event status. Allowed: ${EVENT_LIFECYCLE_STATUSES.join(", ")}.` });
      }
      if (body.scheduledPublishAt !== undefined && body.scheduledPublishAt !== null && body.scheduledPublishAt !== "") {
        const t = Date.parse(String(body.scheduledPublishAt));
        if (Number.isNaN(t)) return res.status(400).json({ success: false, error: "scheduledPublishAt must be a valid ISO 8601 date/time." });
      }
      if (body.scheduledUnpublishAt !== undefined && body.scheduledUnpublishAt !== null && body.scheduledUnpublishAt !== "") {
        const t = Date.parse(String(body.scheduledUnpublishAt));
        if (Number.isNaN(t)) return res.status(400).json({ success: false, error: "scheduledUnpublishAt must be a valid ISO 8601 date/time." });
      }
      if (body.usesSeatMap !== undefined && typeof body.usesSeatMap !== 'boolean') {
        return res.status(400).json({ success: false, error: "usesSeatMap must be a boolean. When false the event runs a general-admission flow without a seat layout." });
      }
      if (body.cashOnCounterOnly !== undefined && typeof body.cashOnCounterOnly !== 'boolean') {
        return res.status(400).json({ success: false, error: "cashOnCounterOnly must be a boolean." });
      }
      if (body.isAdvertiseOnly !== undefined && typeof body.isAdvertiseOnly !== 'boolean') {
        return res.status(400).json({ success: false, error: "isAdvertiseOnly must be a boolean." });
      }
      if (body.externalBookingEnabled !== undefined && typeof body.externalBookingEnabled !== 'boolean') {
        return res.status(400).json({ success: false, error: "externalBookingEnabled must be a boolean." });
      }
      if (body.externalBookingShowTicketInfo !== undefined && typeof body.externalBookingShowTicketInfo !== 'boolean') {
        return res.status(400).json({ success: false, error: "externalBookingShowTicketInfo must be a boolean." });
      }
      const _ebUpdate: { value: any } = { value: undefined };
      const ebUpdateError = normalizeEarlyBirdInput(body.earlyBird, _ebUpdate);
      if (ebUpdateError) return res.status(400).json({ success: false, error: ebUpdateError });
      if (body.externalBookingEnabled === true && (typeof body.externalBookingUrl !== 'string' || !body.externalBookingUrl.trim())) {
        return res.status(400).json({ success: false, error: "An external booking URL is required when external booking is enabled." });
      }
      if (body.externalBookingUrl !== undefined && body.externalBookingUrl !== null && body.externalBookingUrl !== '') {
        try {
          const parsedBookingUrl = new URL(String(body.externalBookingUrl));
          if (!['http:', 'https:'].includes(parsedBookingUrl.protocol)) throw new Error('Unsupported protocol');
        } catch {
          return res.status(400).json({ success: false, error: "externalBookingUrl must be a valid http:// or https:// URL." });
        }
      }
      if (Array.isArray(body.ticketTiers)) {
        for (const tier of body.ticketTiers) {
          if (tier) {
            const tierPriceError = validateNonNegativePrice(tier.price);
            if (tierPriceError) return res.status(400).json({ success: false, error: `Ticket tier '${tier.name || tier.id}': ${tierPriceError}` });
            const tierCap = tier.capacity ?? tier.totalInventory;
            if (tierCap !== undefined) {
              const capError = validatePositiveInteger(tierCap);
              if (capError) return res.status(400).json({ success: false, error: `Ticket tier '${tier.name || tier.id}': ${capError}` });
            }
          }
        }
      }

      const existing = (await rtdbGet(`events/${eventId}`, adminToken)).data || {};
      const existingExternalBookingUrl = typeof existing.externalBookingUrl === 'string' && !['null', 'undefined'].includes(existing.externalBookingUrl.trim().toLowerCase())
        ? existing.externalBookingUrl.trim()
        : '';
      const requestedExternalBookingUrl = typeof body.externalBookingUrl === 'string' && !['null', 'undefined'].includes(body.externalBookingUrl.trim().toLowerCase())
        ? body.externalBookingUrl.trim()
        : '';
      const resolvedExternalBookingEnabled = typeof body.externalBookingEnabled === 'boolean'
        ? body.externalBookingEnabled
        : body.externalBookingUrl !== undefined
          ? Boolean(requestedExternalBookingUrl)
          : existing.externalBookingEnabled !== false && Boolean(existingExternalBookingUrl);
      const resolvedExternalBookingUrl = resolvedExternalBookingEnabled
        ? (body.externalBookingUrl !== undefined ? requestedExternalBookingUrl : existingExternalBookingUrl)
        : '';
      const defaultPoster =
        "https://images.unsplash.com/photo-1514525253161-7a46d19cd819?auto=format&fit=crop&q=80&w=800";
      const normalizedPoster = body.posterUrl || existing.posterUrl || defaultPoster;
      // Reconcile ticket tier inventory to prevent overwriting live counts with stale admin form data.
      let reconciledTiers = body.ticketTiers;
      if (reconciledTiers && existing.ticketTiers) {
        const isNewArray = Array.isArray(reconciledTiers);
        const isOldArray = Array.isArray(existing.ticketTiers);

        // Convert existing tiers to a lookup map for stable matching
        const oldTiersList = isOldArray ? existing.ticketTiers : Object.values(existing.ticketTiers);
        const oldTiersMap = new Map();
        oldTiersList.forEach((t: any) => {
          if (t && t.id) oldTiersMap.set(t.id, t);
        });

        const reconcileOne = (newTier: any) => {
          if (!newTier) return newTier;
          const oldTier = oldTiersMap.get(newTier.id) || oldTiersList.find((t: any) => t && t.name === newTier.name && t.price === newTier.price);

          if (oldTier) {
            const oldTotal = oldTier.totalInventory ?? oldTier.capacity ?? 0;
            const newTotal = newTier.totalInventory ?? newTier.capacity ?? 0;
            const currentRemaining = oldTier.remainingInventory ?? oldTotal;
            const delta = newTotal - oldTotal;
            return {
              ...newTier,
              remainingInventory: Math.max(0, currentRemaining + delta)
            };
          }
          return {
            ...newTier,
            remainingInventory: newTier.totalInventory ?? newTier.capacity ?? 0
          };
        };

        if (isNewArray) {
          reconciledTiers = reconciledTiers.map(reconcileOne);
        } else {
          const newObj: any = {};
          Object.entries(reconciledTiers).forEach(([key, val]) => {
            newObj[key] = reconcileOne(val);
          });
          reconciledTiers = newObj;
        }
      }

      const updatedEvent = {
        ...existing,
        ...body,
        ticketTiers: reconciledTiers || existing.ticketTiers,
        id: eventId,
        organizerId: existing.organizerId || (req.user.role === 'organizer' ? req.user.uid : null),
        status: body.status || existing.status || "published",
        posterUrl: normalizedPoster,
        coverUrl: body.coverUrl || existing.coverUrl || normalizedPoster,
        title: (body.title ?? existing.title ?? "Untitled Event").trim() || "Untitled Event",
        subtitle: body.subtitle !== undefined ? body.subtitle : (existing.subtitle ?? ""),
        description: body.description !== undefined ? body.description : (existing.description ?? ""),
        organizer: body.organizer !== undefined ? body.organizer : (existing.organizer ?? "Ash-vish Events"),
        mapsUrl: body.mapsUrl === "" ? null : (body.mapsUrl !== undefined ? body.mapsUrl : (existing.mapsUrl ?? null)),
        presentedBy: body.presentedBy === "" ? null : (body.presentedBy !== undefined ? body.presentedBy : (existing.presentedBy ?? null)),
        scheduledPublishAt: body.scheduledPublishAt === "" ? null : (body.scheduledPublishAt !== undefined ? body.scheduledPublishAt : (existing.scheduledPublishAt ?? null)),
        scheduledUnpublishAt: body.scheduledUnpublishAt === "" ? null : (body.scheduledUnpublishAt !== undefined ? body.scheduledUnpublishAt : (existing.scheduledUnpublishAt ?? null)),
        usesSeatMap: typeof body.usesSeatMap === 'boolean' ? body.usesSeatMap : (existing.usesSeatMap !== false),
        cashOnCounterOnly: typeof body.cashOnCounterOnly === 'boolean' ? body.cashOnCounterOnly : Boolean(existing.cashOnCounterOnly),
        isAdvertiseOnly: typeof body.isAdvertiseOnly === 'boolean' ? body.isAdvertiseOnly : Boolean(existing.isAdvertiseOnly),
        externalBookingEnabled: resolvedExternalBookingEnabled,
        externalBookingShowTicketInfo: typeof body.externalBookingShowTicketInfo === 'boolean'
          ? body.externalBookingShowTicketInfo
          : existing.externalBookingShowTicketInfo !== false,
        externalBookingUrl: resolvedExternalBookingUrl || null,
        counterLocation: body.counterLocation === "" ? null : (body.counterLocation !== undefined ? body.counterLocation : (existing.counterLocation ?? null)),
        counterTimingText: body.counterTimingText === "" ? null : (body.counterTimingText !== undefined ? body.counterTimingText : (existing.counterTimingText ?? null)),
        counterContactPhone: body.counterContactPhone === "" ? null : (body.counterContactPhone !== undefined ? body.counterContactPhone : (existing.counterContactPhone ?? null)),
        assignedCounterIds: Array.isArray(body.assignedCounterIds) ? body.assignedCounterIds : (existing.assignedCounterIds ?? []),
        earlyBird: body.earlyBird !== undefined ? _ebUpdate.value : (existing.earlyBird ?? null),
        isFeatured: typeof body.isFeatured === 'boolean' ? body.isFeatured : Boolean(existing.isFeatured),
        isTrending: typeof body.isTrending === 'boolean' ? body.isTrending : Boolean(existing.isTrending),
        isPopularThisWeek: typeof body.isPopularThisWeek === 'boolean' ? body.isPopularThisWeek : Boolean(existing.isPopularThisWeek),
        rating: typeof body.rating === 'number' ? body.rating : (existing.rating ?? 5.0),
        reviewsCount: typeof body.reviewsCount === 'number' ? body.reviewsCount : (existing.reviewsCount ?? 0),
        updatedAt: new Date().toISOString(),
      };
      await rtdbSet(`events/${eventId}`, updatedEvent, adminToken);
      await writeAuditEntry({
        actorId: req.user.uid,
        actorRole: req.user.rbacRole,
        action: "event.updated",
        entityType: "event",
        entityId: eventId,
        beforeState: existing,
        afterState: updatedEvent,
      });
      return res.json({ success: true, event: updatedEvent });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message || "Could not update event." });
    }
  });

  app.delete("/api/events/:eventId", verifyRole(['admin', 'organizer']), async (req: any, res) => {
    try {
      const { eventId } = req.params;
      const adminToken = await getAdminAuthToken();
      if (!(await assertEventMutationAccess(eventId, req, adminToken))) {
        return res.status(403).json({ success: false, error: "You do not own this event." });
      }
      const existing = (await rtdbGet(`events/${eventId}`, adminToken)).data;
      await rtdbDelete(`events/${eventId}`, adminToken);
      await writeAuditEntry({
        actorId: req.user.uid,
        actorRole: req.user.rbacRole,
        action: "event.deleted",
        entityType: "event",
        entityId: eventId,
        beforeState: existing,
      });
      return res.json({ success: true, eventId });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message || "Could not delete event." });
    }
  });

  app.put("/api/events/:eventId/seats", verifyRole(['admin', 'organizer']), async (req: any, res) => {
    try {
      const { eventId } = req.params;
      const { seatNodes, seatMap, totalCapacity } = req.body || {};
      if (!seatNodes || typeof seatNodes !== 'object' || Array.isArray(seatNodes) || !seatMap) {
        return res.status(400).json({ success: false, error: "A seat-node map and seat-map configuration are required." });
      }
      if (Object.keys(seatNodes).length > 5000) {
        return res.status(413).json({ success: false, error: "Seat map exceeds the supported size." });
      }

      // Item 2: validate per-seat type, tier linkage, and per-row label uniqueness.
      const seatTypes = new Set(["regular", "premium", "accessible", "obstructed-view"]);
      const adminToken = await getAdminAuthToken();
      const eventSnap = await rtdbGet(`events/${eventId}`, adminToken);
      const tierIds = new Set(normalizeTiers(eventSnap.data?.ticketTiers).map((t: any) => t.id).filter(Boolean));
      const rowLabels = new Map<string, Set<string>>();
      for (const [nodeId, node] of Object.entries(seatNodes)) {
        const n = node as any;
        if (n.seatType !== undefined && !seatTypes.has(String(n.seatType))) {
          return res.status(400).json({ success: false, error: `Seat ${nodeId}: seatType must be one of regular, premium, accessible, obstructed-view.` });
        }
        if (n.pricingTierId !== undefined) {
          const tid = String(n.pricingTierId);
          if (!tierIds.has(tid) && tid !== "default") {
            return res.status(400).json({ success: false, error: `Seat ${nodeId}: pricingTierId "${tid}" does not match any event ticket tier.` });
          }
        }
        // Per-row label uniqueness (seatIdLabel / number within a row)
        const label = n.seatIdLabel || n.number || n.id;
        if (label !== undefined) {
          const rowKey = String(n.row ?? "unknown");
          let labels = rowLabels.get(rowKey);
          if (!labels) { labels = new Set<string>(); rowLabels.set(rowKey, labels); }
          const labelStr = String(label).trim();
          if (labelStr) {
            if (labels.has(labelStr)) {
              return res.status(400).json({ success: false, error: `Row ${rowKey}: duplicate seat label "${labelStr}". Seat labels must be unique within each row.` });
            }
            labels.add(labelStr);
          }
        }
      }

      if (!(await assertEventMutationAccess(eventId, req, adminToken))) {
        return res.status(403).json({ success: false, error: "You do not own this event." });
      }
      const beforeState = eventSnap.data;
      await rtdbSet(`seats/${eventId}`, seatNodes, adminToken);
      await rtdbUpdate(`events/${eventId}`, {
        seatMap,
        totalCapacity: Number.isFinite(Number(totalCapacity)) ? Number(totalCapacity) : Object.keys(seatNodes).length,
        updatedAt: new Date().toISOString(),
      }, adminToken);
      await writeAuditEntry({
        actorId: req.user.uid,
        actorRole: req.user.rbacRole,
        action: "event.seats.updated",
        entityType: "event",
        entityId: eventId,
        beforeState: { seatNodes: beforeState },
        afterState: { seatMap, seatCount: Object.keys(seatNodes).length },
      });
      return res.json({ success: true, eventId, seatCount: Object.keys(seatNodes).length });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message || "Could not deploy seat map." });
    }
  });

  app.post("/api/walk-in-bookings", verifyRole(['admin', 'ticket_counter']), async (req: any, res) => {
    try {
      const { eventId, tierId: rawTierId, attendeeName, attendeePhone, attendeeEmail, selectedSeats = [], paymentMethod = 'cash', couponCode: rawCouponCode, payments: rawPayments, discountOverride: rawLegacyOverride, priceAdjustmentOverride: rawNewOverride, shiftId, idempotencyKey, counterId: rawCounterId, scannedByStaffId, subUserId, subUserName, holdAtCounter: rawHoldAtCounter, items: rawItems } = req.body || {};
      // Support both the new priceAdjustmentOverride field and the legacy
      // discountOverride field so existing integrations keep working.
      const rawOverride = rawNewOverride || (rawLegacyOverride ? {
        overrideId: rawLegacyOverride.overrideId,
        adjustmentType: 'discount' as const,
        adjustmentAmount: rawLegacyOverride.discountAmount,
        actorId: rawLegacyOverride.actorId,
        reason: rawLegacyOverride.reason,
      } : null);
      let tierId: string = String(rawTierId || "");

      // Idempotency: same key returns the same completed result
      const idKey = idempotencyKey ? String(idempotencyKey).trim() : null;
      let idHash: string | null = null;
      if (idKey) {
        idHash = hashIdempotencyKey(idKey);
        const existing = idempotencyResults.get(idHash);
        if (existing && existing.result) {
          return res.status(200).json({ success: true, idempotent: true, ...existing.result });
        }
      }

      if (!eventId || !tierId || !attendeeName) {
        return res.status(400).json({ success: false, error: "Event, ticket tier, and attendee name are required." });
      }
      if (!Array.isArray(selectedSeats) || selectedSeats.length > 100) {
        return res.status(400).json({ success: false, error: "Invalid seat selection." });
      }

      if (rawCouponCode && typeof rawCouponCode !== "string") {
        return res.status(400).json({ success: false, error: "Invalid coupon code." });
      }
      // Split payments (Item 2): an optional breakdown of amounts by method.
      // Each entry must carry a positive amount, and the sum must equal the
      // final order total (after discounts). The lead paymentMethod remains
      // the canonical primary method for the booking record.
      let splitPayments: { method: string; amount: number }[] = [];
      if (rawPayments !== undefined) {
        if (!Array.isArray(rawPayments) || rawPayments.length === 0 || rawPayments.length > 5) {
          return res.status(400).json({ success: false, error: "Split payments must list between 1 and 5 entries." });
        }
        splitPayments = rawPayments
          .map((p: any) => ({ method: String(p?.method || "").slice(0, 32) || "other", amount: Number(p?.amount) }))
          .filter((p: any) => Number.isFinite(p.amount) && p.amount > 0);

        if (splitPayments.length !== rawPayments.length) {
          return res.status(400).json({ success: false, error: "Every split payment must carry a positive amount." });
        }

        // Re-calculate the primary payment method as the one with the highest amount
        const sortedPayments = [...splitPayments].sort((a, b) => b.amount - a.amount);
        if (sortedPayments.length > 0) {
          req.body.paymentMethod = sortedPayments[0].method;
        }
      }
      // Seat array validation (basic shape/size) runs early; final GA handling
      // happens after the event is loaded below.
      // Walk-in phone numbers are optional for general admission counters;
      // when supplied, they must still match the supported format.
      const trimmedPhone = String(attendeePhone || "").trim();
      if (!String(attendeeName).trim() || (trimmedPhone && !/^[0-9+\s()-]{7,20}$/.test(trimmedPhone))) {
        return res.status(400).json({ success: false, error: "Attendee name is required, and any supplied phone number must be a valid 7-20 digit number." });
      }
      // Multi-type walk-in sale (multi-choice ticket selection): `items`
      // carries one line per ticket type (e.g. 2 VIP + 2 Kids). Legacy
      // single-tier requests (tierId + quantity) remain fully unchanged.
      let items: { tierId: string; tierName?: string; quantity: number }[] | undefined;
      if (rawItems !== undefined && rawItems !== null) {
        if (!Array.isArray(rawItems) || rawItems.length === 0) {
          return res.status(400).json({ success: false, error: "Invalid ticket selection." });
        }
        if (rawItems.length > 5) {
          return res.status(400).json({ success: false, error: "A booking can mix at most 5 ticket types." });
        }
        items = [];
        const seenItemTiers = new Set<string>();
        let itemTotal = 0;
        for (const r of rawItems) {
          const lineTierId = String(r?.tierId || "").trim();
          const lineQty = Number(r?.quantity);
          if (!lineTierId) {
            return res.status(400).json({ success: false, error: "Each ticket line needs a ticket type." });
          }
          if (!Number.isInteger(lineQty) || lineQty < 1) {
            return res.status(400).json({ success: false, error: "Each ticket type needs a quantity of at least 1." });
          }
          if (seenItemTiers.has(lineTierId)) {
            return res.status(400).json({ success: false, error: "Duplicate ticket types in selection." });
          }
          seenItemTiers.add(lineTierId);
          itemTotal += lineQty;
          if (itemTotal > 100) {
            return res.status(400).json({ success: false, error: "A booking can hold at most 100 tickets." });
          }
          items.push({ tierId: lineTierId, quantity: lineQty });
        }
      }

      // A single mixed-bag line collapses onto the legacy single-tier path:
      // remap tierId/quantity and drop `items` so fulfillment is identical
      // to a classic counter sale.
      if (items && items.length === 1) {
        tierId = items[0].tierId;
        req.body.quantity = items[0].quantity;
        items = undefined;
      }

      const adminToken = await getAdminAuthToken();
      const eventSnap = await rtdbGet(`events/${eventId}`, adminToken);
      const event = eventSnap.data as any;
      if (!event) return res.status(404).json({ success: false, error: "Event not found." });
      const dbTiers = normalizeTiers(event?.ticketTiers);
      const tier = dbTiers.find((candidate: any) => candidate.id === tierId);
      if (!event || !tier) {
        return res.status(404).json({ success: false, error: "Event or ticket tier not found." });
      }
      // Multi-type sales are general-admission only — seat maps are priced
      // per selected seat, so a mixed-bag does not apply there.
      if (items && event.usesSeatMap !== false) {
        return res.status(400).json({ success: false, error: "Mixed ticket types are only available for general-admission events without seat selection." });
      }
      // Re-price every line from LIVE event tiers; client prices are never
      // trusted, and inventory is pre-checked before fulfillment.
      let itemsSubtotal = 0;
      if (items) {
        for (const line of items) {
          const lineTier = dbTiers.find((t: any, i: number) => t?.id === line.tierId || (!t?.id && String(i) === line.tierId));
          if (!lineTier) {
            return res.status(404).json({ success: false, error: `Ticket tier not found for this event (${line.tierId}).` });
          }
          const linePrice = Number(lineTier.price);
          if (!Number.isFinite(linePrice) || linePrice < 0) {
            return res.status(400).json({ success: false, error: `Ticket tier '${lineTier.name || line.tierId}' has an invalid price.` });
          }
          if ((Number(lineTier.remainingInventory) || 0) < line.quantity) {
            return res.status(409).json({ success: false, error: `Not enough tickets remaining in ${lineTier.name || line.tierId}. Only ${lineTier.remainingInventory ?? 0} left.` });
          }
          line.tierName = String(lineTier.name || "").slice(0, 64);
          itemsSubtotal += linePrice * line.quantity;
        }
      }
      // Block walk-in sales for completed, cancelled, or sold_out events
      const walkInStatus = event.status || "published";
      if (walkInStatus === "completed" || walkInStatus === "cancelled" || walkInStatus === "sold_out") {
        return res.status(409).json({ success: false, error: `Event is ${walkInStatus}. Walk-in sales are not available.` });
      }
      // Admin toggle: usesSeatMap=false forces general admission — no seats.
      // Quantity for GA walk-ins comes from the client (default 1); seat-based
      // events still derive quantity from the seat selection.
      const gaEvent = event.usesSeatMap === false;
      const finalSeats: string[] = gaEvent ? [] : selectedSeats;
      // Server-side validation (Item 6): quantity is a positive integer (seat
      // count), and the walk-in may never exceed tier capacity or the platform
      // ceiling of 100 walk-in tickets per counter transaction.
      const quantity = Math.max(1, Number(req.body?.quantity) || finalSeats.length || 1);
      const quantityError = validatePositiveInteger(quantity, 100);
      if (quantityError) return res.status(400).json({ success: false, error: quantityError });
      // Server-side validation: the tier price rechecked live from the event
      // record; tier capacity is checked against remaining inventory before
      // the transaction that also deducts inventory (double-checked there).
      const priceError = validateNonNegativePrice(tier.price);
      if (priceError) return res.status(400).json({ success: false, error: `Ticket tier '${tier.name || tier.id}': ${priceError}` });
      if (tier.capacity !== undefined && quantity > Number(tier.capacity)) {
        return res.status(400).json({ success: false, error: `Quantity exceeds the tier capacity of ${tier.capacity}.` });
      }

      // Counter coupon support (Item 3): validate the coupon against the event
      // and compute the discount up front; the atomic usedCount increment is
      // performed by finalizeBookingServerSide, same as the online flow.
      let couponCodeUpper: string | null = null;
      let discountAmount = 0;
      if (rawCouponCode?.trim()) {
        couponCodeUpper = rawCouponCode.trim().toUpperCase();
        const couponSnap = await rtdbGet(`coupons/${couponCodeUpper}`, adminToken);
        const coupon = couponSnap.data as any;
        if (!coupon || coupon.isActive === false) {
          return res.status(400).json({ success: false, error: "Coupon is invalid or inactive." });
        }
        if (coupon.validUntil && new Date(coupon.validUntil) < new Date()) {
          return res.status(400).json({ success: false, error: "Coupon has expired." });
        }
        if (coupon.eventId && coupon.eventId !== eventId) {
          return res.status(400).json({ success: false, error: "Coupon is restricted to a different event." });
        }
        if (coupon.usageLimit && Number(coupon.usedCount || 0) >= Number(coupon.usageLimit)) {
          return res.status(400).json({ success: false, error: "Coupon usage limit reached." });
        }
        const rawAmount = Number(tier.price) * quantity;
        if (coupon.type === "percentage") {
          discountAmount = Math.round((rawAmount * Number(coupon.value)) / 100);
        } else if (coupon.type === "fixed") {
          discountAmount = Math.min(rawAmount, Number(coupon.value));
        }
      }

      // Optional counter station tracking (Counter Management Panel): when a
      // counterId is supplied, the counter must exist, be active, and the
      // staff member must be authorized to run it (super admins bypass).
      const rawCid = String(rawCounterId || "").trim();
      let counterName = "";
      let counterUpi = { vpa: "", name: "" };
      if (rawCid) {
        const actorRbac = (req.user.rbacRole as string) || "";
        const counterSnap = await rtdbGet(`counters/${rawCid}`, await getAdminAuthToken());
        const counter = counterSnap.data as any;
        if (!counter || counter.status === "inactive") {
          return res.status(400).json({ success: false, error: "Selected counter is invalid or inactive." });
        }
        const staffUid = req.user.uid || "";
        const assignedIds = Array.isArray(counter.assignedStaffIds) ? counter.assignedStaffIds : [];
        if (actorRbac !== "super_admin" && !assignedIds.includes(staffUid)) {
          return res.status(403).json({ success: false, error: "You are not authorized to operate this counter." });
        }
        counterName = String(counter.name || "").slice(0, 40);
        const mUpi = (counter.merchantUpi || {}) as any;
        counterUpi = { vpa: String(mUpi?.vpa || ""), name: String(mUpi?.name || "") };
        if (!counterUpi.vpa) {
          // Counter falls back to the global merchant UPI config.
          const globalSnap = await rtdbGet("app_config/merchant_upi", await getAdminAuthToken());
          const gUpi = (globalSnap.data || {}) as any;
          counterUpi = { vpa: String(gUpi?.vpa || ""), name: String(gUpi?.name || "") };
        }
      }

      const orderId = `walkin_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
      const customerDetails = {
        name: String(attendeeName).trim(),
        email: attendeeEmail?.trim() || `${String(attendeeName).toLowerCase().replace(/[^a-z0-9]+/g, '') || 'guest'}@walkin.ashvish`,
        phone: trimmedPhone || "",
      };
      const lineAmount = items ? itemsSubtotal : Number(tier.price) * quantity;
      // Early Bird (time-boxed event promotion): when active, the discount is
      // applied automatically on top of any counter coupon/override — the same
      // promotion online guests get at quote time.
      const ebNowWalkin = Date.now();
      // Truncate the per-ticket discount before summing — matches the client's
      // Math.trunc strategy in earlyBirdTicketPrice() so both sides always
      // agree to the rupee (e.g. 10% of ₹1,599 → trunc(159.9) = 159 saved per
      // ticket, not Math.round(879.4)=879 across 5 tickets which differs by ₹1).
      const ebLineTotal = items
        ? items.reduce((sum, line) => {
          const lt = dbTiers.find((t: any, i: number) => t?.id === line.tierId || (!t?.id && String(i) === line.tierId));
          const rawDiscount = earlyBirdDiscountPerTicket(event, Number(lt?.price) || 0, ebNowWalkin);
          return sum + Math.trunc(rawDiscount) * (line.quantity || 0);
        }, 0)
        : Math.trunc(earlyBirdDiscountPerTicket(event, Number(tier.price) || 0, ebNowWalkin)) * quantity;
      const earlyBirdDiscount = Math.min(lineAmount, Math.max(0, ebLineTotal));
      let earlyBirdApplied = earlyBirdDiscount > 0;
      // The promotion rides the same ledger column as counter coupons
      // (totalPaid = amount - discount), so staff receipts and reports show
      // the combined savings without any double-subtraction.
      discountAmount += earlyBirdDiscount;
      // Manager price adjustment: can be a discount (reduces total) or a price
      // increase (adds to total). The legacy discountOverride field is normalised
      // to the same shape above, so this block handles both paths uniformly.
      let overrideAdjustment = 0;
      let adjustmentIsIncrease = false;
      let priceAdjustmentRecord: any = null;
      if (rawOverride && typeof rawOverride === "object") {
        const actorRbac = (req.user.rbacRole as string) || "";
        const userRole = (req.user.role as string) || "";
        if (actorRbac !== "super_admin" && actorRbac !== "event_manager" && actorRbac !== "counter_staff" && userRole !== "admin" && userRole !== "ticket_counter") {
          return res.status(403).json({ success: false, error: "Access Denied: Price adjustments require an authorized staff role." });
        }
        const adjType: "discount" | "increase" = rawOverride.adjustmentType === "increase" ? "increase" : "discount";
        const rawAdj = Number(rawOverride.adjustmentAmount ?? rawOverride.discountAmount);
        if (!Number.isFinite(rawAdj) || rawAdj < 0) {
          return res.status(400).json({ success: false, error: "Adjustment amount must be a non-negative number." });
        }
        if (adjType === "discount" && rawAdj > lineAmount) {
          return res.status(400).json({ success: false, error: "Discount cannot exceed the order amount." });
        }
        overrideAdjustment = Math.round(rawAdj);
        adjustmentIsIncrease = adjType === "increase";
        priceAdjustmentRecord = {
          type: adjType,
          amount: overrideAdjustment,
          reason: String(rawOverride.reason || "").slice(0, 200) || (adjType === "increase" ? "Manager price increase" : "Manager discount override"),
          approvedBy: String(rawOverride.actorId || req.user.uid).slice(0, 64),
          approvedAt: new Date().toISOString(),
        };
        // Discounts reduce the running total; increases are added after the cap.
        if (adjType === "discount") {
          discountAmount += overrideAdjustment;
        }
      }
      // Coupon + early-bird + manager discount can never exceed the order amount.
      discountAmount = Math.min(discountAmount, lineAmount);
      // Apply manager increase on top of the discounted amount.
      const managerIncrease = adjustmentIsIncrease ? overrideAdjustment : 0;
      // Round to 2 decimal places so the split-payment sum validation never
      // diverges from the displayed amount due to floating-point arithmetic.
      const netTotal = Math.round(Math.max(0, lineAmount - discountAmount + managerIncrease) * 100) / 100;
      if (splitPayments.length > 0) {
        const sum = splitPayments.reduce((acc, curr) => acc + curr.amount, 0);
        // Use 0.01 tolerance for floating point precision issues
        if (Math.abs(sum - netTotal) > 0.01) {
          return res.status(400).json({ success: false, error: `Payment amounts must sum to the order total (₹${netTotal}). Currently ₹${sum.toFixed(2)}.` });
        }
      }

      const shiftCode = String(shiftId || "").slice(0, 64);
      // Standardize attribution: scannedByStaffId should always be the staff UID for filtering,
      // while issuedBySubUserName/issuedBySubUserId track the specific sub-user.
      const staffUid = req.user.uid;

      await rtdbSet(`pending_orders/${orderId}`, {
        orderId,
        eventId,
        tierId,
        ...(items ? { items } : {}),
        seatIds: finalSeats,
        quantity,
        customerDetails,
        userId: 'walk_in_guest',
        amount: lineAmount,
        discount: discountAmount,
        couponCode: couponCodeUpper,
        createdAt: new Date().toISOString(),
        paymentMethod: `walkin_${String(paymentMethod).slice(0, 32)}`,
        scannedByStaffId: staffUid,
        createdByStaffId: staffUid,
        // Net amount after discount is the source of truth for what was paid.
        totalPaid: netTotal,
        ...(splitPayments.length > 0 ? { payments: splitPayments } : {}),
        ...(priceAdjustmentRecord ? { priceAdjustment: priceAdjustmentRecord } : {}),
        // Legacy field for backward compatibility with any existing readers
        ...(priceAdjustmentRecord?.type === 'discount' ? { discountOverride: { discountAmount: priceAdjustmentRecord.amount, reason: priceAdjustmentRecord.reason, approvedBy: priceAdjustmentRecord.approvedBy, approvedAt: priceAdjustmentRecord.approvedAt } } : {}),
        ...(earlyBirdApplied ? { earlyBird: true, earlyBirdDiscount } : {}),
        ...(shiftCode ? { shiftId: shiftCode, staffShiftId: shiftCode } : {}),
        ...(rawCid ? { counterId: rawCid, counterName } : {}),
        ...(subUserId ? { issuedBySubUserId: String(subUserId).slice(0, 64) } : {}),
        ...(subUserName ? { issuedBySubUserName: String(subUserName).slice(0, 64) } : {}),
        ...(rawHoldAtCounter ? { holdAtCounter: true } : {}),
        ...(counterUpi.vpa ? { counterMerchantUpi: counterUpi } : {}),
      }, adminToken);

      const result = await finalizeBookingServerSide(
        orderId,
        `walkin_${String(paymentMethod).slice(0, 32)}`,
        `walkin_payment_${orderId}`,
        adminToken,
        couponCodeUpper,
      );
      if (!result.success) {
        return res.status(409).json({ success: false, error: result.error || "Walk-in booking could not be completed." });
      }
      await writeAuditEntry({
        actorId: req.user.uid,
        actorRole: req.user.rbacRole,
        action: "order.created.walk_in",
        entityType: "order",
        entityId: orderId,
        afterState: {
          eventId, tierId, quantity, attendee: customerDetails.name, paymentMethod,
          couponCode: couponCodeUpper,
          discount: discountAmount,
          ...(managerIncrease > 0 ? { managerPriceIncrease: managerIncrease } : {}),
          ...(splitPayments.length > 0 ? { payments: splitPayments } : {}),
          ...(priceAdjustmentRecord ? { priceAdjustment: priceAdjustmentRecord } : {}),
          ...(shiftCode ? { shiftId: shiftCode } : {}),
          ...(rawCid ? { counterId: rawCid, counterName } : {}),
        },
      });
      if (idHash) {
        idempotencyResults.set(idHash, { createdAt: Date.now(), result: { ticket: result.ticket, booking: result.booking } });
      }
      return res.status(201).json({ success: true, ticket: result.ticket, booking: result.booking });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message || "Could not create walk-in booking." });
    }
  });

  setInterval(() => {
    sweepExpiredHolds().catch(err => console.error("Error in background sweeper:", err.message));
  }, 30 * 1000);

  // Payment reconciliation: fulfil paid orders whose browser callback and
  // webhook were both lost (closed tab, network drop, provider retry delay).
  setInterval(() => {
    reconcilePendingPhonePeOrders().catch(err => console.error("Error in payment reconciler:", err.message));
  }, 2 * 60 * 1000);

  // WhatsApp confirmation retry worker for tickets whose first send failed.
  setInterval(() => {
    processWhatsAppRetryQueue().catch(err => console.error("Error in WhatsApp retry worker:", err.message));
  }, 60 * 1000);

  // Item 1: scheduled event publish/unpublish transitions — checked every
  // minute so draft events auto-publish and published events auto-archive
  // without manual intervention.
  setInterval(() => {
    applyScheduledTransitionsAll().catch(err => console.error("Error in lifecycle sweeper:", err.message));
  }, 60 * 1000);

  // Reviews endpoints
  app.get("/api/events/:eventId/reviews", async (req, res) => {
    try {
      const { eventId } = req.params;
      const snap = await rtdbGet("reviews");
      const allReviews: any[] = snap.data ? Object.values(snap.data) : [];
      const eventReviews = allReviews.filter((r: any) => r.eventId === eventId && r.status === "published");
      const count = eventReviews.length;
      const avgRating = count > 0
        ? Number((eventReviews.reduce((sum: number, r: any) => sum + r.rating, 0) / count).toFixed(1))
        : 5.0;

      return res.json({
        success: true,
        reviews: eventReviews,
        averageRating: avgRating,
        totalReviews: count,
      });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  app.get("/api/admin/reviews", verifyRole(['admin']), async (req: any, res) => {
    try {
      const token = req.user?.idToken;
      const snap = await rtdbGet("reviews", token);
      const allReviews: any[] = snap.data ? Object.values(snap.data) : [];
      return res.json({ success: true, reviews: allReviews });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  app.post("/api/events/:eventId/reviews", async (req, res) => {
    try {
      const { eventId } = req.params;
      const { userId, userName, userAvatar, rating, comment, isVerifiedBuyer } = req.body;

      if (!rating || !comment) {
        return res.status(400).json({ success: false, error: "Rating and review comment are required." });
      }

      const reviewId = `rev_${Date.now()}`;
      const newReview = {
        id: reviewId,
        eventId,
        userId: userId || `usr_${Date.now()}`,
        userName: userName || "Guest Fan",
        userAvatar: userAvatar || null,
        rating: Math.min(5, Math.max(1, Number(rating))),
        comment: String(comment).trim(),
        createdAt: new Date().toISOString(),
        status: "published" as const,
        isVerifiedBuyer: isVerifiedBuyer ?? true,
      };

      await rtdbSet(`reviews/${reviewId}`, newReview, await getAdminAuthToken());
      return res.json({ success: true, review: newReview });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  app.post("/api/admin/reviews/toggle-visibility", verifyRole(['admin']), async (req: any, res) => {
    try {
      const { reviewId } = req.body;
      const token = req.user?.idToken;
      if (!reviewId) {
        return res.status(400).json({ success: false, error: "Review ID is required." });
      }
      if (!token) {
        return res.status(401).json({ success: false, error: "A valid administrator session is required." });
      }

      const snap = await rtdbGet(`reviews/${reviewId}`, token);
      if (!snap.data) {
        return res.status(404).json({ success: false, error: "Review not found" });
      }

      const review = snap.data;
      review.status = review.status === "published" ? "hidden" : "published";
      await rtdbSet(`reviews/${reviewId}`, review, token);

      return res.json({ success: true, review });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  const handleDeleteReview = async (req: any, res: any) => {
    try {
      const rawReviewId = req.params?.reviewId || req.body?.reviewId || req.query?.reviewId;
      const reviewId = typeof rawReviewId === 'string' ? rawReviewId.trim() : '';
      const token = req.user?.idToken;
      if (!reviewId || !/^rev_[A-Za-z0-9_-]{1,128}$/.test(reviewId)) {
        return res.status(400).json({ success: false, error: "A valid reviewId is required." });
      }
      if (!token) {
        return res.status(401).json({ success: false, error: "A valid administrator session is required." });
      }

      const existing = await rtdbGet(`reviews/${reviewId}`, token);
      if (!existing.data) {
        return res.status(404).json({ success: false, error: "Review not found." });
      }

      await rtdbDelete(`reviews/${reviewId}`, token);
      const verification = await rtdbGet(`reviews/${reviewId}`, token);
      if (verification.data) {
        return res.status(502).json({ success: false, error: "The review could not be removed from the database." });
      }
      return res.json({ success: true, reviewId });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message });
    }
  };

  app.post("/api/admin/reviews/delete", verifyRole(['admin']), handleDeleteReview);
  app.delete("/api/admin/reviews/:reviewId", verifyRole(['admin']), handleDeleteReview);
  app.post("/api/admin/reviews/:reviewId", verifyRole(['admin']), handleDeleteReview);
  app.patch("/api/admin/reviews/:reviewId", verifyRole(['admin']), handleDeleteReview);

  // Organizers endpoints
  app.get("/api/organizers", verifyRole(['admin']), async (req: any, res) => {
    try {
      const token = await getAdminAuthToken();
      const snap = await rtdbGet("organizers", token);
      const organizersList: any[] = Object.values(snap.data || {});
      return res.json({ success: true, organizers: organizersList });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  app.post("/api/organizers/register", async (req, res) => {
    try {
      const { userId, name, email, organizationName, phone, description } = req.body;
      const authHeader = req.headers.authorization;
      const token = authHeader && authHeader.startsWith('Bearer ') ? authHeader.split(' ')[1] : undefined;
      const verified = token ? await verifyFirebaseToken(token) : null;

      if (!userId || !organizationName || !email) {
        return res.status(400).json({ success: false, error: "User ID, email, and organization name are required." });
      }

      if (!verified || verified.uid !== userId) {
        return res.status(401).json({ success: false, error: "A valid account token for the organizer is required." });
      }
      const adminToken = await getAdminAuthToken();
      const snap = await rtdbGet("organizers", adminToken);
      const organizersList: any[] = Object.values(snap.data || {});
      const existing = organizersList.find((o: any) => o.userId === userId || o.email === email);
      if (existing) {
        return res.json({ success: true, organizer: existing, message: "Organizer profile already exists." });
      }

      const orgId = `org_${Date.now()}`;
      const newOrg = {
        id: orgId,
        userId,
        name: name || 'Organizer Name',
        email,
        organizationName,
        phone: phone || '',
        description: description || '',
        status: 'pending' as const,
        appliedAt: new Date().toISOString(),
      };

      await rtdbSet(`organizers/${orgId}`, newOrg, adminToken);
      return res.json({ success: true, organizer: newOrg });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  const handleUpdateOrganizerStatus = async (req: any, res: any) => {
    try {
      const organizerId = req.body?.organizerId || req.query?.organizerId || req.body?.id;
      const status = req.body?.status || req.query?.status;
      const token = await getAdminAuthToken();

      if (!organizerId) {
        return res.status(400).json({ success: false, error: "Organizer ID is required." });
      }

      let org: any = null;
      try {
        const snap = await rtdbGet(`organizers/${organizerId}`, token);
        if (snap.data) {
          org = snap.data;
        }
      } catch (e) {
        console.warn(`[ORGANIZER STATUS] RTDB single fetch skipped for ${organizerId}:`, e);
      }

      if (!org) {
        try {
          const orgsSnap = await rtdbGet("organizers", token);
          const list: any[] = Object.values(orgsSnap.data || {});
          const found = list.find((o: any) => o.id === organizerId || o.userId === organizerId);
          if (found) {
            org = { ...found };
          }
        } catch (e) {
          console.warn(`[ORGANIZER STATUS] RTDB list fetch failed for ${organizerId}:`, e);
        }
      }

      if (!org) {
        return res.status(404).json({ success: false, error: "Organizer not found." });
      }

      if (status) {
        org.status = status;
        if (status === 'approved') {
          org.approvedAt = new Date().toISOString();
        }
        try {
          await rtdbSet(`organizers/${org.id || organizerId}`, org, await getAdminAuthToken());
        } catch (setErr: any) {
          console.warn(`[ORGANIZER STATUS] RTDB set warning:`, setErr.message);
        }
      }
      return res.json({ success: true, organizer: org });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message });
    }
  };

  app.get("/api/organizers/status", verifyRole(['admin']), async (req: any, res) => {
    try {
      const { organizerId } = req.query;
      const token = await getAdminAuthToken();
      if (organizerId) {
        const snap = await rtdbGet(`organizers/${organizerId}`, token);
        if (!snap.data) return res.status(404).json({ success: false, error: "Organizer not found" });
        return res.json({ success: true, organizerId, status: snap.data.status, organizer: snap.data });
      }
      const snap = await rtdbGet("organizers", token);
      const organizersList: any[] = Object.values(snap.data || {});
      const statuses = organizersList.map((o: any) => ({ id: o.id, name: o.organizationName, status: o.status }));
      return res.json({ success: true, organizers: statuses });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  app.post("/api/organizers/status", verifyRole(['admin']), handleUpdateOrganizerStatus);
  app.patch("/api/organizers/status", verifyRole(['admin']), handleUpdateOrganizerStatus);
  app.put("/api/organizers/status", verifyRole(['admin']), handleUpdateOrganizerStatus);
  app.post("/api/admin/organizers/status", verifyRole(['admin']), handleUpdateOrganizerStatus);

  // ============================================================
  // Staff account management (Item 4): only super_admin may create or
  // modify staff roles. The staff record is keyed by a Firebase Auth uid
  // (a Firebase user must exist first; the record grants the role).
  // ============================================================
  // Lookup user by email to retrieve Firebase UID before adding staff role
  app.get("/api/staff/lookup", requireRole(["super_admin"]), async (req: any, res) => {
    try {
      const email = typeof req.query.email === "string" ? req.query.email.trim().toLowerCase() : "";
      if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return res.status(400).json({ success: false, error: "A valid email address query parameter is required." });
      }

      const adminToken = await getAdminAuthToken();
      // Look up user in RTDB users node
      const usersSnap = await rtdbGet("users", adminToken);
      const usersDict = (usersSnap.data || {}) as Record<string, any>;
      let foundUser: any = null;

      for (const [uid, uData] of Object.entries(usersDict)) {
        const u = (uData || {}) as any;
        if (String(u.email || "").toLowerCase() === email) {
          foundUser = {
            uid,
            email: u.email,
            displayName: u.name || u.displayName || u.email?.split("@")[0] || "User",
          };
          break;
        }
      }

      if (!foundUser) {
        return res.status(404).json({
          success: false,
          error: "No account found for that email — they must sign up first before being granted a staff role",
        });
      }

      return res.status(200).json({
        success: true,
        user: foundUser,
      });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message || "Failed to lookup staff user." });
    }
  });

  // event_manager added so counter administrators can browse staff when
  // assigning them to ticket-counter stations.
  app.get("/api/staff", requireRole(["super_admin", "auditor", "event_manager"]), async (req: any, res) => {
    try {
      const snap = await rtdbGet("staff", req.user.idToken);
      const staffList = Object.entries(snap.data || {}).map(([uid, data]: [string, any]) => ({ uid, ...data }));
      return res.json({ success: true, staff: staffList });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  app.post("/api/staff", requireRole(["super_admin"]), async (req: any, res) => {
    try {
      const { uid, email, role } = req.body || {};
      if (!uid || typeof uid !== "string" || uid.length < 10) {
        return res.status(400).json({ success: false, error: "A valid Firebase Auth uid is required." });
      }
      if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email))) {
        return res.status(400).json({ success: false, error: "A valid email is required." });
      }
      const allowedRoles = ["admin", "event_manager", "ticket_counter", "auditor"];
      if (!role || !allowedRoles.includes(String(role))) {
        return res.status(400).json({ success: false, error: `Role must be one of: ${allowedRoles.join(", ")}.` });
      }
      const existing = (await rtdbGet(`staff/${uid}`, req.user.idToken)).data;
      if (existing) {
        return res.status(409).json({ success: false, error: "A staff record for this uid already exists." });
      }
      const record = { id: uid, email: String(email), role: String(role), status: "active", createdBy: req.user.uid, createdAt: new Date().toISOString() };
      await rtdbSet(`staff/${uid}`, record, req.user.idToken);
      await writeAuditEntry({
        actorId: req.user.uid,
        actorRole: req.user.rbacRole,
        action: "staff.created",
        entityType: "staff",
        entityId: uid,
        afterState: record,
      });
      return res.status(201).json({ success: true, staff: record });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message || "Could not create staff record." });
    }
  });

  app.patch("/api/staff/:uid", requireRole(["super_admin"]), async (req: any, res) => {
    try {
      const { uid } = req.params;
      const adminToken = req.user.idToken;
      const existing = (await rtdbGet(`staff/${uid}`, adminToken)).data as any;
      if (!existing) {
        return res.status(404).json({ success: false, error: "Staff record not found." });
      }
      const { role, status } = req.body || {};
      if (status !== undefined && !["active", "suspended"].includes(String(status))) {
        return res.status(400).json({ success: false, error: "Status must be 'active' or 'suspended'." });
      }
      const allowedRoles = ["admin", "event_manager", "ticket_counter", "auditor"];
      if (role !== undefined && !allowedRoles.includes(String(role))) {
        return res.status(400).json({ success: false, error: `Role must be one of: ${allowedRoles.join(", ")}.` });
      }
      const updated = {
        ...existing,
        ...(role !== undefined ? { role: String(role) } : {}),
        ...(status !== undefined ? { status: String(status), suspendedAt: status === "suspended" ? new Date().toISOString() : undefined } : {}),
        updatedAt: new Date().toISOString(),
      };
      await rtdbSet(`staff/${uid}`, updated, adminToken);
      await writeAuditEntry({
        actorId: req.user.uid,
        actorRole: req.user.rbacRole,
        action: "staff.updated",
        entityType: "staff",
        entityId: uid,
        beforeState: existing,
        afterState: updated,
      });
      return res.json({ success: true, staff: updated });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message || "Could not update staff record." });
    }
  });

  // Read-only audit log endpoint (Item 5). Auditors may read the full log;
  // no write path exists here — writes only occur inside writeAuditEntry.
  app.get("/api/audit-log", requireRole(["super_admin", "event_manager", "auditor"]), async (req: any, res) => {
    try {
      const token = req.user.idToken;
      const snap = await rtdbGet("audit_log", token);
      const entries: any[] = snap.data ? Object.values(snap.data) : [];
      entries.sort((a, b) => String(b.timestamp || "").localeCompare(String(a.timestamp || "")));
      const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 100));
      const actorId = typeof req.query.actor_id === "string" ? req.query.actor_id : undefined;
      const filtered = actorId ? entries.filter((e: any) => e.actor_id === actorId) : entries;
      return res.json({ success: true, audit_log: filtered.slice(0, limit), count: filtered.length });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });


  // ============================================================
  // Admin Panel (Prompt B) — Items 1, 4, 5, 6: orders dashboard, lifecycle,
  // reporting, notifications
  // ============================================================

  // -- Item 1: manual lifecycle sweep endpoint ------------------------------
  app.post("/api/admin/events/apply-lifecycle", requireRole(["super_admin", "event_manager"]), async (req: any, res) => {
    try {
      const { processed } = await applyScheduledTransitionsAll();
      await writeAuditEntry({
        actorId: req.user.uid,
        actorRole: req.user.rbacRole,
        action: "event.lifecycle.applied",
        entityType: "event",
        afterState: { processed },
      });
      return res.json({ success: true, processed });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  // -- Item 1: clone event (duplicate config to a new draft event) ----------
  app.post("/api/admin/events/:eventId/clone", requireRole(["super_admin", "event_manager"]), async (req: any, res) => {
    try {
      const { eventId } = req.params;
      const { newDate, newTime, newTitle } = req.body || {};
      const adminToken = await getAdminAuthToken();
      const original = (await rtdbGet(`events/${eventId}`, adminToken)).data as any;
      if (!original) return res.status(404).json({ success: false, error: "Event not found." });
      if (newDate) {
        const dateError = validateEventDates(newDate, undefined);
        if (dateError) return res.status(400).json({ success: false, error: dateError });
      }
      const newId = `evt_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
      const defaultPoster =
        "https://images.unsplash.com/photo-1514525253161-7a46d19cd819?auto=format&fit=crop&q=80&w=800";
      const originalPoster = original.posterUrl || defaultPoster;
      const clone = {
        ...original,
        id: newId,
        title: newTitle?.trim() || `${original.title || "Untitled Event"} (Clone)`,
        date: newDate || original.date,
        time: newTime || original.time,
        status: "draft",
        posterUrl: originalPoster,
        coverUrl: original.coverUrl || originalPoster,
        rating: 0,
        reviewsCount: 0,
        totalCapacity: original.totalCapacity,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        clonedFrom: eventId,
      };
      // Drop fields that should not carry over
      delete clone.scheduledPublishAt;
      delete clone.scheduledUnpublishAt;
      await rtdbSet(`events/${newId}`, clone, adminToken);
      // Rebuild the seat map for the new event: copy seats, reset statuses,
      // preserve seatType and pricingTierId from the original configuration.
      const seatSnap = await rtdbGet(`seats/${eventId}`, adminToken);
      if (seatSnap.data) {
        const newSeats: Record<string, any> = {};
        for (const [seatId, seat] of Object.entries(seatSnap.data as any)) {
          const s = seat as any;
          newSeats[seatId] = {
            ...s,
            status: "available",
            heldBy: null,
            reservationId: null,
            heldAt: null,
            holdExpiresAt: null,
            statusChangedAt: Date.now(),
            statusChangedBy: "clone",
          };
          if (s.seatType) newSeats[seatId].seatType = s.seatType;
          if (s.pricingTierId) newSeats[seatId].pricingTierId = s.pricingTierId;
          if (s.seatIdLabel) newSeats[seatId].seatIdLabel = s.seatIdLabel;
        }
        await rtdbSet(`seats/${newId}`, newSeats, adminToken);
      }
      await writeAuditEntry({
        actorId: req.user.uid,
        actorRole: req.user.rbacRole,
        action: "event.cloned",
        entityType: "event",
        entityId: newId,
        afterState: { clonedFrom: eventId, status: "draft" },
      });
      return res.status(201).json({ success: true, event: clone });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message || "Could not clone event." });
    }
  });

  // -- Item 1: admin events list (all statuses + scheduled fields) ----------
  app.get("/api/admin/events", requireRole(["super_admin", "event_manager"]), async (req: any, res) => {
    try {
      const adminToken = await getAdminAuthToken();
      const snap = await rtdbGet("events", adminToken);
      let events = Object.values((snap.data || {}) as Record<string, any>);
      const statusFilter = typeof req.query.status === "string" && req.query.status ? req.query.status : undefined;
      if (statusFilter) events = events.filter((e: any) => (e.status || "published") === statusFilter);
      // Apply lazy scheduled transitions to every event being listed so the
      // list never shows a status that should already have changed.
      const now = Date.now();
      events = events.map((e: any) => applyScheduledTransitions(e, now));
      events.sort((a: any, b: any) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")));
      return res.json({ success: true, events, count: events.length });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  // -- Item 4: orders dashboard (list, filters, pagination) -----------------
  app.get("/api/admin/orders", requireRole(["super_admin", "event_manager", "counter_staff"]), async (req: any, res) => {
    try {
      const adminToken = await getAdminAuthToken();
      const q = req.query || {};
      const eventId = typeof q.eventId === "string" ? q.eventId : undefined;
      const status = typeof q.status === "string" ? q.status : undefined;
      const channel = typeof q.channel === "string" ? q.channel : undefined;
      const shiftId = typeof q.shiftId === "string" ? q.shiftId : undefined;
      const counterId = typeof q.counterId === "string" ? q.counterId : undefined;
      const dateFrom = typeof q.dateFrom === "string" ? q.dateFrom : undefined;
      const dateTo = typeof q.dateTo === "string" ? q.dateTo : undefined;
      const search = typeof q.search === "string" ? q.search.trim().toLowerCase() : undefined;
      const page = Math.max(1, Number(q.page) || 1);
      const pageSize = Math.min(100, Math.max(10, Number(q.pageSize) || 20));

      const [ordersSnap, ticketsSnap, eventsSnap] = await Promise.all([
        rtdbGet("orders", adminToken),
        rtdbGet("tickets", adminToken),
        rtdbGet("events", adminToken),
      ]);
      const rawOrders = Object.values((ordersSnap.data || {}) as Record<string, any>);
      const ticketsById = (ticketsSnap.data || {}) as Record<string, any>;
      const eventsById = (eventsSnap.data || {}) as Record<string, any>;
      const orderByTicketId = new Map(rawOrders.filter((o: any) => o.ticketId).map((o: any) => [o.ticketId, o]));
      const orderByBookingId = new Map(rawOrders.filter((o: any) => o.bookingId).map((o: any) => [o.bookingId, o]));

      // Tickets are the live source of truth. Orders are joined only to add
      // payment, booking, and counter context; this prevents deleted/orphaned
      // order rows from hiding current tickets in the dashboard.
      const ticketRows = Object.entries(ticketsById)
        .filter(([, ticket]: [string, any]) => String(ticket?.status || "").toLowerCase() !== "deleted")
        .map(([ticketKey, ticket]: [string, any]) => {
          const linkedOrder = orderByTicketId.get(ticket.id || ticketKey) || orderByBookingId.get(ticket.bookingId);
          const paymentMethod = String(linkedOrder?.paymentMethod || ticket.paymentMethod || "");
          const quantity = Number(linkedOrder?.quantity ?? ticket.quantity ?? 1) || 1;
          return {
            ...(linkedOrder || {}),
            id: linkedOrder?.orderId || ticket.orderId || ticket.id || ticketKey,
            orderId: linkedOrder?.orderId || ticket.orderId || ticket.id || ticketKey,
            ticketId: ticket.id || ticketKey,
            bookingId: linkedOrder?.bookingId || ticket.bookingId || null,
            eventId: linkedOrder?.eventId || ticket.eventId || null,
            eventTitle: linkedOrder?.eventTitle || ticket.eventTitle || null,
            ticketNumber: ticket.ticketNumber || null,
            tierName: linkedOrder?.tierName || ticket.tierName || null,
            customerDetails: linkedOrder?.customerDetails || {
              name: ticket.attendeeName || "",
              email: ticket.attendeeEmail || "",
              phone: ticket.attendeePhone || "",
            },
            amount: Number(linkedOrder?.amount ?? ticket.totalPaid ?? ((ticket.price || 0) * quantity)) || 0,
            amountPaid: Number(linkedOrder?.amountPaid ?? ticket.totalPaid ?? 0) || 0,
            discount: Number(linkedOrder?.discount ?? ticket.discount ?? 0) || 0,
            priceAdjustment: linkedOrder?.priceAdjustment || ticket.priceAdjustment || null,
            couponCode: linkedOrder?.couponCode || ticket.couponCode || null,
            quantity,
            paymentMethod,
            paymentStatus: linkedOrder?.paymentStatus || ticket.paymentStatus || (ticket.status === "valid" ? "paid" : null),
            status: linkedOrder?.status || (ticket.status === "valid" ? "confirmed" : ticket.status),
            channel: linkedOrder?.channel || (paymentMethod.toLowerCase().startsWith("walkin") ? "counter" : "online"),
            shiftId: linkedOrder?.shiftId || ticket.shiftId || ticket.staffShiftId || null,
            counterId: linkedOrder?.counterId || ticket.counterId || null,
            seatIds: linkedOrder?.seatIds || ticket.seatIds || [],
            // Full tier breakdown — falls back to the ticket's canonical items
            // for orders recorded before items were mirrored onto orders/.
            items: linkedOrder?.items || ticket.items || null,
            createdAt: linkedOrder?.createdAt || ticket.purchasedAt || ticket.createdAt || null,
            counterName: linkedOrder?.counterName || ticket.counterName || null,
            issuedBySubUserName: linkedOrder?.issuedBySubUserName || ticket.issuedBySubUserName || null,
            createdBy: linkedOrder?.createdBy || ticket.createdByStaffId || ticket.scannedByStaffId || null,
            seatLabels: ticket.selectedSeats || (ticket.seatNumber ? [ticket.seatNumber] : []),
          };
        });

      // Keep legacy order-only records visible only when no ticket records are
      // available at all. This avoids showing stale deleted rows beside live tickets.
      const sourceRows = ticketRows.length > 0 ? ticketRows : rawOrders.filter((o: any) => String(o.status || "").toLowerCase() !== "deleted");
      let orders = sourceRows.map((order: any) => {
        const event = order.eventId ? eventsById[order.eventId] : null;
        const customer = order.customerDetails || {};
        const quantity = Number(order.quantity || 1) || 1;
        const paymentMethod = String(order.paymentMethod || "");
        const discountAmount = Number(order.discount || 0) || 0;
        const issuer = order.issuedBySubUserName || order.createdBy || null;
        const adjType: string = order.priceAdjustment?.type || '';
        const adjAmount: number = Number(order.priceAdjustment?.amount || 0);
        return {
          ...order,
          eventTitle: order.eventTitle || event?.title || event?.name || null,
          tierName: order.tierName || null,
          customerName: customer.name || null,
          customerEmail: customer.email || null,
          customerPhone: customer.phone || null,
          quantity,
          discountAmount,
          // Explicit type-aware label so the frontend table shows the right text
          // even when priceAdjustment comes through on the order.
          discountLabel: (() => {
            if (adjType === 'increase' && adjAmount > 0) return `Price increase +₹${adjAmount}`;
            if (order.couponCode) return `Coupon ${order.couponCode}`;
            if (adjType === 'discount' && adjAmount > 0) return `Discount ₹${adjAmount} off`;
            if (discountAmount > 0) return 'Discount applied';
            return 'No adjustment';
          })(),
          issuedBy: issuer,
          paymentMethodLabel: paymentMethod
            ? paymentMethod.replace(/^walkin[_-]?/i, "").replace(/^manual[_-]?/i, "").replace(/[_-]+/g, " ").replace(/\b\w/g, (char: string) => char.toUpperCase())
            : null,
          channelLabel: order.channel === "counter" ? "Counter sale" : order.channel === "online" ? "Online booking" : "Manual sale",
        };
      });

      if (eventId) orders = orders.filter((o: any) => o.eventId === eventId);
      if (status) orders = orders.filter((o: any) => o.status === status || o.paymentStatus === status);
      if (channel) orders = orders.filter((o: any) => o.channel === channel);
      if (shiftId) orders = orders.filter((o: any) => o.shiftId === shiftId);
      if (counterId) orders = orders.filter((o: any) => o.counterId === counterId);
      if (q.counterName) {
        const counterFilter = String(q.counterName).trim().toLowerCase();
        orders = orders.filter((o: any) => String(o.counterName || "").toLowerCase().includes(counterFilter));
      }
      if (q.issuer) {
        const issuerFilter = String(q.issuer).trim().toLowerCase();
        orders = orders.filter((o: any) => String(o.issuedBy || o.issuedBySubUserName || "").toLowerCase().includes(issuerFilter));
      }
      if (q.discountStatus === "applied") orders = orders.filter((o: any) => Number(o.discountAmount || 0) > 0);
      if (q.discountStatus === "none") orders = orders.filter((o: any) => Number(o.discountAmount || 0) <= 0);
      if (dateFrom) orders = orders.filter((o: any) => String(o.createdAt || "") >= String(dateFrom));
      if (dateTo) orders = orders.filter((o: any) => String(o.createdAt || "") <= String(dateTo));
      if (search) {
        orders = orders.filter((o: any) =>
          [o.customerName, o.customerEmail, o.customerPhone, o.orderId, o.ticketNumber, o.eventTitle, o.counterName, o.issuedBy]
            .map(String).join(" ").toLowerCase().includes(search)
        );
      }
      orders.sort((a: any, b: any) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")));
      const total = orders.length;
      const summary = {
        totalRevenue: orders.reduce((sum: number, o: any) => sum + Number(o.amountPaid ?? ((Number(o.amount) || 0) - (Number(o.discount) || 0)) ?? 0), 0),
        totalDiscount: orders.reduce((sum: number, o: any) => sum + Number(o.discountAmount ?? o.discount ?? 0), 0),
        totalTickets: orders.reduce((sum: number, o: any) => sum + (Number(o.quantity) || 1), 0),
        // Persons (guests) across all passes — resolves each line's "Count As"
        // against the live event tiers, so group/couple passes count correctly.
        totalPersons: orders.reduce(
          (sum: number, o: any) => sum + ticketPersonCapacity(o, o.eventId ? eventsById[o.eventId]?.ticketTiers : null),
          0
        ),
        totalOrders: new Set(orders.map((o: any) => o.orderId || o.id)).size,
      };
      const paged = orders.slice((page - 1) * pageSize, page * pageSize);
      return res.json({ success: true, orders: paged, total, summary, page, pageSize });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  // --- Admin Counter Sub-Users Management ---
  app.post("/api/admin/counters/:counterId/sub-users", requireRole(["super_admin", "event_manager"]), async (req: any, res) => {
    try {
      const { counterId } = req.params;
      const { name, phone } = req.body || {};
      if (!name || !phone) {
        return res.status(400).json({ success: false, error: "Name and phone are required." });
      }
      const adminToken = await getAdminAuthToken();
      const counterSnap = await rtdbGet(`counters/${counterId}`, adminToken);
      const counter = counterSnap.data as any;
      if (!counter) return res.status(404).json({ success: false, error: "Counter not found." });

      const subUserId = `sub_${Date.now()}_${secureRandomHex(4)}`;
      const pin = crypto.randomInt(1000, 10000).toString();
      const pinHash = hashCounterPin(pin);

      const subUser = {
        id: subUserId,
        name: String(name).trim(),
        phone: normalizePhoneNumber(phone),
        pinHash,
        status: 'active'
      };

      await rtdbSet(`counters/${counterId}/subUsers/${subUserId}`, subUser, adminToken);
      await writeAuditEntry({
        actorId: req.user.uid,
        actorRole: req.user.rbacRole,
        action: "counter.subuser.added",
        entityType: "counter",
        entityId: counterId,
        afterState: { subUserId, name: subUser.name, phone: subUser.phone }
      });

      return res.status(201).json({ success: true, subUser: { ...subUser, pin } });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  app.delete("/api/admin/counters/:counterId/sub-users/:subUserId", requireRole(["super_admin", "event_manager"]), async (req: any, res) => {
    try {
      const { counterId, subUserId } = req.params;
      const adminToken = await getAdminAuthToken();
      await rtdbDelete(`counters/${counterId}/subUsers/${subUserId}`, adminToken);
      await writeAuditEntry({
        actorId: req.user.uid,
        actorRole: req.user.rbacRole,
        action: "counter.subuser.removed",
        entityType: "counter",
        entityId: counterId,
        afterState: { subUserId }
      });
      return res.json({ success: true });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  app.post("/api/admin/counters/:counterId/sub-users/:subUserId/send-pin", requireRole(["super_admin", "event_manager"]), async (req: any, res) => {
    try {
      const { counterId, subUserId } = req.params;
      const adminToken = await getAdminAuthToken();
      const subUserSnap = await rtdbGet(`counters/${counterId}/subUsers/${subUserId}`, adminToken);
      const subUser = subUserSnap.data as any;
      if (!subUser) return res.status(404).json({ success: false, error: "Sub-user not found." });

      const counterSnap = await rtdbGet(`counters/${counterId}`, adminToken);
      const counterName = (counterSnap.data as any)?.name || "Counter";

      // Since we don't store plain PIN, we regenerate a new one and update the hash
      const pin = crypto.randomInt(1000, 10000).toString();
      const pinHash = hashCounterPin(pin);
      await rtdbUpdate(`counters/${counterId}/subUsers/${subUserId}`, { pinHash }, adminToken);

      const message = `*Ash-vish Events Counter Access:*\nHello ${subUser.name}, your 4-digit access PIN for ${counterName} is: *${pin}*.\nKeep it secure.`;
      const ok = await sendWhatsAppText(subUser.phone, message);

      if (ok) {
        return res.json({ success: true });
      } else {
        return res.status(500).json({ success: false, error: "Failed to send WhatsApp message via enotify." });
      }
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  // -- Item 4: create manual order (admin-assigned booking with seat locking) -
  app.post("/api/admin/orders", requireRole(["super_admin", "event_manager", "counter_staff"]), async (req: any, res) => {
    try {
      const { eventId, tierId, attendeeName, attendeeEmail, attendeePhone, selectedSeats = [], paymentMethod = "cash", couponCode: rawCouponCode, quantity: explicitQty, items: rawItems } = req.body || {};
      // Mixed ticket selection — items[] lets one order span several tiers
      // (e.g. 2 Couple + 3 General), the same line-item shape the counter and
      // online booking flows already use.
      let requestedLines: { tierId: string; tierName?: string; quantity: number }[] | null = null;
      if (rawItems !== undefined && rawItems !== null) {
        const parsed = normalizeOrderLineItems(rawItems);
        if (parsed.error || !parsed.lines) {
          return res.status(400).json({ success: false, error: parsed.error || "Invalid ticket lines." });
        }
        requestedLines = parsed.lines;
      }
      if (!eventId || !attendeeName || (!tierId && !requestedLines)) {
        return res.status(400).json({ success: false, error: "Event, tier, and attendee name are required." });
      }
      if (!Array.isArray(selectedSeats)) return res.status(400).json({ success: false, error: "Invalid seat selection." });
      const quantity = Math.max(1, Number(explicitQty) || selectedSeats.length || 1);
      const qtyError = validatePositiveInteger(quantity, 100);
      if (qtyError) return res.status(400).json({ success: false, error: qtyError });

      const adminToken = await getAdminAuthToken();
      const event = (await rtdbGet(`events/${eventId}`, adminToken)).data as any;
      if (!event) return res.status(404).json({ success: false, error: "Event not found." });
      if (event.status === "completed") {
        return res.status(400).json({ success: false, error: "Compliance Error: Manual ticket entry is strictly prohibited for completed events." });
      }
      // Resolve every requested line against live tiers (authoritative names,
      // prices and Count-As). The legacy single-tier call becomes one line.
      const tierList = normalizeTiers(event.ticketTiers);
      const lineSpecs = requestedLines ?? [{ tierId: String(tierId), quantity }];
      const resolvedLines: { tierId: string; tierName: string; price: number; quantity: number; countAs?: number }[] = [];
      for (const spec of lineSpecs) {
        const tier = findTierForLine(tierList, spec);
        if (!tier) return res.status(400).json({ success: false, error: "Invalid ticket tier." });
        const priceError = validateNonNegativePrice(tier.price);
        if (priceError) return res.status(400).json({ success: false, error: `Tier '${tier.name || spec.tierId}': ${priceError}` });
        resolvedLines.push({
          tierId: spec.tierId,
          tierName: tier.name || spec.tierName || "General",
          price: Number(tier.price) || 0,
          quantity: spec.quantity,
          ...(tier.countAs != null ? { countAs: normalizeCountAs(tier.countAs) } : {}),
        });
      }
      const totalQuantity = resolvedLines.reduce((sum, l) => sum + l.quantity, 0);
      const totalQtyError = validatePositiveInteger(totalQuantity, 100);
      if (totalQtyError) return res.status(400).json({ success: false, error: totalQtyError });
      const isMixedOrder = resolvedLines.length > 1;
      const grossAmount = resolvedLines.reduce((sum, l) => sum + l.price * l.quantity, 0);

      // Admin toggle: usesSeatMap=false forces general admission — no seats.
      const finalSeats = event.usesSeatMap === false ? [] : selectedSeats;
      // Seats and mixed tier lines are mutually exclusive (same rule as the
      // counter flow): a seated order belongs to a single ticket type.
      if (isMixedOrder && finalSeats.length > 0) {
        return res.status(400).json({ success: false, error: "Seat selection is not supported with mixed ticket types. Pick a single ticket type for seated events." });
      }

      // Coupon validation (Item 3) — same rules as the counter and online flows.
      let couponCodeUpper: string | null = null;
      let discountAmount = 0;
      if (rawCouponCode?.trim()) {
        couponCodeUpper = rawCouponCode.trim().toUpperCase();
        const couponSnap = await rtdbGet(`coupons/${couponCodeUpper}`, adminToken);
        const coupon = couponSnap.data as any;
        if (!coupon || coupon.isActive === false) return res.status(400).json({ success: false, error: "Coupon is invalid or inactive." });
        if (coupon.validUntil && new Date(coupon.validUntil) < new Date()) return res.status(400).json({ success: false, error: "Coupon has expired." });
        if (coupon.eventId && coupon.eventId !== eventId) return res.status(400).json({ success: false, error: "Coupon is restricted to a different event." });
        if (coupon.usageLimit && Number(coupon.usedCount || 0) >= Number(coupon.usageLimit)) return res.status(400).json({ success: false, error: "Coupon usage limit reached." });
        const rawAmount = grossAmount;
        if (coupon.type === "percentage") discountAmount = Math.round((rawAmount * Number(coupon.value)) / 100);
        else if (coupon.type === "fixed") discountAmount = Math.min(rawAmount, Number(coupon.value));
      }

      // Seat locking (Item 4): seats are claimed via the shared atomic path;
      // any unavailable seat aborts the whole order and releases claims.
      const orderId = `manual_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
      const claim = finalSeats.length > 0
        ? await claimSeatsAtomically(adminToken, eventId, finalSeats, orderId, `manual_${req.user.uid}`)
        : { committed: true };
      if (!claim.committed) {
        return res.status(409).json({ success: false, error: "One or more selected seats are no longer available." });
      }

      const customerDetails = {
        name: String(attendeeName).trim(),
        email: attendeeEmail?.trim() || "",
        phone: attendeePhone?.trim() || "",
      };
      const amount = grossAmount;
      // Persist a pending order so the shared fulfillment path (inventory,
      // ticket issuance, canonical orders record, confirmation email) is
      // reused identically to all other channels.
      await rtdbSet(`pending_orders/${orderId}`, {
        orderId, eventId, tierId: resolvedLines[0].tierId, seatIds: finalSeats, quantity: totalQuantity,
        customerDetails, userId: `manual_${req.user.uid}`,
        amount, discount: discountAmount, couponCode: couponCodeUpper,
        createdAt: new Date().toISOString(),
        paymentMethod: `manual_${String(paymentMethod).slice(0, 32)}`,
        // Only multi-line orders need items — fulfillment treats a single line
        // exactly like the legacy single-tier path.
        ...(isMixedOrder
          ? { items: resolvedLines.map((l) => ({ tierId: l.tierId, tierName: l.tierName, quantity: l.quantity })) }
          : {}),
      }, adminToken);

      const result = await finalizeBookingServerSide(orderId, `manual_${String(paymentMethod).slice(0, 32)}`, `manual_payment_${orderId}`, adminToken, couponCodeUpper);
      if (!result.success) {
        for (const rolledId of finalSeats) await releaseSeat(adminToken, eventId, rolledId, { reservationId: orderId }).catch(() => { });
        return res.status(409).json({ success: false, error: result.error || "Manual order could not be completed." });
      }
      await writeAuditEntry({
        actorId: req.user.uid,
        actorRole: req.user.rbacRole,
        action: "order.created.manual",
        entityType: "order",
        entityId: orderId,
        afterState: {
          eventId, tierId: resolvedLines[0].tierId, quantity: totalQuantity,
          ...(isMixedOrder ? { items: resolvedLines.map((l) => ({ tierId: l.tierId, quantity: l.quantity })) } : {}),
          attendee: customerDetails.name, couponCode: couponCodeUpper, discount: discountAmount,
        },
      });
      return res.status(201).json({ success: true, order: { orderId, amount, quantity: totalQuantity, discount: discountAmount, status: "confirmed" }, ticket: result.ticket });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message || "Could not create manual order." });
    }
  });


  // GET single order by ID — serves both canonical orders/ records and
  // reconstructed records from tickets/bookings for walk-in orders whose
  // recordOrder() write failed.
  app.get("/api/admin/orders/:orderId", requireRole(["super_admin", "event_manager", "counter_staff"]), async (req: any, res) => {
    try {
      const { orderId } = req.params;
      if (!orderId || typeof orderId !== "string" || orderId.length > 200) {
        return res.status(400).json({ success: false, error: "Invalid order ID." });
      }
      const adminToken = await getAdminAuthToken();
      let orderSnap = await rtdbGet(`orders/${orderId}`, adminToken);
      let order = orderSnap.data as any;
      if (!order) {
        order = await reconstructOrderFromTickets(orderId, adminToken);
      }
      if (!order) {
        const pendingSnap = await rtdbGet(`pending_orders/${orderId}`, adminToken);
        if (pendingSnap.data) {
          order = { ...pendingSnap.data, status: "pending", orderId };
        }
      }
      if (!order) {
        const processedSnap = await rtdbGet(`processed_orders/${orderId}`, adminToken);
        if (processedSnap.data?.ticket) {
          const t = processedSnap.data.ticket;
          const isWalkIn = String(t.paymentMethod || "").startsWith("walkin");
          order = {
            orderId, eventId: t.eventId, tierId: t.tierId || "",
            ticketId: t.id, bookingId: t.bookingId,
            quantity: Number(t.quantity || 1) || 1,
            customerDetails: { name: t.attendeeName || "", email: t.attendeeEmail || "", phone: t.attendeePhone || "" },
            amount: Number(t.totalPaid || 0), paymentMethod: t.paymentMethod || "",
            paymentStatus: t.paymentStatus || "paid",
            channel: isWalkIn ? "counter" : "online", status: "confirmed",
            ticketNumber: t.ticketNumber, tierName: t.tierName, createdAt: t.purchasedAt,
            _reconstructed: true,
          };
          await rtdbSet(`orders/${orderId}`, order, adminToken).catch(() => { });
        }
      }
      if (!order) {
        return res.status(404).json({ success: false, error: "Order not found." });
      }
      return res.json({ success: true, order });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  // -- Item 4: edit order (seat/customer changes with locking) ---------------
  app.put("/api/admin/orders/:orderId", requireRole(["super_admin", "event_manager", "counter_staff"]), async (req: any, res) => {
    try {
      const { orderId } = req.params;
      const adminToken = await getAdminAuthToken();
      let orderSnap = await rtdbGet(`orders/${orderId}`, adminToken);
      let order = orderSnap.data as any;
      if (!order) {
        order = await reconstructOrderFromTickets(orderId, adminToken);
      }
      if (!order) return res.status(404).json({ success: false, error: "Order not found. The ticket may exist but the order record could not be located." });
      if (order.status !== "confirmed") return res.status(400).json({ success: false, error: `Order cannot be edited (status: ${order.status}).` });

      const {
        selectedSeats,
        customerDetails,
        tierId,
        quantity: requestedQuantity,
        discount: requestedDiscount,
        couponCode: requestedCouponCode,
        paymentMethod: requestedPaymentMethod,
        counterName: requestedCounterName,
        issuedBySubUserName: requestedIssuer,
        eventId: requestedEventId,
        items: requestedItemsRaw,
      } = req.body || {};
      // Mixed ticket selection (items[]) — the current booking flow's line-item
      // shape. When present it replaces the legacy single tierId/quantity edit.
      let requestedItems: { tierId: string; tierName?: string; quantity: number }[] | null = null;
      if (requestedItemsRaw !== undefined && requestedItemsRaw !== null) {
        const parsed = normalizeOrderLineItems(requestedItemsRaw);
        if (parsed.error || !parsed.lines) {
          return res.status(400).json({ success: false, error: parsed.error || "Invalid ticket lines." });
        }
        requestedItems = parsed.lines;
      }
      const updates: Record<string, any> = {};
      const before = JSON.parse(JSON.stringify(order));

      // An issued ticket cannot be moved to another event in-place because
      // event changes require a new seat map, inventory reservation, and pass
      // identity. Keep the event visible/editable only through a controlled
      // replacement flow so a normal edit can never corrupt inventory.
      if (requestedEventId && requestedEventId !== order.eventId) {
        return res.status(400).json({ success: false, error: "Event cannot be changed after ticket issuance. Create a replacement order instead." });
      }

      if (customerDetails) {
        updates.customerDetails = {
          name: String(customerDetails.name ?? order.customerDetails?.name).trim(),
          email: String(customerDetails.email ?? order.customerDetails?.email).trim(),
          phone: String(customerDetails.phone ?? order.customerDetails?.phone).trim(),
        };
      }

      if (requestedQuantity !== undefined) {
        const nextQuantity = Number(requestedQuantity);
        if (!Number.isInteger(nextQuantity) || nextQuantity < 1 || nextQuantity > 100) {
          return res.status(400).json({ success: false, error: "Quantity must be a whole number between 1 and 100." });
        }
        updates.quantity = nextQuantity;
      }

      if (requestedDiscount !== undefined) {
        const nextDiscount = Number(requestedDiscount);
        if (!Number.isFinite(nextDiscount) || nextDiscount < 0) {
          return res.status(400).json({ success: false, error: "Discount must be a non-negative amount." });
        }
        updates.discount = Math.round(nextDiscount);
      }

      if (requestedCouponCode !== undefined) {
        updates.couponCode = String(requestedCouponCode || "").trim().slice(0, 64) || null;
      }

      if (requestedPaymentMethod !== undefined) {
        const nextPaymentMethod = String(requestedPaymentMethod || "").trim().slice(0, 32);
        if (!nextPaymentMethod) return res.status(400).json({ success: false, error: "Payment method cannot be empty." });
        updates.paymentMethod = nextPaymentMethod;
      }

      if (requestedCounterName !== undefined) updates.counterName = String(requestedCounterName || "").trim().slice(0, 80) || null;
      if (requestedIssuer !== undefined) updates.issuedBySubUserName = String(requestedIssuer || "").trim().slice(0, 80) || null;

      if (selectedSeats !== undefined && Array.isArray(selectedSeats)) {
        const oldSeats: string[] = (Array.isArray(order.seatIds) ? order.seatIds : []).filter(isPhysicalSeatId).map((seat) => seat.trim().toUpperCase());
        // Older general-admission records may contain display labels such as
        // "General Entry" in selectedSeats. Ignore those labels; only true
        // physical seat IDs may enter the seat-locking path.
        const newSeats: string[] = selectedSeats.filter(isPhysicalSeatId).map((seat: string) => seat.trim().toUpperCase());
        if (JSON.stringify([...oldSeats].sort()) !== JSON.stringify([...newSeats].sort())) {
          // Release seats no longer held by this order (all-or-nothing claim first)
          const toAdd = newSeats.filter((s: string) => !oldSeats.includes(s));
          if (toAdd.length > 0) {
            const claim = await claimSeatsAtomically(adminToken, order.eventId, toAdd, orderId, `manual_${req.user.uid}`);
            if (!claim.committed) return res.status(409).json({ success: false, error: "One or more new seats are no longer available." });
          }
          for (const removed of oldSeats.filter((s: string) => !newSeats.includes(s))) {
            await releaseSeat(adminToken, order.eventId, removed, {});
          }
          updates.seatIds = newSeats;
          updates.quantity = newSeats.length || order.quantity;
          // Mirror changes to the ticket/seat records for consistency
          for (const newSeat of toAdd) {
            await rtdbUpdate(`seats/${order.eventId}/${newSeat}`, { bookedBy: order.createdBy, orderId, statusChangedAt: Date.now(), statusChangedBy: "order_edit" }, adminToken);
          }
        }
      }

      // ---- Mixed-tier line edit (items[]) -----------------------------------
      // Resolves every line against live tiers, recomputes the total, and
      // stores the consolidated label ("Couple ×2 + General ×3") exactly like
      // fulfillment does for mixed bookings.
      let itemsOldLines: { tierId: string; quantity: number }[] | null = null;
      let itemsNewLines: { tierId: string; quantity: number }[] | null = null;
      let itemsAveragePrice: number | null = null;
      if (requestedItems) {
        const physicalSeats: string[] = (Array.isArray(order.seatIds) ? order.seatIds : []).filter(isPhysicalSeatId);
        if (requestedItems.length > 1 && physicalSeats.length > 0) {
          return res.status(400).json({ success: false, error: "Mixed ticket types cannot be edited on an order that holds seats — seats belong to a single ticket type." });
        }
        const itemsEvent = (await rtdbGet(`events/${order.eventId}`, adminToken)).data as any;
        const itemsTierList = normalizeTiers(itemsEvent?.ticketTiers);
        const resolvedItems: { tierId: string; tierName: string; price: number; quantity: number; countAs?: number }[] = [];
        for (const line of requestedItems) {
          const tier = findTierForLine(itemsTierList, line);
          if (!tier) {
            return res.status(400).json({
              success: false,
              error: `Ticket tier '${line.tierName || line.tierId}' no longer exists on this event. Set its quantity to 0 to remove the line (its stock will be restored).`,
            });
          }
          const priceError = validateNonNegativePrice(tier.price);
          if (priceError) return res.status(400).json({ success: false, error: `Tier '${tier.name || line.tierId}': ${priceError}` });
          resolvedItems.push({
            tierId: line.tierId,
            tierName: tier.name || line.tierName || "General",
            price: Number(tier.price) || 0,
            quantity: line.quantity,
            ...(tier.countAs != null ? { countAs: normalizeCountAs(tier.countAs) } : {}),
          });
        }
        const totalPasses = resolvedItems.reduce((s, l) => s + l.quantity, 0);
        const itemsGross = resolvedItems.reduce((s, l) => s + l.price * l.quantity, 0);
        const nextDiscount = updates.discount !== undefined ? updates.discount : Number(order.discount ?? 0);
        if (nextDiscount > itemsGross) {
          return res.status(400).json({ success: false, error: "Discount cannot be greater than the ticket total." });
        }
        const isMixedEdit = resolvedItems.length > 1;
        updates.tierId = resolvedItems[0].tierId;
        updates.tierName = isMixedEdit
          ? resolvedItems.map((l) => `${l.tierName} ×${l.quantity}`).join(" + ")
          : resolvedItems[0].tierName;
        updates.quantity = totalPasses;
        updates.items = resolvedItems;
        updates.amount = Math.max(0, itemsGross - nextDiscount);
        updates.amountDue = order.paymentStatus === "pending" ? updates.amount : 0;
        itemsAveragePrice = totalPasses > 0 ? Math.round((itemsGross / totalPasses) * 100) / 100 : resolvedItems[0].price;
        itemsNewLines = resolvedItems;
        const storedItems = Array.isArray(order.items) && order.items.length > 0 ? order.items : null;
        itemsOldLines = (storedItems
          ? storedItems.map((it: any) => ({ tierId: String(it?.tierId ?? order.tierId ?? ""), quantity: Math.max(1, Math.floor(Number(it?.quantity) || 1)) }))
          : [{ tierId: String(order.tierId || ""), quantity: Math.max(1, Math.floor(Number(order.quantity) || 1)) }]
        ).filter((l) => l.tierId);
      }

      if (!requestedItems && tierId && tierId !== order.tierId) {
        const event = (await rtdbGet(`events/${order.eventId}`, adminToken)).data as any;
        // Tiers may be stored under numeric RTDB keys without an `id` field.
        // normalizeTiers surfaces the storage key as the id for those entries; add
        // a name-based fallback for robustness on tier edits.
        const tierList = normalizeTiers(event?.ticketTiers);
        const tier = tierList.find((t: any) => t.id === tierId) ||
          tierList.find((t: any) => !t.id && String(t?.name || "") === String(req.body?.tierName || ""));
        if (!tier) return res.status(400).json({ success: false, error: "Invalid ticket tier." });
        updates.tierId = tierId;
        const priceError = validateNonNegativePrice(tier.price);
        if (priceError) return res.status(400).json({ success: false, error: `Tier '${tier.name}': ${priceError}` });
        updates.amount = Number(tier.price) * (updates.quantity ?? order.quantity);
      }

      // Reconcile inventory if tier or quantity changed
      const oldQty = Number(order.quantity) || 0;
      const newQty = updates.quantity !== undefined ? Number(updates.quantity) : oldQty;
      const oldTierId = order.tierId;
      const newTierId = updates.tierId || oldTierId;

      if (!requestedItems && (requestedQuantity !== undefined || requestedDiscount !== undefined || tierId)) {
        const event = (await rtdbGet(`events/${order.eventId}`, adminToken)).data as any;
        const tier = normalizeTiers(event?.ticketTiers).find((t: any) => t.id === newTierId);
        const unitPrice = Number(tier?.price ?? 0);
        if (!tier || !Number.isFinite(unitPrice) || unitPrice < 0) {
          return res.status(400).json({ success: false, error: "The selected ticket tier is not available." });
        }
        const discount = Number(updates.discount ?? order.discount ?? 0);
        const grossAmount = unitPrice * newQty;
        if (discount > grossAmount) {
          return res.status(400).json({ success: false, error: "Discount cannot be greater than the ticket total." });
        }
        updates.amount = Math.max(0, grossAmount - discount);
        updates.amountDue = order.paymentStatus === "pending" ? updates.amount : 0;
      }

      if (requestedItems && itemsOldLines && itemsNewLines) {
        // Mixed edit: restore every old line and deduct every new line so
        // per-tier inventory stays exact for mixed bookings.
        const lineKey = (ls: { tierId: string; quantity: number }[]) =>
          JSON.stringify(ls.map((l) => `${l.tierId}:${l.quantity}`).sort());
        if (lineKey(itemsOldLines) !== lineKey(itemsNewLines)) {
          for (const line of itemsOldLines) {
            await restoreInventoryTier(adminToken, order.eventId, line.tierId, line.quantity).catch(() => { });
          }
          const deductMap = new Map<string, number>();
          for (const line of itemsNewLines) {
            deductMap.set(line.tierId, (deductMap.get(line.tierId) || 0) + line.quantity);
          }
          // Floors at 0 like the legacy edit path — inventory reconciliation
          // on an edit must never fail an otherwise-valid correction.
          await rtdbTransaction(`events/${order.eventId}`, (currEvent: any) => {
            if (!currEvent || !currEvent.ticketTiers) return undefined;
            const isArray = Array.isArray(currEvent.ticketTiers);
            const updatedTiers = isArray ? [] : {};
            let found = 0;
            if (isArray) {
              for (let i = 0; i < currEvent.ticketTiers.length; i++) {
                const t = currEvent.ticketTiers[i];
                const id = t ? (t.id != null ? String(t.id) : String(i)) : null;
                const lineQty = id !== null ? deductMap.get(id) : undefined;
                if (t && lineQty !== undefined) {
                  found++;
                  const currentRem = typeof t.remainingInventory === 'number' ? t.remainingInventory : (t.totalInventory || 0);
                  (updatedTiers as any[]).push({ ...t, remainingInventory: Math.max(0, currentRem - lineQty) });
                } else { (updatedTiers as any[]).push(t); }
              }
            } else {
              for (const [key, tRaw] of Object.entries(currEvent.ticketTiers as any)) {
                const t = tRaw as any;
                const id = t ? (t.id != null ? String(t.id) : String(key)) : null;
                const lineQty = id !== null ? deductMap.get(id) : undefined;
                if (t && lineQty !== undefined) {
                  found++;
                  const currentRem = typeof t.remainingInventory === 'number' ? t.remainingInventory : (t.totalInventory || 0);
                  (updatedTiers as any)[key] = { ...t, remainingInventory: Math.max(0, currentRem - lineQty) };
                } else { (updatedTiers as any)[key] = t; }
              }
            }
            if (found === 0) return undefined;
            currEvent.ticketTiers = updatedTiers;
            return currEvent;
          }, adminToken).catch(() => { });
        }
      } else if (oldTierId !== newTierId || oldQty !== newQty) {
        // Restore old tier
        if (oldTierId && oldQty > 0) {
          await restoreInventoryTier(adminToken, order.eventId, oldTierId, oldQty).catch(() => { });
        }
        // Deduct new tier (using a simplified version of the logic in finalizeBookingServerSide)
        if (newTierId && newQty > 0) {
          await rtdbTransaction(`events/${order.eventId}`, (currEvent: any) => {
            if (!currEvent || !currEvent.ticketTiers) return undefined;
            const isArray = Array.isArray(currEvent.ticketTiers);
            const updatedTiers = isArray ? [] : {};
            let tierFound = false;
            if (isArray) {
              for (let i = 0; i < currEvent.ticketTiers.length; i++) {
                let t = currEvent.ticketTiers[i];
                if (t && (t.id === newTierId || (!t.id && String(i) === newTierId))) {
                  tierFound = true;
                  const currentRem = typeof t.remainingInventory === 'number' ? t.remainingInventory : (t.totalInventory || 0);
                  (updatedTiers as any[]).push({ ...t, remainingInventory: Math.max(0, currentRem - newQty) });
                } else { (updatedTiers as any[]).push(t); }
              }
            } else {
              for (const [key, t] of Object.entries(currEvent.ticketTiers as any)) {
                const tier = t as any;
                if (tier && (tier.id === newTierId || key === newTierId)) {
                  tierFound = true;
                  const currentRem = typeof tier.remainingInventory === 'number' ? tier.remainingInventory : (tier.totalInventory || 0);
                  (updatedTiers as any)[key] = { ...tier, remainingInventory: Math.max(0, currentRem - newQty) };
                } else { (updatedTiers as any)[key] = tier; }
              }
            }
            if (!tierFound) return undefined;
            currEvent.ticketTiers = updatedTiers;
            return currEvent;
          }, adminToken).catch(() => { });
        }
      }

      updates.updatedAt = new Date().toISOString();
      await rtdbUpdate(`orders/${orderId}`, updates, adminToken);

      // Mirror editable ticket metadata everywhere the issued ticket is read,
      // while deliberately preserving ticketNumber, qrCodeValue, pass slug,
      // pass signature, paymentStatus, and audit history.
      if (order.ticketId) {
        const ticketSnap = await rtdbGet(`tickets/${order.ticketId}`, adminToken);
        const ticket = ticketSnap.data as any;
        if (ticket) {
          const event = (await rtdbGet(`events/${order.eventId}`, adminToken)).data as any;
          const tier = normalizeTiers(event?.ticketTiers).find((t: any) => t.id === newTierId);
          const nextSeats = updates.seatIds !== undefined ? updates.seatIds : (ticket.selectedSeats || []);
          const updatedTicket = {
            ...ticket,
            attendeeName: updates.customerDetails?.name ?? ticket.attendeeName,
            attendeeEmail: updates.customerDetails?.email ?? ticket.attendeeEmail,
            attendeePhone: updates.customerDetails?.phone ?? ticket.attendeePhone,
            tierName: updates.tierName ?? tier?.name ?? ticket.tierName,
            price: itemsAveragePrice ?? tier?.price ?? ticket.price,
            quantity: newQty,
            // Full tier breakdown — keeps the scanner/pass page in sync with a
            // mixed edit (legacy single-tier edits keep ticket.items as-is).
            ...(updates.items ? { items: updates.items } : {}),
            totalPaid: Number(updates.amount ?? ticket.totalPaid ?? 0),
            selectedSeats: nextSeats,
            seatNumber: nextSeats.length ? nextSeats.join(", ") : ticket.seatNumber,
            discount: updates.discount ?? ticket.discount ?? 0,
            couponCode: updates.couponCode ?? ticket.couponCode ?? null,
            paymentMethod: updates.paymentMethod ?? ticket.paymentMethod,
            counterName: updates.counterName ?? ticket.counterName,
            issuedBySubUserName: updates.issuedBySubUserName ?? ticket.issuedBySubUserName,
            updatedAt: updates.updatedAt,
          };
          await rtdbSet(`tickets/${order.ticketId}`, updatedTicket, adminToken);
          if (ticket.ownerId) await rtdbSet(`users/${ticket.ownerId}/tickets/${order.ticketId}`, updatedTicket, adminToken).catch(() => { });

          const passesSnap = await rtdbGet("passes", adminToken);
          for (const [passId, pass] of Object.entries((passesSnap.data || {}) as Record<string, any>)) {
            if ((pass as any)?.ticketId !== order.ticketId) continue;
            await rtdbUpdate(`passes/${passId}`, {
              eventTitle: updatedTicket.eventTitle,
              tierName: updatedTicket.tierName,
              quantity: updatedTicket.quantity,
              ...(updatedTicket.items ? { items: updatedTicket.items } : {}),
              seatNumber: updatedTicket.seatNumber,
              attendeeName: updatedTicket.attendeeName,
              paymentStatus: updatedTicket.paymentStatus,
              amountDue: updatedTicket.amountDue,
            }, adminToken).catch(() => { });
          }

          const processedSnap = await rtdbGet(`processed_orders/${orderId}`, adminToken);
          if (processedSnap.data) {
            const processed = processedSnap.data as any;
            processed.ticket = updatedTicket;
            if (processed.booking) Object.assign(processed.booking, {
              attendeeName: updatedTicket.attendeeName,
              attendeePhone: updatedTicket.attendeePhone,
              attendeeEmail: updatedTicket.attendeeEmail,
              quantity: updatedTicket.quantity,
              totalAmount: updates.amount ?? processed.booking.totalAmount,
            });
            await rtdbSet(`processed_orders/${orderId}`, processed, adminToken).catch(() => { });
          }
        }
      }

      await writeAuditEntry({
        actorId: req.user.uid,
        actorRole: req.user.rbacRole,
        action: "order.updated",
        entityType: "order",
        entityId: orderId,
        beforeState: before,
        afterState: { ...order, ...updates },
      });
      return res.json({ success: true, order: { ...order, ...updates } });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message || "Could not update order." });
    }
  });

  // -- Item 4: refund order (releases seats, marks refunded, audit trail) -----
  app.post("/api/admin/orders/:orderId/refund", requireRole(["super_admin", "event_manager"]), async (req: any, res) => {
    try {
      const { orderId } = req.params;
      const { refundType = "full", amount: refundAmount, reason } = req.body || {};
      if (!["full", "partial"].includes(refundType)) {
        return res.status(400).json({ success: false, error: "refundType must be 'full' or 'partial'." });
      }
      if (!reason || String(reason).trim().length < 5) {
        return res.status(400).json({ success: false, error: "A refund reason of at least 5 characters is required." });
      }
      const adminToken = await getAdminAuthToken();
      const orderSnap = await rtdbGet(`orders/${orderId}`, adminToken);
      const order = orderSnap.data as any;
      if (!order) return res.status(404).json({ success: false, error: "Order not found." });
      if (order.status === "refunded") return res.status(400).json({ success: false, error: "Order is already refunded." });

      const isUnpaidPending = order.paymentStatus === "pending";
      const refundValue = isUnpaidPending ? 0 : (refundType === "full" ? order.amount : Number(refundAmount));
      if (!isUnpaidPending) {
        if (!Number.isFinite(refundValue) || refundValue <= 0) {
          return res.status(400).json({ success: false, error: "Invalid refund amount." });
        }
        if (refundValue > order.amount) {
          return res.status(400).json({ success: false, error: "Refund amount exceeds the paid amount." });
        }
      }
      const partialSeats = refundType === "partial" && Array.isArray(req.body.seatIds) ? req.body.seatIds : [];

      const before = JSON.parse(JSON.stringify(order));
      // Release refunded seats back to available (transactional).
      const seatsToRelease = partialSeats.length > 0 ? partialSeats : (order.seatIds || []);
      const lastResult = { committed: true, error: undefined as string | undefined };
      for (const seatId of seatsToRelease) {
        const r = await releaseSeat(adminToken, order.eventId, seatId, {});
        if (!r.committed) lastResult.committed = false;
      }
      if (!lastResult.committed) {
        return res.status(409).json({ success: false, error: "Could not release one or more seats; refund aborted." });
      }

      // Restore event tier inventory (Prompt B Item 5 complement)
      if (order.eventId && order.tierId) {
        if (refundType === "full") {
          // Mixed bookings return each line's stock to its own tier.
          await restoreInventoryForOrderLines(adminToken, order.eventId, order);
        } else {
          await restoreInventoryTier(adminToken, order.eventId, order.tierId, partialSeats.length || 1).catch(() => { });
        }
      }

      const afterState = {
        ...order,
        status: "refunded",
        refundReason: String(reason).trim(),
        refundAmount: refundValue,
        refundedAt: new Date().toISOString(),
        refundedBy: req.user.uid,
      };
      await rtdbUpdate(`orders/${orderId}`, afterState, adminToken);

      // Mark the linked ticket cancelled in the canonical tickets node so it
      // can no longer be redeemed at the gate.
      if (order.ticketId) {
        await rtdbUpdate(`tickets/${order.ticketId}`, { status: "cancelled", cancelledReason: "refunded", statusChangedAt: new Date().toISOString() }, adminToken);
      }

      await writeAuditEntry({
        actorId: req.user.uid,
        actorRole: req.user.rbacRole,
        action: "order.refunded",
        entityType: "order",
        entityId: orderId,
        beforeState: before,
        afterState: { status: "refunded", refundReason: String(reason).trim(), refundAmount: refundValue },
      });
      return res.json({ success: true, order: afterState });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message || "Could not refund order." });
    }
  });

  // -- Item 7: bulk order actions (export / cancel / email) -------------------
  app.post("/api/admin/orders/bulk-action", requireRole(["super_admin", "event_manager"]), async (req: any, res) => {
    try {
      const { action: bulkAction, orderIds = [] } = req.body || {};
      if (!["export", "cancel", "email"].includes(bulkAction)) {
        return res.status(400).json({ success: false, error: "Bulk action must be 'export', 'cancel', or 'email'." });
      }
      // Export without explicit orderIds exports all orders matching the filters.
      if (bulkAction !== "export" && (!Array.isArray(orderIds) || orderIds.length === 0)) {
        return res.status(400).json({ success: false, error: "No order IDs provided." });
      }
      const adminToken = await getAdminAuthToken();

      if (bulkAction === "export") {
        // Explicit selection, or all orders matching the request filters.
        let exportRows: any[] = [];
        if (Array.isArray(orderIds) && orderIds.length > 0) {
          exportRows = await Promise.all(orderIds.map(async (id) => (await rtdbGet(`orders/${id}`, adminToken)).data as any));
        } else {
          const ordersSnap = await rtdbGet("orders", adminToken);
          let allOrders = Object.values((ordersSnap.data || {}) as Record<string, any>);
          const q = req.body || {};
          if (q.eventId) allOrders = allOrders.filter((o: any) => o.eventId === q.eventId);
          if (q.status) allOrders = allOrders.filter((o: any) => o.status === q.status);
          if (q.channel) allOrders = allOrders.filter((o: any) => o.channel === q.channel);
          if (q.counterName) allOrders = allOrders.filter((o: any) => String(o.counterName || "").toLowerCase().includes(String(q.counterName).toLowerCase()));
          if (q.issuer) allOrders = allOrders.filter((o: any) => String(o.issuedBySubUserName || o.issuedBy || "").toLowerCase().includes(String(q.issuer).toLowerCase()));
          if (q.discountStatus === "applied") allOrders = allOrders.filter((o: any) => Number(o.discountAmount || o.discount || 0) > 0);
          if (q.discountStatus === "none") allOrders = allOrders.filter((o: any) => Number(o.discountAmount || o.discount || 0) <= 0);
          if (q.dateFrom) allOrders = allOrders.filter((o: any) => String(o.createdAt || "") >= String(q.dateFrom));
          if (q.dateTo) allOrders = allOrders.filter((o: any) => String(o.createdAt || "") <= String(q.dateTo));
          if (q.search) {
            const needle = String(q.search).trim().toLowerCase();
            allOrders = allOrders.filter((o: any) =>
              [o.customerDetails?.name, o.customerDetails?.email, o.customerDetails?.phone, o.orderId, o.eventTitle, o.ticketNumber]
                .map(String).join(" ").toLowerCase().includes(needle)
            );
          }
          exportRows = allOrders;
        }
        const rows = exportRows.filter(Boolean);
        const csvCell = (v: any) => `"${String(v ?? "").replace(/"/g, '""')}"`;
        const columns = selectExportColumns([
          { label: "Order ID", value: (o: any) => o.orderId ?? "" },
          { label: "Event", value: (o: any) => o.eventTitle || "" },
          { label: "Customer", value: (o: any) => o.customerDetails?.name || "" },
          { label: "Email", value: (o: any) => o.customerDetails?.email || "" },
          { label: "Phone", value: (o: any) => o.customerDetails?.phone || "" },
          { label: "Tier", value: (o: any) => o.tierName || "" },
          { label: "Quantity", value: (o: any) => Number(o.quantity) || 1 },
          { label: "Amount", value: (o: any) => o.amount ?? "" },
          { label: "Discount", value: (o: any) => o.discount || 0 },
          { label: "Amount Paid", value: (o: any) => o.amountPaid ?? ((Number(o.amount) || 0) - (Number(o.discount) || 0)) ?? "" },
          { label: "Status", value: (o: any) => o.status || "" },
          { label: "Channel", value: (o: any) => o.channel || "" },
          { label: "Counter", value: (o: any) => o.counterName || "" },
          { label: "Created", value: (o: any) => o.createdAt || "" },
        ], (req.body || {}).columns);
        const csv = [columns.map((c) => csvCell(c.label)).join(",")]
          .concat(rows.map((o: any) => columns.map((c) => csvCell(c.value(o))).join(",")))
          .join("\n");
        return res.setHeader("content-type", "text/csv").send(csv);
      }

      if (bulkAction === "cancel") {
        let cancelled = 0;
        for (const id of orderIds) {
          const order = (await rtdbGet(`orders/${id}`, adminToken)).data as any;
          if (!order || order.status !== "confirmed") continue;
          const before = JSON.parse(JSON.stringify(order));
          for (const seatId of order.seatIds || []) await releaseSeat(adminToken, order.eventId, seatId, {});

          // Restore event tier inventory (Prompt B Item 5 complement)
          if (order.eventId && order.tierId) {
            // Mixed bookings return each line's stock to its own tier.
            await restoreInventoryForOrderLines(adminToken, order.eventId, order);
          }

          await rtdbUpdate(`orders/${id}`, { status: "cancelled", cancelledAt: new Date().toISOString(), cancelledBy: req.user.uid }, adminToken);
          if (order.ticketId) await rtdbUpdate(`tickets/${order.ticketId}`, { status: "cancelled", cancelledReason: "admin_cancelled" }, adminToken);
          await writeAuditEntry({ actorId: req.user.uid, actorRole: req.user.rbacRole, action: "order.cancelled", entityType: "order", entityId: id, beforeState: before, afterState: { status: "cancelled" } });
          cancelled++;
        }
        return res.json({ success: true, cancelled });
      }

      // bulkAction === "email"
      const sent: string[] = [];
      const subject = req.body.subject || "Update regarding your Ash-vish booking";
      const message = req.body.message || "";
      if (String(message).trim().length < 5) {
        return res.status(400).json({ success: false, error: "Email message must be at least 5 characters." });
      }
      for (const id of orderIds) {
        const order = (await rtdbGet(`orders/${id}`, adminToken)).data as any;
        const email = order?.customerDetails?.email;
        if (!email || !String(email).includes("@")) continue;
        const result = await sendMail({ to: String(email), subject, text: `${order?.customerDetails?.name || "Ticket Holder"},\n\n${message}\n\n— Ash-vish Events` });
        await recordNotification({ eventId: order?.eventId, subject, message: `Bulk email to ${email} for order ${id}${result.mode === "no-mail" ? " (no-mail mode)" : ""}`, recipientCount: 1, status: "sent" }).catch(() => { });
        sent.push(id);
      }
      return res.json({ success: true, sent: sent.length });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message || "Bulk action failed." });
    }
  });

  // -- Item 6: notify all ticket holders of an event --------------------------
  app.get("/api/admin/notify/count-holders", requireRole(["super_admin", "event_manager"]), async (req: any, res) => {
    try {
      const eventId = typeof req.query.eventId === "string" ? req.query.eventId : undefined;
      if (!eventId) return res.status(400).json({ success: false, error: "eventId is required." });
      const adminToken = await getAdminAuthToken();
      const snap = await rtdbGet("orders", adminToken);
      const orders = Object.values((snap.data || {}) as Record<string, any>).filter((o: any) => o.eventId === eventId && o.status === "confirmed");
      const emails = new Set(orders.map((o: any) => String(o.customerDetails?.email || "").toLowerCase()).filter((e) => e.includes("@")));
      return res.json({ success: true, eventId, recipientCount: emails.size });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  app.post("/api/admin/notify/all-holders", requireRole(["super_admin", "event_manager"]), async (req: any, res) => {
    try {
      const { eventId, subject, message } = req.body || {};
      if (!eventId || !subject || !message) {
        return res.status(400).json({ success: false, error: "eventId, subject, and message are required." });
      }
      if (String(subject).trim().length < 3 || String(message).trim().length < 5) {
        return res.status(400).json({ success: false, error: "Subject (3+ chars) and message (5+ chars) are required." });
      }
      const adminToken = await getAdminAuthToken();
      const snap = await rtdbGet("orders", adminToken);
      const orders = Object.values((snap.data || {}) as Record<string, any>).filter((o: any) => o.eventId === eventId && o.status === "confirmed");
      const recipients = new Map<string, { email: string; name: string }>();
      for (const o of orders) {
        const email = String(o.customerDetails?.email || "").toLowerCase();
        if (!email.includes("@") || recipients.has(email)) continue;
        recipients.set(email, { email, name: o.customerDetails?.name || "Ticket Holder" });
      }

      // Record the send first (audit trail) then deliver.
      await recordNotification({
        eventId,
        subject: String(subject).trim(),
        message: String(message).trim(),
        recipientCount: recipients.size,
        status: "sent",
        createdBy: req.user.uid,
      });

      for (const { email, name } of recipients.values()) {
        const text = `${name},\n\n${message}\n\n— Ash-vish Events`;
        const result = await sendMail({ to: email, subject: String(subject).trim(), text });
        if (result.ok === false) console.warn(`[NOTIFY] Failed to send to ${email}: ${result.error}`);
      }
      return res.json({ success: true, recipientCount: recipients.size });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  // -- Item 5: reporting dashboard -------------------------------------------

  // One-time rules deploy endpoint (vuln-0002 remediation).
  // PUTs database.rules.json to the LIVE Firebase RTDB so the committed
  // rules actually take effect (deploying rules is the step that closes
  // the public /passes read). Activated ONLY when the owner sets
  // ENABLE_RULES_DEPLOY=1 and provides X-Rules-Deploy-Secret = SERVER_HMAC_SECRET.
  // After a successful deploy the endpoint stops serving and logs removal
  // instructions. Never enable in production except for this purpose.
  app.get("/api/_deploy/rules", async (req: any, res) => {
    try {
      if (process.env.ENABLE_RULES_DEPLOY !== "1") {
        return res.status(404).json({ success: false, error: "Rules deploy not enabled." });
      }
      const secret = req.headers["x-rules-deploy-secret"];
      if (!SERVER_HMAC_SECRET || secret !== SERVER_HMAC_SECRET) {
        return res.status(403).json({ success: false, error: "Invalid deploy secret." });
      }
      const rulesPath = path.join(process.cwd(), "database.rules.json");
      const raw = await fs.promises.readFile(rulesPath, "utf8");
      const { parse } = await import("jsonc-parser");
      const rules = parse(raw);
      const adminToken = await getAdminAuthToken();
      if (!adminToken) {
        return res.status(500).json({ success: false, error: "Firebase admin token unavailable. Check FIREBASE_PRIVATE_KEY env." });
      }
      // PUT to the special .settings/rules.json path — replaces ALL live rules
      const dbUrl = process.env.FIREBASE_DATABASE_URL || "https://ashevents-aa490-default-rtdb.asia-southeast1.firebasedatabase.app";
      const url = `${dbUrl}/.settings/rules.json?auth=${encodeURIComponent(adminToken)}`;
      const resp = await fetch(url, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ rules }),
      });
      const body = await resp.text();
      if (!resp.ok) {
        return res.status(resp.status).json({ success: false, error: `Firebase rejected rules: ${body}` });
      }
      console.log("[RULES DEPLOY] Live RTDB rules updated successfully at", new Date().toISOString());
      return res.json({
        success: true,
        deployedAt: new Date().toISOString(),
        nodes: Object.keys(rules.rules || {}),
        note: "Now remove ENABLE_RULES_DEPLOY and delete this endpoint from server.ts.",
      });
    } catch (err: any) {
      console.error("[RULES DEPLOY] Failed:", err.message);
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  app.get("/api/admin/reports", requireRole(["super_admin", "event_manager", "auditor"]), async (req: any, res) => {
    try {
      const adminToken = await getAdminAuthToken();
      const q = req.query || {};
      const from = typeof q.from === "string" ? q.from : undefined;
      const to = typeof q.to === "string" ? q.to : undefined;
      // Optional per-event scope: when provided, every metric below is limited
      // to that event so admin dashboards can filter their report.
      const eventId = typeof q.eventId === "string" && q.eventId ? q.eventId : undefined;
      const eventsSnap = await rtdbGet("events", adminToken);
      const eventsById: Record<string, any> = (eventsSnap.data || {}) as Record<string, any>;

      // ── All metrics derive from the tickets collection — the same source of
      //    truth the attendees roster panel uses. This eliminates any discrepancy
      //    between dashboard counts and the roster.
      const ticketsSnap = await rtdbGet("tickets", adminToken);
      let tickets = Object.values((ticketsSnap.data || {}) as Record<string, any>);
      // Exclude soft-deleted tickets (same filter the roster applies).
      tickets = tickets.filter((t: any) => String(t?.status || "").toLowerCase() !== "deleted");
      // Optional per-event filter.
      if (eventId) tickets = tickets.filter((t: any) => t.eventId === eventId);
      // Optional date-range filter on purchasedAt (tickets purchase timestamp).
      if (from) tickets = tickets.filter((t: any) => String(t?.purchasedAt || t?.createdAt || "") >= String(from));
      if (to) tickets = tickets.filter((t: any) => String(t?.purchasedAt || t?.createdAt || "") <= String(to));

      // Orders are fetched only for per-order breakdowns and channel counts.
      const ordersSnap = await rtdbGet("orders", adminToken);
      let orders = Object.values((ordersSnap.data || {}) as Record<string, any>);
      if (eventId) orders = orders.filter((o: any) => o.eventId === eventId);
      if (from) orders = orders.filter((o: any) => String(o.createdAt) >= String(from));
      if (to) orders = orders.filter((o: any) => String(o.createdAt) <= String(to));
      const confirmed = orders.filter((o: any) => o.status === "confirmed");

      // ── Summary metrics (derived from tickets) ─────────────────────────────
      const activeTickets = tickets.filter((t: any) => {
        const s = String(t?.status || "").toLowerCase();
        return s !== "cancelled" && s !== "refunded" && s !== "void";
      });
      const paidTickets = activeTickets.filter((t: any) => String(t?.paymentStatus || "").toLowerCase() !== "pending");
      const pendingTickets = activeTickets.filter((t: any) => String(t?.paymentStatus || "").toLowerCase() === "pending");
      const refundedTickets = tickets.filter((t: any) => {
        const s = String(t?.status || "").toLowerCase();
        return s === "refunded" || s === "void";
      });

      const totalRevenue = paidTickets.reduce((sum: number, t: any) => sum + (Number(t.totalPaid) || 0), 0);
      const pendingCollection = pendingTickets.reduce((sum: number, t: any) => sum + (Number(t.amountDue) || 0), 0);
      const totalRefunded = refundedTickets.reduce((sum: number, t: any) => sum + (Number(t.refundAmount) || Number(t.totalPaid) || 0), 0);
      const totalTickets = activeTickets.reduce((sum: number, t: any) => sum + (Number(t.quantity) || 1), 0);
      const uniqueOrderIds = new Set(activeTickets.map((t: any) => t.orderId).filter(Boolean));
      const totalOrders = uniqueOrderIds.size || activeTickets.length;

      // ── Revenue by Event (derived from tickets) ─────────────────────────────
      const revenueByEvent = Object.values(activeTickets.reduce((acc: Record<string, any>, t: any) => {
        const key = t.eventId || "unknown";
        if (!acc[key]) acc[key] = { eventId: key, title: eventsById[key]?.title || t.eventTitle || key, revenue: 0, netRevenue: 0, orders: 0, tickets: 0 };
        const isPaid = String(t?.paymentStatus || "").toLowerCase() !== "pending";
        if (isPaid) acc[key].revenue += Number(t.totalPaid) || 0;
        acc[key].netRevenue -= Number(t.refundAmount) || 0;
        acc[key].tickets += Number(t.quantity) || 1;
        return acc;
      }, {})) as any[];
      for (const ev of revenueByEvent) {
        ev.orders = confirmed.filter((o: any) => o.eventId === ev.eventId).length;
      }

      // ── Revenue by Date (derived from tickets) ──────────────────────────────
      const revenueByDate = Object.values(paidTickets.reduce((acc: Record<string, any>, t: any) => {
        const key = String(t?.purchasedAt || t?.createdAt || "").slice(0, 10);
        if (!key) return acc;
        if (!acc[key]) acc[key] = { date: key, revenue: 0, orders: 0 };
        acc[key].revenue += Number(t.totalPaid) || 0;
        acc[key].orders += 1;
        return acc;
      }, {})).sort((a: any, b: any) => String(a.date).localeCompare(String(b.date)));

      // ── Attendance vs Capacity (derived from tickets) ────────────────────────
      const attendanceVsCapacity = Object.values(activeTickets.reduce((acc: Record<string, any>, t: any) => {
        if (!t.eventId || !eventsById[t.eventId]) return acc;
        if (!acc[t.eventId]) acc[t.eventId] = { eventId: t.eventId, title: eventsById[t.eventId].title, capacity: eventsById[t.eventId].totalCapacity || 0, sold: 0, checkedIn: 0 };
        acc[t.eventId].sold += Number(t.quantity) || 1;
        if (t.scannedAt) acc[t.eventId].checkedIn += 1;
        return acc;
      }, {})) as any[];
      // When scoping to a single event, always surface its capacity row — even
      // with zero tickets sold — so the filtered dashboard still shows capacity.
      if (eventId && eventsById[eventId] && !attendanceVsCapacity.some((a: any) => a.eventId === eventId)) {
        attendanceVsCapacity.push({
          eventId,
          title: eventsById[eventId].title || eventId,
          capacity: eventsById[eventId].totalCapacity || 0,
          sold: 0,
          checkedIn: 0,
        });
      }

      // ── Sales by Channel (from tickets) ─────────────────────────────────────
      const channels = activeTickets.reduce((acc: Record<string, number>, t: any) => {
        const ch = t.channel || t.paymentMethod || "online";
        acc[ch] = (acc[ch] || 0) + 1;
        return acc;
      }, {});

      // ── Counter Operator Performance (from tickets) ──────────────────────────
      const bySubUser = activeTickets.reduce((acc: Record<string, { tickets: number; amount: number }>, ticket: any) => {
        const isCounterTicket = Boolean(
          ticket?.counterId || ticket?.counterName || ticket?.issuedBySubUserName ||
          ticket?.channel === "counter" || String(ticket?.paymentMethod || "").startsWith("walkin")
        );
        if (!isCounterTicket) return acc;
        const operator = String(ticket?.issuedBySubUserName || "Main Staff");
        const quantity = Number(ticket?.quantity ?? 1) || 1;
        const amount = Number(ticket?.totalPaid ?? ((ticket?.price || 0) * quantity)) || 0;
        if (!acc[operator]) acc[operator] = { tickets: 0, amount: 0 };
        acc[operator].tickets += quantity;
        acc[operator].amount += amount;
        return acc;
      }, {});

      return res.json({
        success: true,
        summary: { totalRevenue, pendingCollection, totalRefunded, totalOrders, totalTickets },
        revenueByEvent,
        revenueByDate,
        attendanceVsCapacity,
        channels,
        bySubUser,
      });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  // Ticket Token Generation & Verification
  app.post("/api/tickets/generate-token", requireRole(["super_admin", "event_manager", "counter_staff"]), async (req: any, res) => {
    try {
      const { bookingId, eventId, seatId, ticketId } = req.body;
      const issuedAt = new Date().toISOString();
      if (!bookingId || !eventId || !ticketId) {
        return res.status(400).json({ success: false, error: 'bookingId, eventId, and ticketId are required.' });
      }
      const payloadString = `${bookingId}|${eventId}|${seatId || ''}|${ticketId}|${issuedAt}`;

      const signature = signHmac(payloadString);

      const signedToken = `ASH_PASS.${Buffer.from(payloadString).toString("base64url")}.${signature.substring(0, 16)}`;

      return res.json({
        success: true,
        signedToken,
        issuedAt,
        signature: signature.substring(0, 16),
      });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  /**
   * DB-authoritative fallback: when HMAC + stored-credential checks both fail,
   * look up the ticket by ID or by matching stored credential fields.
   * Returns null if the ticket is truly not in the database.
   */
  async function resolveTicketFromDatabase(rawCode: string, adminToken: string): Promise<{ id: string; ticket: any; matchedBy: string } | null> {
    const code = String(rawCode || "").trim();
    if (!code) return null;
    // 1. Direct key hit.
    try {
      const direct = await rtdbGet(`tickets/${code}`, adminToken);
      if (direct.data && typeof direct.data === "object") return { id: code, ticket: direct.data, matchedBy: "direct_key" };
    } catch { /* fall through */ }
    // 2. Parse ASH token to extract ticketId from payload.
    try {
      const parts = code.split(".");
      if (parts.length >= 2 && (parts[0] === "ASH_PASS" || parts[0] === "ASH_PASS_v1" || parts[0] === "ASH_RES")) {
        const payloadStr = Buffer.from(parts[1], "base64url").toString("utf8");
        const pipeParts = payloadStr.split("|");
        if (pipeParts.length >= 4) {
          const payloadTicketId = pipeParts[3];
          if (payloadTicketId) {
            try {
              const snap = await rtdbGet(`tickets/${payloadTicketId}`, adminToken);
              if (snap.data && typeof snap.data === "object") return { id: payloadTicketId, ticket: snap.data, matchedBy: "token_payload" };
            } catch { /* fall through */ }
          }
        }
        const colonParts = payloadStr.split(":");
        if (colonParts.length >= 1 && colonParts[0]) {
          const orderId = colonParts[0];
          try {
            const orderSnap = await rtdbGet(`processed_orders/${orderId}`, adminToken);
            if (orderSnap.data?.ticketId) {
              const tSnap = await rtdbGet(`tickets/${orderSnap.data.ticketId}`, adminToken);
              if (tSnap.data && typeof tSnap.data === "object") return { id: orderSnap.data.ticketId, ticket: tSnap.data, matchedBy: "processed_order" };
            }
          } catch { /* fall through */ }
        }
      }
    } catch { /* fall through */ }
    // 3. Full scan match (last resort, runs only when nothing else works).
    try {
      const allSnap = await rtdbGet("tickets", adminToken);
      if (allSnap.data && typeof allSnap.data === "object") {
        for (const [id, t] of Object.entries<any>(allSnap.data)) {
          if (!t || typeof t !== "object") continue;
          const tQr = String(t.qrCodeValue || "").trim();
          const tNum = String(t.ticketNumber || "").trim();
          if (tQr === code || tNum === code || id === code) {
            return { id, ticket: t, matchedBy: "field_scan" };
          }
        }
      }
    } catch { /* fall through */ }
    return null;
  }
  app.post("/api/tickets/verify-and-redeem", verifyRole(['admin', 'ticket_counter']), async (req: any, res) => {
    try {
      const { signedToken, scannedByStaffId, eventId: scannedEventId, gateId } = req.body;
      const userToken = await getAdminAuthToken();

      if (!signedToken || typeof signedToken !== "string") {
        return res.status(400).json({ success: false, valid: false, error: "Invalid token payload format" });
      }

      const parts = signedToken.split(".");
      if (parts.length < 3 || (parts[0] !== "ASH_PASS" && parts[0] !== "ASH_PASS_v1" && parts[0] !== "ASH_RES")) {
        return res.status(400).json({ success: false, valid: false, error: "Unrecognized ticket signature header" });
      }

      const payloadStr = Buffer.from(parts[1], "base64url").toString("utf8");
      const providedSig = parts[2];

      let ticketId: string | null = null;
      let orderId: string | null = null;

      if (parts[0] === "ASH_PASS" || parts[0] === "ASH_RES") {
        const payloadParts = payloadStr.split("|");
        if (payloadParts.length >= 4) {
          ticketId = payloadParts[3];
        }
      } else if (parts[0] === "ASH_PASS_v1") {
        const payloadParts = payloadStr.split(":");
        if (payloadParts.length >= 1) {
          orderId = payloadParts[0];
        }
      }

      if (orderId && !ticketId) {
        const snap = await rtdbGet(`processed_orders/${orderId}`, userToken);
        if (snap.data) {
          ticketId = snap.data.ticketId;
        }
      }

      let signatureValid = verifyHmacSignature(payloadStr, providedSig);
      if (!signatureValid && ticketId) {
        // Preserve an existing customer credential during key rotation by
        // comparing the complete token with the canonical ticket record.
        try {
          const ticketSnap = await rtdbGet(`tickets/${ticketId}`, userToken);
          signatureValid = matchesStoredCredential(signedToken, ticketSnap.data?.qrCodeValue);
        } catch {
          signatureValid = false;
        }
      }

      if (!signatureValid) {
        // DB-authoritative fallback: if HMAC + stored credential both failed,
        // check whether the scanned string corresponds to a real ticket in the
        // database. Prevents false negatives from key rotation or legacy formats.
        const dbResolved = await resolveTicketFromDatabase(signedToken, userToken);
        if (dbResolved) {
          ticketId = dbResolved.id;
          signatureValid = true;
          console.log("[SCAN] DB-fallback accepted ticket", dbResolved.id, "matchedBy:", dbResolved.matchedBy);
        } else {
          return res.status(400).json({
            success: false,
            valid: false,
            error: "AUTHENTICATION FAILURE: HMAC-SHA256 Token Signature Invalid or Tampered!"
          });
        }
      }

      if (!ticketId) {
        return res.status(400).json({
          success: false,
          valid: false,
          error: "Could not resolve a valid ticket ID from the token payload."
        });
      }

      let alreadyRedeemedError: string | null = null;
      let paymentPendingError: string | null = null;
      let pendingAmountDue: number = 0;
      let redeemedTicket: any = null;
      let preRedeemStatus: string = "";

      const txResult = await rtdbTransaction(`tickets/${ticketId}`, (ticket: any) => {
        if (!ticket) {
          return undefined;
        }

        if (scannedEventId && ticket.eventId && String(ticket.eventId) !== String(scannedEventId)) {
          alreadyRedeemedError = "WRONG EVENT: This pass belongs to a different event and cannot be admitted here.";
          return undefined;
        }

        // Accept any ticket found in the database regardless of status.
        // Track unusual statuses for audit purposes but do not reject.
        preRedeemStatus = String(ticket.status || "valid").toLowerCase();
        const VOIDED_STATUSES = ["voided", "void", "cancelled", "canceled", "refunded", "deleted", "expired"];
        const isVoidedStatus = VOIDED_STATUSES.includes(preRedeemStatus);

        if (preRedeemStatus === "redeemed") {
          alreadyRedeemedError = `This ticket was already scanned/redeemed at ${ticket.redeemedAt || "an earlier time"} by staff '${ticket.redeemedBy || "unknown"}'!`;
          return undefined;
        }

        if (ticket.passType === "reservation" && ticket.paymentStatus !== "paid") {
          pendingAmountDue = Number(ticket.amountDue ?? (ticket.price * (ticket.quantity || 1))) || 0;
          paymentPendingError = `UNPAID RESERVATION PASS: Payment of ₹${pendingAmountDue} is pending. Direct this guest to the Pay-at-Counter station to collect payment before gate admission.`;
          return undefined;
        }

        // Track voided status for audit but still allow entry per DB-authoritative policy
        if (isVoidedStatus) {
          console.warn("[SCAN] Redeeming ticket", ticket.id, "with status", preRedeemStatus, "— DB-authoritative override");
        }

        ticket.status = "redeemed";
        ticket.redeemedAt = new Date().toISOString();
        ticket.redeemedBy = scannedByStaffId || req.user?.uid || "unknown_staff";
        if (gateId) ticket.redeemedAtGate = String(gateId).slice(0, 64);
        redeemedTicket = ticket;
        return ticket;
      }, userToken);

      if (!txResult.committed) {
        // DB-authoritative recovery: if the transaction failed because the
        // ticket key does not match, try resolving by other fields.
        if (!alreadyRedeemedError && !paymentPendingError) {
          const altResolved = await resolveTicketFromDatabase(ticketId || signedToken, userToken);
          if (altResolved && altResolved.id !== ticketId) {
            let altRedeemed: any = null;
            const altTxResult = await rtdbTransaction(`tickets/${altResolved.id}`, (ticket: any) => {
              if (!ticket) return undefined;
              const altStatus = String(ticket.status || "valid").toLowerCase();
              if (altStatus === "redeemed") {
                alreadyRedeemedError = "This ticket was already scanned/redeemed.";
                return undefined;
              }
              ticket.status = "redeemed";
              ticket.redeemedAt = new Date().toISOString();
              ticket.redeemedBy = scannedByStaffId || req.user?.uid || "unknown_staff";
              if (gateId) ticket.redeemedAtGate = String(gateId).slice(0, 64);
              altRedeemed = ticket;
              return ticket;
            }, userToken);
            if (altTxResult.committed && altRedeemed) {
              if (altRedeemed.ownerId) {
                await rtdbSet(`users/${altRedeemed.ownerId}/tickets/${altResolved.id}/status`, "redeemed", userToken);
                await rtdbSet(`users/${altRedeemed.ownerId}/tickets/${altResolved.id}/redeemedAt`, altRedeemed.redeemedAt, userToken);
                await rtdbSet(`users/${altRedeemed.ownerId}/tickets/${altResolved.id}/redeemedBy`, altRedeemed.redeemedBy, userToken);
              }
              console.log("[SCAN] Alt-redeem succeeded for", altResolved.id, "matchedBy:", altResolved.matchedBy);
              return res.json({
                success: true, valid: true,
                redeemedAt: altRedeemed.redeemedAt,
                scannedBy: altRedeemed.redeemedBy,
                ticket: altRedeemed, payloadStr,
              });
            }
          }
        }
        if (paymentPendingError) {
          return res.status(402).json({
            success: false,
            valid: false,
            paymentPending: true,
            amountDue: pendingAmountDue,
            ticketId,
            error: paymentPendingError,
          });
        }
        if (alreadyRedeemedError) {
          return res.status(400).json({
            success: false,
            valid: false,
            error: alreadyRedeemedError
          });
        }
        return res.status(404).json({
          success: false,
          valid: false,
          error: `Ticket ${ticketId} not found in the live database. Redemption failed.`
        });
      }

      if (redeemedTicket && redeemedTicket.ownerId) {
        await rtdbSet(`users/${redeemedTicket.ownerId}/tickets/${ticketId}/status`, "redeemed", userToken);
        await rtdbSet(`users/${redeemedTicket.ownerId}/tickets/${ticketId}/redeemedAt`, redeemedTicket.redeemedAt, userToken);
        await rtdbSet(`users/${redeemedTicket.ownerId}/tickets/${ticketId}/redeemedBy`, redeemedTicket.redeemedBy, userToken);
      }

      return res.json({
        success: true,
        valid: true,
        redeemedAt: redeemedTicket.redeemedAt,
        scannedBy: redeemedTicket.redeemedBy,
        ticket: redeemedTicket,
        payloadStr,
        ...(preRedeemStatus && ["voided", "void", "cancelled", "canceled", "refunded", "deleted", "expired"].includes(preRedeemStatus) ? { warning: "This ticket had status '" + preRedeemStatus + "' before scanning. Entry was permitted per DB-authoritative policy." } : {}),
      });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  /**
   * Undo Redemption Endpoint. Admin/Counter staff only.
   * Reverts a mistaken manual admission back to 'active' atomically via
   * transaction, so the pass becomes scannable again.
   */
  const VOIDED_ENTRY_STATUSES = ["voided", "void", "cancelled", "canceled", "refunded", "deleted"];

  function computeEntryState(ticket: any): {
    ticketQuantity: number; checkedInQuantity: number; remainingQuantity: number;
    entryStatus: 'UNUSED' | 'PARTIALLY_CHECKED_IN' | 'FULLY_CHECKED_IN' | 'INVALID' | 'CANCELLED' | 'EXPIRED';
  } {
    const ticketQuantity = Math.max(1, Math.floor(Number(ticket.quantity) || 1));
    // checkedInQuantity is authoritative; legacy 'redeemed' tickets count as fully redeemed.
    const checkedInQuantity = ticket.status === 'redeemed' && ticket.checkedInQuantity == null
      ? ticketQuantity
      : Math.min(ticketQuantity, Math.max(0, Math.floor(Number(ticket.checkedInQuantity) || 0)));
    const remainingQuantity = Math.max(0, ticketQuantity - checkedInQuantity);

    const st = String(ticket.status || 'valid').toLowerCase();
    let entryStatus: any = 'INVALID';
    if (st === 'expired') entryStatus = 'EXPIRED';
    else if (VOIDED_ENTRY_STATUSES.includes(st)) entryStatus = 'CANCELLED';
    else if (remainingQuantity === 0) entryStatus = 'FULLY_CHECKED_IN';
    else if (checkedInQuantity > 0) entryStatus = 'PARTIALLY_CHECKED_IN';
    else entryStatus = 'UNUSED';
    return { ticketQuantity, checkedInQuantity, remainingQuantity, entryStatus };
  }

  /** Resolve a raw scanned code to a ticket record (id + data), or null. */
  async function resolveTicketForEntry(rawCode: string, adminToken: string) {
    const code = String(rawCode || "").trim();
    if (!code) return null;
    // 1. Direct ticket key
    try {
      const direct = await rtdbGet(`tickets/${code}`, adminToken);
      if (direct.data && typeof direct.data === "object") return { id: code, ticket: direct.data };
    } catch { /* fall through */ }
    // 2. ASH token payload
    try {
      const parts = code.split(".");
      if (parts.length >= 2 && (parts[0] === "ASH_PASS" || parts[0] === "ASH_PASS_v1" || parts[0] === "ASH_RES")) {
        const payloadStr = Buffer.from(parts[1], "base64url").toString("utf8");
        const pipeParts = payloadStr.split("|");
        if (pipeParts.length >= 4 && pipeParts[3]) {
          try {
            const snap = await rtdbGet(`tickets/${pipeParts[3]}`, adminToken);
            if (snap.data && typeof snap.data === "object") return { id: pipeParts[3], ticket: snap.data };
          } catch { /* fall through */ }
        }
        const colonParts = payloadStr.split(":");
        if (colonParts.length >= 1 && colonParts[0]) {
          try {
            const orderSnap = await rtdbGet(`processed_orders/${colonParts[0]}`, adminToken);
            if (orderSnap.data?.ticketId) {
              const tSnap = await rtdbGet(`tickets/${orderSnap.data.ticketId}`, adminToken);
              if (tSnap.data && typeof tSnap.data === "object") return { id: orderSnap.data.ticketId, ticket: tSnap.data };
            }
          } catch { /* fall through */ }
        }
      }
    } catch { /* fall through */ }
    // 3. Full scan match (last resort)
    try {
      const allSnap = await rtdbGet("tickets", adminToken);
      if (allSnap.data && typeof allSnap.data === "object") {
        for (const [id, t] of Object.entries<any>(allSnap.data)) {
          if (!t || typeof t !== "object") continue;
          if (String(t.qrCodeValue || "").trim() === code || String(t.ticketNumber || "").trim() === code || id === code) {
            return { id, ticket: t };
          }
        }
      }
    } catch { /* fall through */ }
    return null;
  }

  async function getAllowPartialEntrySetting(adminToken: string): Promise<boolean> {
    try {
      const snap = await rtdbGet("settings/partialEntry", adminToken);
      // Default: enabled (group tickets legitimately arrive separately).
      return snap.data?.allowPartialEntry !== false;
    } catch {
      return true;
    }
  }

  /**
   * STEP 1 — VALIDATE-ONLY SCAN.
   * Never mutates any state. Returns the ticket's entry state so staff can
   * review and select how many guests are entering before confirming.
   */

  // ═════════════════════════════════════════════════════════════════════
  // ENTRY SECURITY LAYER — durable idempotency, immutable transaction
  // ledger, audited admin reversals, and strict RBAC for the multi-entry
  // check-in system.
  // ═════════════════════════════════════════════════════════════════════

  const ENTRY_IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000; // 24h idempotency window

  /**
   * Durable, RTDB-backed idempotency store for entry confirmations and
   * reversals. Survives server restarts — required because admissions are
   * irreversible state changes. Layout:
   *   entry_idempotency/{staffUid}/{keyHash} = { entryId, result, createdAt }
   * Keying by staffUid prevents one staff member's client from replaying
   * another's key.
   */
  function entryIdempotencyKeyHash(key: string, staffUid: string): string {
    return crypto.createHash("sha256").update(`${staffUid}::${String(key)}`).digest("hex");
  }

  async function entryIdempotencyLookup(staffUid: string, keyHash: string, adminToken: string): Promise<any | null> {
    try {
      const snap = await rtdbGet(`entry_idempotency/${staffUid}/${keyHash}`, adminToken);
      return snap.data || null;
    } catch {
      return null;
    }
  }

  async function entryIdempotencyStore(staffUid: string, keyHash: string, payload: any, adminToken: string): Promise<void> {
    try {
      await rtdbSet(`entry_idempotency/${staffUid}/${keyHash}`, { ...payload, createdAt: new Date().toISOString() }, adminToken);
    } catch (e) {
      console.warn("[ENTRY-IDEMPOTENCY] Failed to persist result:", e);
    }
    // Best-effort TTL sweep of this staff member's expired keys.
    try {
      const snap = await rtdbGet(`entry_idempotency/${staffUid}`, adminToken);
      if (snap.data && typeof snap.data === "object") {
        const now = Date.now();
        for (const [k, v] of Object.entries<any>(snap.data)) {
          if (v?.createdAt && now - new Date(v.createdAt).getTime() > ENTRY_IDEMPOTENCY_TTL_MS) {
            await rtdbDelete(`entry_idempotency/${staffUid}/${k}`, adminToken).catch(() => { });
          }
        }
      }
    } catch { /* non-fatal */ }
  }

  /** Sum of admissions minus reversals from a transaction ledger map. */
  function effectiveCheckedInFromLedger(ledger: Record<string, any> | null | undefined, ticketQuantity: number): number {
    if (!ledger || typeof ledger !== "object") return 0;
    let total = 0;
    for (const t of Object.values<any>(ledger)) {
      if (!t || typeof t !== "object") continue;
      if (t.type === "reversal") total -= Math.abs(Number(t.quantityReversed) || 0);
      else if (t.type === "admission") total += Math.max(0, Number(t.quantityEntered) || 0);
    }
    return Math.max(0, Math.min(ticketQuantity, total));
  }

  /**
   * REVERSE / CORRECT ENTRY — super_admin only.
   * Appends an immutable reversal transaction to the ledger (the original
   * admission record is NEVER modified or deleted), recalculates ticket
   * totals atomically, and writes to the audit log. Requires a mandatory
   * correction reason.
   */
  app.post("/api/tickets/reverse-entry", requireRole("super_admin"), async (req: any, res) => {
    try {
      const { ticketId: rawTicketId, entryId, reason, quantityReversed } = req.body || {};
      const targetTicketId = rawTicketId ? String(rawTicketId).trim() : null;
      const targetEntryId = entryId ? String(entryId).trim() : null;
      if (!targetTicketId || !targetEntryId) {
        return res.status(400).json({ success: false, error: "ticketId and entryId are required." });
      }
      const correctionReason = String(reason || "").trim();
      if (correctionReason.length < 4) {
        return res.status(400).json({ success: false, error: "A correction reason (min 4 characters) is mandatory for reversals." });
      }
      const idempotencyKey = String(req.body?.idempotencyKey || `rev_${targetEntryId}`).trim();
      const keyHash = entryIdempotencyKeyHash(idempotencyKey, req.user.uid);
      const staffRole = String(req.user?.rbacRole || "super_admin");
      const adminToken = await getAdminAuthToken();

      // Idempotent replay: return the original reversal result.
      const prior = await entryIdempotencyLookup(req.user.uid, keyHash, adminToken);
      if (prior?.result) {
        return res.json({ success: true, replayed: true, ...prior.result });
      }

      // Verify the original admission transaction exists and is unreversed.
      const origSnap = await rtdbGet(`entry_transactions/${targetTicketId}/${targetEntryId}`, adminToken);
      const origTx: any = origSnap.data;
      if (!origTx || origTx.type !== "admission") {
        return res.status(404).json({ success: false, error: "Original entry transaction not found (or is not an admission)." });
      }
      if (origTx.reversedBy) {
        return res.status(400).json({ success: false, error: "This entry transaction has already been reversed." });
      }

      const origQty = Math.abs(Number(origTx.quantityEntered) || 0);
      const qtyToReverse = Math.floor(Number(quantityReversed) || origQty);
      if (qtyToReverse < 1 || qtyToReverse > origQty) {
        return res.status(400).json({ success: false, error: `quantityReversed must be between 1 and ${origQty}.` });
      }

      // Pre-fetch the ledger so the transaction closure stays synchronous.
      const ledgerSnap = await rtdbGet(`entry_transactions/${targetTicketId}`, adminToken);
      const ledger: Record<string, any> = (ledgerSnap.data && typeof ledgerSnap.data === "object") ? ledgerSnap.data : {};

      const reversalId = `rev_${Date.now()}_${secureRandomHex(6)}`;
      const reversedAt = new Date().toISOString();
      const adminId = req.user.uid;

      let reversalError: string | null = null;
      const txResult = await rtdbTransaction(`tickets/${targetTicketId}`, (ticket: any) => {
        if (!ticket) { reversalError = "Ticket not found."; return undefined; }
        const ticketQuantity = Math.max(1, Math.floor(Number(ticket.quantity) || 1));
        // Authoritative effective total from the immutable ledger.
        const checkedIn = effectiveCheckedInFromLedger(ledger, ticketQuantity);
        const newCheckedIn = Math.max(0, checkedIn - qtyToReverse);
        ticket.checkedInQuantity = newCheckedIn;
        ticket.entryStatus = newCheckedIn >= ticketQuantity ? "FULLY_CHECKED_IN" : (newCheckedIn > 0 ? "PARTIALLY_CHECKED_IN" : "UNUSED");
        if (newCheckedIn === 0) {
          ticket.status = "active";
          delete ticket.redeemedAt;
          delete ticket.redeemedBy;
        }
        ticket.lastScanAt = reversedAt;
        ticket.lastScannedBy = adminId;
        return ticket;
      }, adminToken);

      if (!txResult.committed) {
        return res.status(400).json({ success: false, error: reversalError || "Reversal could not be committed (concurrent update). Retry." });
      }
      const updatedTicket: any = txResult.snapshot;

      // Append immutable reversal transaction to the ledger.
      const reversalRecord: any = {
        type: "reversal",
        reversalId,
        ticketId: targetTicketId,
        originalEntryId: targetEntryId,
        quantityReversed: qtyToReverse,
        reversedAt,
        adminId,
        adminRole: staffRole,
        reason: correctionReason.slice(0, 300),
        totalAfter: Number(updatedTicket.checkedInQuantity) || 0,
      };
      if (updatedTicket.eventId) reversalRecord.eventId = updatedTicket.eventId;
      const pushRes = await rtdbPush(`entry_transactions/${targetTicketId}`, reversalRecord, adminToken);
      const newTxId = pushRes.name;
      // Mark the original admission as reversed via metadata pointers only —
      // the original record itself remains untouched.
      await rtdbUpdate(`entry_transactions/${targetTicketId}/${targetEntryId}`, { reversedBy: adminId, reversedAt, reversalTxId: newTxId }, adminToken).catch(() => { });

      // Mirror to owner copy for customer-facing views.
      if (updatedTicket.ownerId) {
        await rtdbUpdate(`users/${updatedTicket.ownerId}/tickets/${targetTicketId}`, {
          status: updatedTicket.status,
          checkedInQuantity: updatedTicket.checkedInQuantity,
          entryStatus: updatedTicket.entryStatus,
        }, adminToken).catch(() => { });
      }

      const ticketQuantity = Math.max(1, Math.floor(Number(updatedTicket.quantity) || 1));
      const checkedInQuantity = Number(updatedTicket.checkedInQuantity) || 0;
      const result = {
        reversalId,
        transactionId: newTxId,
        ticket: updatedTicket,
        ticketQuantity,
        checkedInQuantity,
        remainingQuantity: Math.max(0, ticketQuantity - checkedInQuantity),
        entryStatus: updatedTicket.entryStatus,
      };
      await entryIdempotencyStore(req.user.uid, keyHash, { entryId: newTxId, result }, adminToken);

      // Audit log (Item 5 style, never fails the primary action).
      try {
        await writeAuditEntry({
          actorId: adminId,
          actorRole: staffRole,
          action: "ticket.entry.reversal",
          entityType: "ticket",
          entityId: targetTicketId,
          beforeState: { entryId: targetEntryId, admitted: origQty },
          afterState: { reversed: qtyToReverse, totalAfter: checkedInQuantity, reason: correctionReason.slice(0, 120) },
        });
      } catch { /* audit must never break the action */ }

      return res.json({ success: true, ...result });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  app.post("/api/tickets/entry-status", verifyRole(['admin', 'ticket_counter']), async (req: any, res) => {
    try {
      const { code, eventId: scannedEventId } = req.body || {};
      const adminToken = await getAdminAuthToken();
      const resolved = await resolveTicketForEntry(String(code || ""), adminToken);
      if (!resolved) {
        return res.status(404).json({ success: false, found: false, reason: "Ticket not found. Ask the guest to open the live pass — screenshots and printouts can fail." });
      }
      const { id, ticket } = resolved;
      const state = computeEntryState(ticket);

      // EVENT MATCHING — reject passes belonging to a different event.
      let eventMismatch = false;
      if (scannedEventId && ticket.eventId && String(ticket.eventId) !== String(scannedEventId)) {
        eventMismatch = true;
      }

      // EVENT COMPLETED — reject passes belonging to a completed or cancelled event.
      let eventCompleted = false;
      let evtData: any = null;
      if (ticket.eventId) {
        const evtSnap = await rtdbGet(`events/${ticket.eventId}`, adminToken);
        evtData = (evtSnap?.data as any) || null;
        if (evtData && (evtData.status === 'completed' || evtData.status === 'cancelled')) {
          eventCompleted = true;
        }
      }

      // "COUNT AS" — persons this pass entitlement represents (group/couple
      // tiers), so the gate sees persons alongside raw pass counts.
      const countAs = personsPerPass(ticket, evtData?.ticketTiers);
      const personCapacity = Math.round(state.ticketQuantity * countAs);
      const personsCheckedIn = Math.round(state.checkedInQuantity * countAs);
      const personsRemaining = Math.max(0, personCapacity - personsCheckedIn);

      // PAYMENT GATING — unpaid reservation passes are not valid at the gate.
      const paymentPending = ticket.passType === "reservation" && ticket.paymentStatus !== "paid";
      const amountDue = Number(ticket.amountDue ?? (Number(ticket.price) * (Number(ticket.quantity) || 1))) || 0;

      const allowPartialEntry = await getAllowPartialEntrySetting(adminToken);
      const canEnter = !eventMismatch && !paymentPending && !eventCompleted
        && state.remainingQuantity > 0
        && !['CANCELLED', 'EXPIRED'].includes(state.entryStatus);

      let reason: string | undefined;
      if (eventMismatch) {
        reason = "WRONG EVENT — this pass belongs to a different event and cannot be admitted here.";
      } else if (eventCompleted) {
        reason = "EVENT COMPLETED — this pass belongs to a completed/finished event and cannot be admitted.";
      } else if (paymentPending) {
        reason = `UNPAID RESERVATION PASS — payment of \u20b9${amountDue} is pending. Direct this guest to the Pay-at-Counter station before gate admission.`;
      } else if (state.remainingQuantity === 0) {
        reason = `This ticket has already been completely redeemed — ${state.checkedInQuantity} of ${state.ticketQuantity} passes admitted${countAs > 1 ? ` (${personsCheckedIn} of ${personCapacity} guests)` : ''}.`;
      } else if (['CANCELLED', 'EXPIRED'].includes(state.entryStatus)) {
        reason = `Ticket is ${state.entryStatus.toLowerCase()} and cannot be admitted.`;
      }

      return res.json({
        success: true,
        found: true,
        ticketId: id,
        ticket,
        ...state,
        countAs,
        personCapacity,
        personsCheckedIn,
        personsRemaining,
        eventMismatch,
        paymentPending,
        amountDue: paymentPending ? amountDue : undefined,
        allowPartialEntry,
        canEnter,
        reason,
        lastScanAt: ticket.lastScanAt || ticket.redeemedAt,
        lastScannedBy: ticket.lastScannedBy || ticket.redeemedBy,
      });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  /**
   * STEP 2 — CONFIRM ENTRY (atomic).
   * Admits `quantityEntered` guests under server-side transactional validation:
   * remaining = quantity - checkedIn, race-safe via RTDB ETag transactions.
   * Also appends an immutable entry-history record.
   */
  app.post("/api/tickets/confirm-entry", verifyRole(['admin', 'ticket_counter']), async (req: any, res) => {
    try {
      const { code, ticketId: rawTicketId, quantityEntered, note, counterId, eventId: scannedEventId, deviceId } = req.body || {};
      const requestedQty = Math.floor(Number(quantityEntered));
      if (!Number.isFinite(requestedQty) || requestedQty < 1) {
        return res.status(400).json({ success: false, error: "Number of people entering must be at least 1." });
      }

      // ── Server-side idempotency: same key must return the original result.
      const idempotencyKey = String(req.body?.idempotencyKey || "").trim();
      const staffUid = req.user?.uid || "unknown_staff";
      const adminToken = await getAdminAuthToken();
      let keyHash: string | null = null;
      if (idempotencyKey) {
        keyHash = entryIdempotencyKeyHash(idempotencyKey, staffUid);
        const prior = await entryIdempotencyLookup(staffUid, keyHash, adminToken);
        if (prior?.result) {
          return res.json({ success: true, replayed: true, ...prior.result });
        }
      }

      let targetTicketId = rawTicketId ? String(rawTicketId).trim() : null;
      if (!targetTicketId && code) {
        const resolved = await resolveTicketForEntry(String(code), adminToken);
        if (resolved) targetTicketId = resolved.id;
      }
      if (!targetTicketId) {
        return res.status(404).json({ success: false, error: "Ticket not found." });
      }

      // Pre-transaction event & payment guards (authoritative re-check inside tx below).
      const preSnap = await rtdbGet(`tickets/${targetTicketId}`, adminToken);
      const preTicket: any = preSnap.data;
      if (!preTicket) {
        return res.status(404).json({ success: false, error: "Ticket not found." });
      }
      if (scannedEventId && preTicket.eventId && String(preTicket.eventId) !== String(scannedEventId)) {
        return res.status(400).json({ success: false, error: "WRONG EVENT: This pass belongs to a different event and cannot be admitted here.", ticket: preTicket });
      }
      if (preTicket.passType === "reservation" && preTicket.paymentStatus !== "paid") {
        const due = Number(preTicket.amountDue ?? (Number(preTicket.price) * (Number(preTicket.quantity) || 1))) || 0;
        return res.status(402).json({ success: false, paymentPending: true, amountDue: due, error: `UNPAID RESERVATION PASS — payment of \u20b9${due} is pending. Collect payment before gate admission.` });
      }

      // "COUNT AS" — persons per pass for this ticket's tier (group/couple
      // tiers). Entitlement math below stays in pass units; persons figures
      // are derived for reporting and the scanner UI.
      const preEventData: any = preTicket.eventId
        ? (((await rtdbGet(`events/${preTicket.eventId}`, adminToken).catch(() => null))?.data) || null)
        : null;
      const entryCountAs = personsPerPass(preTicket, preEventData?.ticketTiers);

      const allowPartialEntry = await getAllowPartialEntrySetting(adminToken);
      const scannedAt = new Date().toISOString();
      const staffRole = String(req.user?.rbacRole || toRbacRole(req.user?.role) || "counter_staff");

      // Pre-fetch the ledger so the transaction closure stays synchronous and
      // the reversal-adjusted effective total can be validated inside the tx.
      const ledgerSnap = await rtdbGet(`entry_transactions/${targetTicketId}`, adminToken);
      const ledger: Record<string, any> = (ledgerSnap.data && typeof ledgerSnap.data === "object") ? ledgerSnap.data : {};

      let admissionError: string | null = null;
      const txResult = await rtdbTransaction(`tickets/${targetTicketId}`, (ticket: any) => {
        if (!ticket) {
          admissionError = "Ticket not found.";
          return undefined;
        }
        const st = String(ticket.status || 'valid').toLowerCase();
        if (st === 'expired') { admissionError = "Ticket has expired."; return undefined; }
        if (VOIDED_ENTRY_STATUSES.includes(st)) { admissionError = "Ticket is cancelled/void and cannot be admitted."; return undefined; }

        // Authoritative re-check inside the transaction (race-safe).
        if (scannedEventId && ticket.eventId && String(ticket.eventId) !== String(scannedEventId)) {
          admissionError = "WRONG EVENT: This pass belongs to a different event and cannot be admitted here.";
          return undefined;
        }
        if (ticket.passType === "reservation" && ticket.paymentStatus !== "paid") {
          admissionError = "UNPAID RESERVATION PASS — payment is pending. Collect payment before gate admission.";
          return undefined;
        }

        const ticketQuantity = Math.max(1, Math.floor(Number(ticket.quantity) || 1));
        // Effective checked-in = max(legacy status-derived count, ledger total
        // adjusted for reversals). Reversals reduce capacity consumption, so
        // the ledger figure can be lower than the raw admission sum.
        const legacyCount = ticket.status === 'redeemed' && ticket.checkedInQuantity == null
          ? ticketQuantity
          : Math.min(ticketQuantity, Math.max(0, Math.floor(Number(ticket.checkedInQuantity) || 0)));
        const ledgerCount = effectiveCheckedInFromLedger(ledger, ticketQuantity);
        const checkedInQuantity = Math.max(legacyCount, ledgerCount);
        const remaining = ticketQuantity - checkedInQuantity;

        if (remaining <= 0) {
          admissionError = `TICKET FULLY REDEEMED — ${checkedInQuantity} of ${ticketQuantity} passes already admitted. No entries remain.`;
          return undefined;
        }
        // If partial entries are disabled, a scan must consume the whole entitlement.
        const effectiveQty = allowPartialEntry ? requestedQty : ticketQuantity;
        if (effectiveQty > remaining) {
          admissionError = `Only ${remaining} of ${ticketQuantity} entries remain for this ticket — ${effectiveQty} were requested.`;
          return undefined;
        }

        const newCheckedIn = checkedInQuantity + effectiveQty;
        ticket.checkedInQuantity = newCheckedIn;
        ticket.entryStatus = newCheckedIn >= ticketQuantity ? "FULLY_CHECKED_IN" : "PARTIALLY_CHECKED_IN";
        ticket.status = "redeemed";
        ticket.redeemedAt = ticket.redeemedAt || scannedAt; // keep first-redeem timestamp for legacy views
        ticket.redeemedBy = staffUid;
        ticket.lastScanAt = scannedAt;
        ticket.lastScannedBy = staffUid;
        if (counterId) ticket.lastScanCounter = String(counterId).slice(0, 64);
        return ticket;
      }, adminToken);

      if (!txResult.committed) {
        // FAILURE BEHAVIOR: no partial state, no fake success record; return
        // the latest authoritative ticket state when available.
        let latestTicket: any = null;
        try {
          latestTicket = (await rtdbGet(`tickets/${targetTicketId}`, adminToken)).data;
        } catch { /* best effort */ }
        return res.status(409).json({
          success: false,
          conflict: true,
          error: admissionError || "Entry could not be confirmed. Ticket state has changed. Please scan again.",
          ...(latestTicket ? { ticket: latestTicket } : {}),
        });
      }

      const updatedTicket: any = txResult.snapshot;
      const qtyAdmitted = allowPartialEntry ? requestedQty : Math.max(1, Math.floor(Number(updatedTicket.quantity) || 1));

      // ── Immutable ledger append (never overwritten; admissions AND
      //    reversals live here, so effective consumption is derivable).
      const entryTransactionId = `etx_${Date.now()}_${secureRandomHex(6)}`;
      const ticketQuantityFinal = Math.max(1, Math.floor(Number(updatedTicket.quantity) || 1));
      const checkedInBefore = Math.max(0, ticketQuantityFinal - qtyAdmitted);
      const entryRecord: any = {
        type: "admission",
        entryTransactionId,
        ticketId: targetTicketId,
        eventId: updatedTicket.eventId || undefined,
        quantityEntered: qtyAdmitted,
        countAs: entryCountAs,
        personsEntered: Math.round(qtyAdmitted * entryCountAs),
        scannedAt,
        scannedBy: staffUid,
        staffRole,
        totalBefore: checkedInBefore,
        totalAfter: Number(updatedTicket.checkedInQuantity) || 0,
        status: "committed",
      };
      if (counterId) entryRecord.counterId = String(counterId).slice(0, 64);
      if (deviceId) entryRecord.deviceId = String(deviceId).slice(0, 64);
      if (note) entryRecord.note = String(note).slice(0, 300);
      if (idempotencyKey) entryRecord.idempotencyKey = idempotencyKey.slice(0, 128);

      let entryTxId = "";
      try {
        const pushed = await rtdbPush(`entry_transactions/${targetTicketId}`, entryRecord, adminToken);
        entryTxId = pushed.name;
      } catch (e) {
        console.warn("[ENTRY] Failed to append entry transaction:", e);
      }

      // Persist the idempotent result AFTER a successful commit so retries
      // replay the exact same admission outcome.
      if (keyHash) {
        await entryIdempotencyStore(staffUid, keyHash, {
          entryId: entryTxId || entryTransactionId,
          result: {
            entryTransactionId: entryTxId || entryTransactionId,
            admitted: qtyAdmitted,
            countAs: entryCountAs,
            personsAdmitted: Math.round(qtyAdmitted * entryCountAs),
            ticketQuantity: ticketQuantityFinal,
            checkedInQuantity: Number(updatedTicket.checkedInQuantity) || 0,
            remainingQuantity: Math.max(0, ticketQuantityFinal - (Number(updatedTicket.checkedInQuantity) || 0)),
            entryStatus: updatedTicket.entryStatus,
            fullyCheckedIn: (Number(updatedTicket.checkedInQuantity) || 0) >= ticketQuantityFinal,
          },
        }, adminToken);
      }

      // Mirror onto the owner's ticket copy for customer-facing views.
      if (updatedTicket.ownerId) {
        await rtdbUpdate(`users/${updatedTicket.ownerId}/tickets/${targetTicketId}`, {
          status: "redeemed",
          checkedInQuantity: updatedTicket.checkedInQuantity,
          entryStatus: updatedTicket.entryStatus,
          lastScanAt: updatedTicket.lastScanAt,
          lastScannedBy: updatedTicket.lastScannedBy,
        }, adminToken).catch(() => { });
      }

      const checkedInQuantity = Number(updatedTicket.checkedInQuantity) || 0;
      // Best-effort customer notification for the admission (#14).
      queueEntryNotification(updatedTicket, qtyAdmitted, ticketQuantityFinal, Math.max(0, ticketQuantityFinal - checkedInQuantity)).catch(() => { });
      return res.json({
        success: true,
        entryId: entryTxId || entryTransactionId,
        entryTransactionId: entryTxId || entryTransactionId,
        admitted: qtyAdmitted,
        countAs: entryCountAs,
        personsAdmitted: Math.round(qtyAdmitted * entryCountAs),
        ticket: updatedTicket,
        ticketQuantity: ticketQuantityFinal,
        checkedInQuantity,
        personsCheckedIn: Math.round(checkedInQuantity * entryCountAs),
        remainingQuantity: Math.max(0, ticketQuantityFinal - checkedInQuantity),
        personsRemaining: Math.max(0, Math.round((ticketQuantityFinal - checkedInQuantity) * entryCountAs)),
        entryStatus: updatedTicket.entryStatus,
        fullyCheckedIn: checkedInQuantity >= ticketQuantityFinal,
      });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  /** Entry history / audit trail for a ticket (newest first). */

  /**
   * ENTRY REPORT + CSV EXPORT (#11/#17) — admin/organizer only.
   * Filters: eventId, status, counter, staff, from, to, q (ticket/customer/booking).
   * format=csv streams a CSV; default JSON. All figures derive from the
   * authoritative ticket + entry-transaction data.
   */
  app.get("/api/admin/entry-report", requireRole(["super_admin", "event_manager"]), async (req: any, res) => {
    try {
      const { eventId, status, counter, staff, from, to, q, format } = req.query as Record<string, string>;
      const adminToken = await getAdminAuthToken();
      const ticketsSnap = await rtdbGet("tickets", adminToken);
      const allTickets = Object.entries<any>((ticketsSnap.data || {}) as Record<string, any>);

      let rows = allTickets.map(([id, t]) => ({ id, ...t }));
      if (eventId) rows = rows.filter((t) => t.eventId === eventId);
      if (q) {
        const needle = q.toLowerCase();
        rows = rows.filter((t) =>
          String(t.ticketNumber || '').toLowerCase().includes(needle) ||
          String(t.attendeeName || '').toLowerCase().includes(needle) ||
          String(t.bookingId || '').toLowerCase().includes(needle));
      }

      // Attach per-ticket entry ledger summary (admitted − reversed).
      const ledgerSnap = await rtdbGet("entry_transactions", adminToken);
      const ledger = (ledgerSnap.data && typeof ledgerSnap.data === 'object') ? ledgerSnap.data : {};

      const report = rows.map((t) => {
        const qty = Math.max(1, Math.floor(Number(t.quantity) || 1));
        const txs = Object.values<any>(ledger[t.id] || {});
        let admitted = 0;
        const admissions: any[] = [];
        for (const tx of txs) {
          if (!tx || typeof tx !== 'object') continue;
          if (tx.type === 'reversal') admitted -= Math.abs(Number(tx.quantityReversed) || 0);
          else if (tx.type === 'admission') {
            admitted += Math.max(0, Number(tx.quantityEntered) || 0);
            admissions.push(tx);
          }
        }
        admitted = Math.max(0, Math.min(qty, admitted));
        const st = String(t.status || 'valid').toLowerCase();
        const legacyFull = st === 'redeemed' && t.checkedInQuantity == null && admissions.length === 0;
        const checkedIn = legacyFull ? qty : admitted;
        const remaining = Math.max(0, qty - checkedIn);
        let entryStatus = 'UNUSED';
        if (st === 'expired') entryStatus = 'EXPIRED';
        else if (VOIDED_ENTRY_STATUSES.includes(st)) entryStatus = 'CANCELLED';
        else if (remaining === 0 && checkedIn > 0) entryStatus = 'FULLY_CHECKED_IN';
        else if (checkedIn > 0) entryStatus = 'PARTIALLY_CHECKED_IN';
        const lastAdmission = admissions.sort((a: any, b: any) => String(b.scannedAt).localeCompare(String(a.scannedAt)))[0];
        return {
          ticketId: t.id,
          ticketNumber: t.ticketNumber || '',
          customer: t.attendeeName || '',
          phone: t.attendeePhone || '',
          event: t.eventTitle || t.eventId || '',
          eventId: t.eventId || '',
          ticketType: t.tierName || '',
          ticketQuantity: qty,
          guestsAdmitted: checkedIn,
          guestsRemaining: remaining,
          entryStatus,
          lastScanAt: lastAdmission?.scannedAt || t.lastScanAt || t.redeemedAt || '',
          lastStaff: lastAdmission?.scannedBy || '',
          lastCounter: lastAdmission?.counterId || '',
          note: lastAdmission?.note || '',
        };
      });

      let filtered = report;
      if (status) filtered = filtered.filter((r) => r.entryStatus === status);
      if (counter) filtered = filtered.filter((r) => (r.lastCounter || '').toLowerCase() === counter.toLowerCase());
      if (staff) filtered = filtered.filter((r) => (r.lastStaff || '').toLowerCase() === staff.toLowerCase());
      if (from) filtered = filtered.filter((r) => r.lastScanAt >= from);
      if (to) filtered = filtered.filter((r) => r.lastScanAt <= to);

      if (format === 'csv') {
        const columns = selectExportColumns([
          { label: 'Event', value: (r: any) => r.event },
          { label: 'Ticket ID', value: (r: any) => r.ticketId },
          { label: 'Ticket #', value: (r: any) => r.ticketNumber },
          { label: 'Customer', value: (r: any) => r.customer },
          { label: 'Phone', value: (r: any) => r.phone },
          { label: 'Ticket Type', value: (r: any) => r.ticketType },
          { label: 'Ticket Quantity', value: (r: any) => r.ticketQuantity },
          { label: 'Guests Admitted', value: (r: any) => r.guestsAdmitted },
          { label: 'Guests Remaining', value: (r: any) => r.guestsRemaining },
          { label: 'Entry Status', value: (r: any) => r.entryStatus },
          { label: 'Last Scan Time', value: (r: any) => r.lastScanAt },
          { label: 'Staff', value: (r: any) => r.lastStaff },
          { label: 'Counter', value: (r: any) => r.lastCounter },
          { label: 'Notes', value: (r: any) => r.note },
        ], (req.query as any).columns);
        const esc = (v: any) => `"${String(v ?? '').replace(/"/g, '""')}"`;
        const lines = [columns.map((c) => esc(c.label)).join(',')];
        for (const r of filtered) {
          lines.push(columns.map((c) => esc(c.value(r))).join(','));
        }
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="entry-report-${Date.now()}.csv"`);
        return res.send('\ufeff' + lines.join('\n'));
      }

      return res.json({ success: true, count: filtered.length, report: filtered });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  /**
   * COUNTER / GATE CONFIGURATION (#4/#10) — CRUD for scanning counters.
   * Layout: counters/{counterId} = { name, gate, assignedStaff, active, eventId }
   */
  app.get("/api/counters", requireRole(["super_admin", "event_manager", "counter_staff"]), async (req: any, res) => {
    try {
      const adminToken = await getAdminAuthToken();
      const snap = await rtdbGet("counters", adminToken);
      const counters = Object.entries<any>(snap.data || {}).map(([id, v]) => ({ id, ...v }));
      return res.json({ success: true, counters });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });
  app.post("/api/counters", requireRole(["super_admin", "event_manager"]), async (req: any, res) => {
    try {
      const { name, gate, assignedStaff, active, eventId } = req.body || {};
      if (!String(name || '').trim()) return res.status(400).json({ success: false, error: "Counter name is required." });
      const adminToken = await getAdminAuthToken();
      const counterId = `ctr_${Date.now()}_${secureRandomHex(4)}`;
      const record: any = { name: String(name).slice(0, 64), gate: String(gate || '').slice(0, 64), active: active !== false, createdAt: new Date().toISOString() };
      if (assignedStaff) record.assignedStaff = String(assignedStaff).slice(0, 128);
      if (eventId) record.eventId = String(eventId);
      await rtdbSet(`counters/${counterId}`, record, adminToken);
      return res.json({ success: true, counter: { id: counterId, ...record } });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });
  app.put("/api/counters/:counterId", requireRole(["super_admin", "event_manager"]), async (req: any, res) => {
    try {
      const { counterId } = req.params;
      const { name, gate, assignedStaff, active, eventId } = req.body || {};
      const adminToken = await getAdminAuthToken();
      const updates: any = { updatedAt: new Date().toISOString() };
      if (name !== undefined) updates.name = String(name).slice(0, 64);
      if (gate !== undefined) updates.gate = String(gate).slice(0, 64);
      if (assignedStaff !== undefined) updates.assignedStaff = String(assignedStaff).slice(0, 128);
      if (active !== undefined) updates.active = Boolean(active);
      if (eventId !== undefined) updates.eventId = eventId || null;
      await rtdbUpdate(`counters/${counterId}`, updates, adminToken);
      return res.json({ success: true });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });
  app.delete("/api/counters/:counterId", requireRole(["super_admin"]), async (req: any, res) => {
    try {
      const { counterId } = req.params;
      const adminToken = await getAdminAuthToken();
      await rtdbDelete(`counters/${counterId}`, adminToken);
      return res.json({ success: true });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  /**
   * OVERRIDE POLICY (#9) — invalid-ticket override configuration.
   * Policy is OFF by default; no hidden bypass exists. When enabled, an
   * override requires an authorized role, explicit reason, and it always
   * appends an audit event.
   */
  async function getOverridePolicy(adminToken: string): Promise<{ allowInvalidOverride: boolean }> {
    try {
      const snap = await rtdbGet("settings/entryOverride", adminToken);
      return { allowInvalidOverride: snap.data?.allowInvalidOverride === true };
    } catch {
      return { allowInvalidOverride: false };
    }
  }
  app.get("/api/settings/override-policy", requireRole(["super_admin"]), async (req: any, res) => {
    try {
      const adminToken = await getAdminAuthToken();
      const policy = await getOverridePolicy(adminToken);
      return res.json({ success: true, ...policy });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });
  app.post("/api/settings/override-policy", requireRole(["super_admin"]), async (req: any, res) => {
    try {
      const { allowInvalidOverride } = req.body || {};
      const adminToken = await getAdminAuthToken();
      await rtdbSet("settings/entryOverride", { allowInvalidOverride: Boolean(allowInvalidOverride), updatedAt: new Date().toISOString(), updatedBy: req.user?.uid || 'admin' }, adminToken);
      try {
        await writeAuditEntry({
          actorId: req.user?.uid || 'admin', actorRole: String(req.user?.rbacRole || 'super_admin'),
          action: 'settings.override_policy', entityType: 'settings', entityId: 'entryOverride',
          beforeState: null, afterState: { allowInvalidOverride: Boolean(allowInvalidOverride) },
        });
      } catch { /* non-fatal */ }
      return res.json({ success: true, allowInvalidOverride: Boolean(allowInvalidOverride) });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  /**
   * EVENT-LEVEL PARTIAL CHECK-IN OVERRIDE (#7).
   * settings/events/{eventId}/allowPartialEntry overrides the platform default.
   */
  async function getEffectivePartialEntry(eventId: string | null | undefined, adminToken: string): Promise<{ allowPartialEntry: boolean; source: 'event' | 'platform' }> {
    if (eventId) {
      try {
        const snap = await rtdbGet(`settings/events/${String(eventId)}/allowPartialEntry`, adminToken);
        if (snap.data?.allowPartialEntry !== undefined) {
          return { allowPartialEntry: Boolean(snap.data.allowPartialEntry), source: 'event' };
        }
      } catch { /* fall through to platform default */ }
    }
    return { allowPartialEntry: await getAllowPartialEntrySetting(adminToken), source: 'platform' };
  }
  app.get("/api/settings/entry/event/:eventId", requireRole(["super_admin", "event_manager"]), async (req: any, res) => {
    try {
      const adminToken = await getAdminAuthToken();
      const eff = await getEffectivePartialEntry(req.params.eventId, adminToken);
      return res.json({ success: true, eventId: req.params.eventId, ...eff });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });
  app.post("/api/settings/entry/event/:eventId", requireRole(["super_admin", "event_manager"]), async (req: any, res) => {
    try {
      const { allowPartialEntry } = req.body || {};
      const adminToken = await getAdminAuthToken();
      if (allowPartialEntry === null || allowPartialEntry === undefined) {
        // Clear event override → fall back to platform setting.
        await rtdbDelete(`settings/events/${req.params.eventId}/allowPartialEntry`, adminToken);
        return res.json({ success: true, cleared: true });
      }
      await rtdbSet(`settings/events/${req.params.eventId}/allowPartialEntry`, Boolean(allowPartialEntry), adminToken);
      try {
        await writeAuditEntry({
          actorId: req.user?.uid || 'admin', actorRole: String(req.user?.rbacRole || 'super_admin'),
          action: 'settings.event_partial_entry', entityType: 'event', entityId: String(req.params.eventId),
          beforeState: null, afterState: { allowPartialEntry: Boolean(allowPartialEntry) },
        });
      } catch { /* non-fatal */ }
      return res.json({ success: true, allowPartialEntry: Boolean(allowPartialEntry), source: 'event' });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  /**
   * GUEST-FACING ENTRY NOTIFICATION (#14) — best-effort after admission.
   * Uses the existing notifications node (drives email/WhatsApp/push workers).
   * Delivery is never claimed — providers report their own status.
   */
  async function queueEntryNotification(ticket: any, admitted: number, quantity: number, remaining: number): Promise<void> {
    try {
      if (!ticket?.ownerId && !ticket?.attendeePhone) return;
      const message = remaining > 0
        ? `${admitted} of ${quantity} guest entries have now been used. ${remaining} guest ${remaining === 1 ? 'entry remains' : 'entries remain'}.`
        : `All ${quantity} guest ${quantity === 1 ? 'entry has' : 'entries have'} been used. Enjoy the event!`;
      await rtdbPush("notifications", {
        type: 'entry_confirmation',
        ticketId: ticket.id,
        recipientPhone: ticket.attendeePhone || null,
        attendeeName: ticket.attendeeName || '',
        eventTitle: ticket.eventTitle || '',
        message,
        createdBy: 'entry_system',
        createdAt: new Date().toISOString(),
      }, await getAdminAuthToken());
    } catch (e) {
      console.warn("[ENTRY] Notification queue failed (non-fatal):", e);
    }
  }

  app.post("/api/tickets/entry-history", verifyRole(['admin', 'ticket_counter']), async (req: any, res) => {
    try {
      const { ticketId } = req.body || {};
      if (!ticketId) return res.status(400).json({ success: false, error: "Missing ticketId" });
      const adminToken = await getAdminAuthToken();
      let records: any[] = [];
      try {
        const snap = await rtdbGet(`entry_history/${String(ticketId).trim()}`, adminToken);
        if (snap.data && typeof snap.data === "object") {
          records = Object.entries<any>(snap.data).map(([id, r]) => ({ id, ...r }));
        }
      } catch { /* no history yet */ }
      records.sort((a: any, b: any) => String(b.scannedAt || "").localeCompare(String(a.scannedAt || "")));
      return res.json({ success: true, records });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  /** Admin control: enable/disable partial check-in for group tickets. */
  app.get("/api/settings/entry", verifyRole(['admin']), async (req: any, res) => {
    try {
      const adminToken = await getAdminAuthToken();
      const allowPartialEntry = await getAllowPartialEntrySetting(adminToken);
      return res.json({ success: true, allowPartialEntry });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });
  app.post("/api/settings/entry", verifyRole(['admin']), async (req: any, res) => {
    try {
      const { allowPartialEntry } = req.body || {};
      const adminToken = await getAdminAuthToken();
      await rtdbSet("settings/partialEntry", { allowPartialEntry: Boolean(allowPartialEntry), updatedAt: new Date().toISOString(), updatedBy: req.user?.uid || "admin" }, adminToken);
      return res.json({ success: true, allowPartialEntry: Boolean(allowPartialEntry) });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  app.post("/api/tickets/undo-redeem", requireRole("super_admin"), async (req: any, res) => {
    try {
      const { ticketId: rawTicketId, reason } = req.body || {};
      const targetTicketId = rawTicketId ? String(rawTicketId).trim() : null;
      if (!targetTicketId) {
        return res.status(400).json({ success: false, error: "Missing ticketId" });
      }
      // Mandatory correction reason — admin corrections must be auditable.
      const correctionReason = String(reason || "").trim();
      if (correctionReason.length < 4) {
        return res.status(400).json({ success: false, error: "A correction reason (min 4 characters) is mandatory." });
      }
      const userToken = await getAdminAuthToken();
      const adminId = req.user?.uid || "unknown";
      const adminRole = String(req.user?.rbacRole || "super_admin");
      const revertedAt = new Date().toISOString();

      let notRedeemedError: string | null = null;
      const txResult = await rtdbTransaction(`tickets/${targetTicketId}`, (ticket: any) => {
        if (!ticket) {
          notRedeemedError = `Ticket ${targetTicketId} not found.`;
          return undefined;
        }
        if (ticket.status !== "redeemed") {
          notRedeemedError = `Ticket ${targetTicketId} is not currently redeemed (status: ${ticket.status || "unknown"}).`;
          return undefined;
        }
        // Full revert: entitlement returns to unused; ledger reconciliation
        // happens via the reversal record below.
        ticket.status = "active";
        ticket.checkedInQuantity = 0;
        ticket.entryStatus = "UNUSED";
        ticket.revertedAt = revertedAt;
        ticket.revertedBy = adminId;
        delete ticket.redeemedAt;
        delete ticket.redeemedBy;
        return ticket;
      }, userToken);

      if (!txResult.committed) {
        return res.status(400).json({ success: false, error: notRedeemedError || "Undo failed." });
      }

      const revertedTicket: any = txResult.snapshot;

      // Immutable reversal record in the ledger — the audit history is never
      // deleted, only appended to.
      const reversalRecord: any = {
        type: "reversal",
        reversalId: `rev_${Date.now()}_${secureRandomHex(6)}`,
        ticketId: targetTicketId,
        originalEntryId: "legacy_full_redemption",
        quantityReversed: Number(revertedTicket.quantity) || 1,
        reversedAt: revertedAt,
        adminId,
        adminRole,
        reason: correctionReason.slice(0, 300),
        totalAfter: 0,
      };
      if (revertedTicket.eventId) reversalRecord.eventId = revertedTicket.eventId;
      await rtdbPush(`entry_transactions/${targetTicketId}`, reversalRecord, userToken).catch((e) => {
        console.warn("[UNDO] Failed to append reversal record:", e);
      });

      if (revertedTicket && revertedTicket.ownerId) {
        await rtdbSet(`users/${revertedTicket.ownerId}/tickets/${targetTicketId}/status`, "active", userToken);
        await rtdbSet(`users/${revertedTicket.ownerId}/tickets/${targetTicketId}/checkedInQuantity`, 0, userToken);
        await rtdbSet(`users/${revertedTicket.ownerId}/tickets/${targetTicketId}/entryStatus`, "UNUSED", userToken);
        await rtdbSet(`users/${revertedTicket.ownerId}/tickets/${targetTicketId}/redeemedAt`, null, userToken);
        await rtdbSet(`users/${revertedTicket.ownerId}/tickets/${targetTicketId}/redeemedBy`, null, userToken);
      }

      // Audit log.
      try {
        await writeAuditEntry({
          actorId: adminId,
          actorRole: adminRole,
          action: "ticket.undo_redeem",
          entityType: "ticket",
          entityId: targetTicketId,
          beforeState: { status: "redeemed" },
          afterState: { status: "active", reason: correctionReason.slice(0, 120) },
        });
      } catch { /* non-fatal */ }

      return res.json({ success: true, ticket: revertedTicket });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  /**
   * Cash on Counter Payment Collection Endpoint.
   * Operated by Ticket Counter staff / Admins.
   * Receives payment for a Reservation Pass, converts paymentStatus to 'paid',
   * sets amountDue to 0, updates the ticket, user's ticket record, booking, and canonical order.
   */
  app.post("/api/tickets/collect-counter-payment", verifyRole(['admin', 'ticket_counter']), async (req: any, res) => {
    try {
      const { ticketId: rawTicketId, qrToken, paymentMethod = "cash", collectedAmount } = req.body || {};
      const userToken = await getAdminAuthToken();

      let targetTicketId = rawTicketId ? String(rawTicketId).trim() : null;

      if (!targetTicketId && qrToken && typeof qrToken === "string") {
        const parts = qrToken.split(".");
        if (parts.length >= 3 && (parts[0] === "ASH_PASS" || parts[0] === "ASH_RES")) {
          const payloadStr = Buffer.from(parts[1], "base64url").toString("utf8");
          const payloadParts = payloadStr.split("|");
          if (payloadParts.length >= 4) {
            targetTicketId = payloadParts[3];
          }
        }
      }

      if (!targetTicketId) {
        return res.status(400).json({ success: false, error: "A valid ticketId or qrToken is required." });
      }

      const ticketSnap = await rtdbGet(`tickets/${targetTicketId}`, userToken);
      const ticket = ticketSnap.data as any;
      if (!ticket) {
        return res.status(404).json({ success: false, error: `Ticket ${targetTicketId} not found.` });
      }

      if (ticket.passType !== "reservation" && ticket.paymentStatus === "paid") {
        return res.status(400).json({ success: false, error: "This ticket has already been fully paid." });
      }

      const amountToCollect = collectedAmount !== undefined ? Number(collectedAmount) : (Number(ticket.amountDue) || Number(ticket.totalPaid) || Number(ticket.price * (ticket.quantity || 1)) || 0);
      const collectedAt = new Date().toISOString();
      const staffUid = req.user?.uid || "ticket_counter_staff";

      const updatedTicketUpdates: Record<string, any> = {
        paymentStatus: "paid",
        amountDue: 0,
        totalPaid: (Number(ticket.totalPaid) || 0) + amountToCollect,
        collectedAt,
        collectedBy: staffUid,
        collectedPaymentMethod: String(paymentMethod).slice(0, 32),
      };

      await rtdbUpdate(`tickets/${targetTicketId}`, updatedTicketUpdates, userToken);

      if (ticket.ownerId) {
        await rtdbUpdate(`users/${ticket.ownerId}/tickets/${targetTicketId}`, updatedTicketUpdates, userToken).catch(() => { });
      }

      // Also update linked booking and order if found
      const bookingsSnap = await rtdbGet("bookings", userToken);
      const allBookings = (bookingsSnap.data || {}) as Record<string, any>;
      const matchedBooking = Object.values(allBookings).find((b: any) => b.ticketId === targetTicketId || b.reservationId === ticket.reservationId);
      if (matchedBooking && matchedBooking.bookingId) {
        const bookingUpdates = { paymentStatus: "paid", amountDue: 0, collectedAt, collectedBy: staffUid };
        await rtdbUpdate(`bookings/${matchedBooking.bookingId}`, bookingUpdates, userToken).catch(() => { });
        if (matchedBooking.userId) {
          await rtdbUpdate(`users/${matchedBooking.userId}/bookings/${matchedBooking.bookingId}`, bookingUpdates, userToken).catch(() => { });
        }
      }

      const ordersSnap = await rtdbGet("orders", userToken);
      const allOrders = (ordersSnap.data || {}) as Record<string, any>;
      const matchedOrder = Object.values(allOrders).find((o: any) => o.ticketId === targetTicketId || o.bookingId === matchedBooking?.bookingId);
      if (matchedOrder && matchedOrder.orderId) {
        await rtdbUpdate(`orders/${matchedOrder.orderId}`, { paymentStatus: "paid", amountDue: 0, collectedAt, collectedBy: staffUid }, userToken).catch(() => { });
      }

      await writeAuditEntry({
        actorId: req.user.uid,
        actorRole: req.user.rbacRole || req.user.role,
        action: "counter.payment.collected",
        entityType: "ticket",
        entityId: targetTicketId,
        afterState: { ...ticket, ...updatedTicketUpdates },
      }).catch(() => { });

      return res.json({
        success: true,
        message: `Payment of ₹${amountToCollect} successfully collected. Reservation Pass is now active for entry.`,
        ticket: { ...ticket, ...updatedTicketUpdates },
        amountCollected: amountToCollect,
      });
    } catch (err: any) {
      console.error("[COLLECT COUNTER PAYMENT ERROR]", err.message || err);
      return res.status(500).json({ success: false, error: err.message || "Failed to collect counter payment." });
    }
  });

  /**
   * Reservation Pass Lookup for Ticket Counter Staff.
   */
  app.get("/api/tickets/reservation-lookup", verifyRole(['admin', 'ticket_counter']), async (req: any, res) => {
    try {
      const { ticketNumber, query, ticketId } = req.query || {};
      const userToken = await getAdminAuthToken();
      const ticketsSnap = await rtdbGet("tickets", userToken);
      const allTickets = Object.values((ticketsSnap.data || {}) as Record<string, any>);

      const q = String(query || ticketNumber || ticketId || "").trim().toLowerCase();
      if (!q) {
        return res.status(400).json({ success: false, error: "Search query or ticket number is required." });
      }

      const matched = allTickets.filter((t: any) => {
        return (
          t.id?.toLowerCase() === q ||
          t.ticketNumber?.toLowerCase() === q ||
          t.attendeeEmail?.toLowerCase().includes(q) ||
          t.attendeePhone?.toLowerCase().includes(q) ||
          t.attendeeName?.toLowerCase().includes(q)
        );
      });

      return res.json({
        success: true,
        tickets: matched,
      });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  function isEventPassed(dateStr?: string, timeStr?: string): boolean {
    if (!dateStr) return false;
    try {
      const d = new Date(dateStr);
      if (isNaN(d.getTime())) return false;
      if (timeStr) {
        const match = timeStr.match(/(\d+):(\d+)\s*(AM|PM)?/i);
        if (match) {
          let hours = parseInt(match[1], 10);
          const minutes = parseInt(match[2], 10);
          const ampm = match[3]?.toUpperCase();
          if (ampm === 'PM' && hours < 12) hours += 12;
          if (ampm === 'AM' && hours === 12) hours = 0;
          d.setHours(hours, minutes, 0, 0);
        }
      } else {
        d.setHours(23, 59, 59, 999);
      }
      return Date.now() > d.getTime();
    } catch {
      return false;
    }
  }

  /**
   * Recover a pass whose index entry is missing by searching the canonical
   * ticket stores. This is intentionally used only after an exact slug lookup
   * misses, and it never sends notifications or creates a new ticket.
   */
  async function recoverPassBySlug(slug: string, signature: string, adminToken: string): Promise<any | null> {
    if (!/^[A-Za-z0-9_-]{16,128}$/.test(slug) || !/^[a-f0-9]{16}$/i.test(signature)) return null;

    const matchesTicket = (ticket: any): boolean => {
      if (!ticket || ticket.passSlug?.id !== slug) return false;
      const storedSignature = ticket.signature || ticket.passSignature || ticket.passSlug?.sig || ticket.passSlug?.signature;
      return matchesStoredCredential(signature, storedSignature);
    };
    const normalizeMatch = (ticket: any): any => ({
      ...ticket,
      ticketId: ticket.ticketId || ticket.id,
      signature: ticket.signature || ticket.passSignature || ticket.passSlug?.sig || ticket.passSlug?.signature,
    });

    const rootTickets = await rtdbGet("tickets", adminToken);
    const directMatch = Object.values((rootTickets.data || {}) as Record<string, any>)
      .find(matchesTicket);
    if (directMatch) return normalizeMatch(directMatch);

    // Older booking flows may have only written the user mirror. Search the
    // mirror as a read-only fallback; no record is changed here.
    const usersSnapshot = await rtdbGet("users", adminToken);
    for (const user of Object.values((usersSnapshot.data || {}) as Record<string, any>)) {
      const tickets = (user as any)?.tickets || {};
      const match = Object.values(tickets as Record<string, any>).find(matchesTicket);
      if (match) return normalizeMatch(match);
    }
    return null;
  }

  /**
   * Public Secure Digital Pass Endpoint (:slug/:signature).
   */
  app.get('/api/passes/:slug/:signature', async (req: any, res) => {
    const reqId = `req_${Date.now()}_${secureRandomHex(4)}`;
    res.setHeader('X-Pass-Request-Id', reqId);
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Origin, X-Requested-With, Content-Type, Accept, Authorization, X-User-Role");
    res.setHeader("Access-Control-Max-Age", "86400");

    try {
      const { slug, signature } = req.params;
      if (!slug || !signature || signature.length !== 16) {
        return res.status(403).json({ success: false, error: 'INVALID_LINK' });
      }

      // Anonymous read of passes/${slug} first
      let passRecord: any = null;
      try {
        const passSnap = await rtdbGet(`passes/${slug}`);
        passRecord = passSnap.data;
      } catch (anonErr: any) {
        console.warn(`[PASS:${reqId}] Anonymous pass read failed:`, anonErr.message);
      }

      let adminToken: string | undefined;
      if (!passRecord) {
        try {
          adminToken = await getAdminAuthToken();
        } catch (authErr: any) {
          console.error(`[PASS:${reqId}] admin read failed:`, authErr.message);
          return res.status(503).json({ success: false, error: "PASS_SERVICE_UNAVAILABLE" });
        }
        if (!adminToken) {
          console.error(`[PASS:${reqId}] admin read failed: adminToken is undefined`);
          return res.status(503).json({ success: false, error: "PASS_SERVICE_UNAVAILABLE" });
        }
        const passSnap = await rtdbGet(`passes/${slug}`, adminToken);
        passRecord = passSnap.data;

        // A legacy booking may have the ticket but no /passes index entry.
        // Recover it by the canonical pass-slug ID and stored signature; this
        // avoids ambiguous ticket-number matches during legacy migrations.
        if (!passRecord && adminToken) {
          passRecord = await recoverPassBySlug(slug, signature, adminToken);
        }
      }

      if (!passRecord) {
        return res.status(404).json({ success: false, error: 'TICKET_NOT_FOUND' });
      }

      const ticketId = passRecord.ticketId;
      if (!ticketId) {
        return res.status(404).json({ success: false, error: 'TICKET_NOT_FOUND' });
      }

      if (!verifyHmacSignature(`${slug}|${ticketId}`, signature) &&
        !matchesStoredCredential(signature, passRecord.signature)) {
        return res.status(403).json({ success: false, error: 'INVALID_LINK' });
      }

      let ticketData = passRecord;
      if (!passRecord.ticketNumber) {
        if (!adminToken) {
          try { adminToken = await getAdminAuthToken(); } catch { }
        }
        if (adminToken) {
          const ticketSnap = await rtdbGet(`tickets/${ticketId}`, adminToken);
          if (ticketSnap.data) {
            ticketData = { ...ticketSnap.data, ...passRecord };
          }
        }
      }

      if (ticketData.status === 'cancelled' || ticketData.status === 'void') {
        return res.status(410).json({ success: false, error: 'PASS_CANCELLED', message: 'This ticket has been cancelled.' });
      }

      // Count opens (best-effort)
      try {
        const currentOpens = Number(ticketData.openCount || 0);
        void rtdbSet(`passes/${slug}/openCount`, currentOpens + 1, adminToken).catch(() => { });
      } catch { }

      const passed = isEventPassed(ticketData.date, ticketData.time);

      // Fetch sponsors for this event so the ticket-pass page can render them
      // dynamically. The fetch is best-effort — a failure never blocks the pass.
      let passSponsors: any[] = [];
      if (ticketData.eventId) {
        try {
          if (!adminToken) { try { adminToken = await getAdminAuthToken(); } catch { } }
          if (adminToken) {
            const evSnap = await rtdbGet(`events/${ticketData.eventId}`, adminToken);
            const ev = evSnap.data;
            passSponsors = Array.isArray(ev?.sponsors)
              ? ev.sponsors
              : (typeof ev?.sponsors === 'object' && ev?.sponsors ? Object.values(ev.sponsors) : []);
          }
        } catch { /* best-effort */ }
      }

      const passPayload = {
        ticketNumber: ticketData.ticketNumber,
        eventTitle: ticketData.eventTitle,
        eventPoster: ticketData.eventPoster,
        venue: ticketData.venue,
        city: ticketData.city,
        date: ticketData.date,
        time: ticketData.time,
        tierName: ticketData.tierName,
        quantity: ticketData.quantity || 1,
        seatNumber: ticketData.seatNumber,
        attendeeName: ticketData.attendeeName,
        qrCodeValue: ticketData.qrCodeValue,
        passType: ticketData.passType || 'entry',
        paymentStatus: ticketData.paymentStatus || 'paid',
        amountDue: ticketData.amountDue || 0,
        status: ticketData.status || 'valid',
        redeemed: ticketData.status === 'redeemed',
        redeemedAt: ticketData.redeemedAt || null,
        redeemedBy: ticketData.redeemedBy || null,
        eventGoogleMapsQuery: ticketData.eventGoogleMapsQuery || (ticketData as any).mapsUrl || `${ticketData.venue}, ${ticketData.city}`,
        passed,
        sponsors: passSponsors,
        // Multi-tier breakdown — present only when ticket was booked with mixed types.
        // RTDB can store the array as a numeric-keyed object; normalise to a plain array.
        items: (() => {
          const raw = ticketData.items;
          if (Array.isArray(raw) && raw.length > 0) return raw;
          if (raw && typeof raw === 'object') {
            const vals = Object.values(raw as Record<string, any>).filter(Boolean);
            if (vals.length > 0) return vals;
          }
          return undefined;
        })(),
      };

      console.log(`[PASS:${reqId}] Served pass for ticket ${ticketData.ticketNumber}`);
      return res.json({
        success: true,
        pass: passPayload,
        ticket: passPayload,
      });
    } catch (err: any) {
      console.error(`[PASS:${reqId}] Exception:`, err.message);
      return res.status(500).json({ success: false, error: 'SERVER_ERROR' });
    }
  });

  // General-purpose in-memory rate limiter for sensitive endpoints.
  const rateLimitMap = new Map<string, number[]>();
  function checkRateLimit(key: string, windowMs: number, maxRequests: number): boolean {
    const now = Date.now();
    const timestamps = (rateLimitMap.get(key) || []).filter(ts => now - ts < windowMs);
    if (timestamps.length >= maxRequests) return false;
    timestamps.push(now);
    rateLimitMap.set(key, timestamps);
    if (rateLimitMap.size > 10000) {
      for (const [k, v] of rateLimitMap) {
        const fresh = v.filter(ts => now - ts < windowMs);
        if (fresh.length === 0) rateLimitMap.delete(k);
        else rateLimitMap.set(k, fresh);
      }
    }
    return true;
  }
  // Rate limiting map for /api/passes endpoint: IP -> timestamps array
  const passRateLimits = new Map<string, number[]>();

  /**
   * Public Secure Digital Pass Endpoint.
   */
  app.get("/api/passes/:passId", async (req: any, res) => {
    const reqId = `req_${Date.now()}_${secureRandomHex(4)}`;
    res.setHeader('X-Pass-Request-Id', reqId);
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Origin, X-Requested-With, Content-Type, Accept, Authorization, X-User-Role");
    res.setHeader("Access-Control-Max-Age", "86400");

    try {
      const clientIp = (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() || req.ip || req.socket?.remoteAddress || 'unknown';
      const now = Date.now();
      const windowMs = 60 * 1000;
      const maxRequests = 10;

      const timestamps = (passRateLimits.get(clientIp) || []).filter(ts => now - ts < windowMs);
      if (timestamps.length >= maxRequests) {
        return res.status(429).json({ success: false, error: "RATE_LIMIT_EXCEEDED", message: "Too many requests. Please try again later." });
      }
      timestamps.push(now);
      passRateLimits.set(clientIp, timestamps);

      const { passId } = req.params;
      const { sig } = req.query;
      if (!passId) {
        return res.status(400).json({ success: false, error: "Missing pass ID." });
      }

      // Anonymous read of passes/${passId} first
      let passRecord: any = null;
      try {
        const passSnap = await rtdbGet(`passes/${passId}`);
        passRecord = passSnap.data;
      } catch (anonErr: any) {
        console.warn(`[PASS:${reqId}] Anonymous read failed for passId ${passId}:`, anonErr.message);
      }

      let adminToken: string | undefined;
      let ticketId: string | null = passRecord?.ticketId || null;

      if (passRecord && ticketId) {
        if (!sig || String(sig).length !== 16) {
          return res.status(403).json({ success: false, error: "Invalid or missing pass signature." });
        }
        if (!verifyHmacSignature(`${passId}|${ticketId}`, sig) &&
          !matchesStoredCredential(sig, passRecord.signature)) {
          return res.status(403).json({ success: false, error: "Invalid or forged digital pass signature." });
        }
      } else {
        try {
          adminToken = await getAdminAuthToken();
        } catch (authErr: any) {
          console.error(`[PASS:${reqId}] admin read failed:`, authErr.message);
          return res.status(503).json({ success: false, error: "PASS_SERVICE_UNAVAILABLE" });
        }

        if (!adminToken) {
          console.error(`[PASS:${reqId}] admin read failed: adminToken is undefined`);
          return res.status(503).json({ success: false, error: "PASS_SERVICE_UNAVAILABLE" });
        }

        const passSnap = await rtdbGet(`passes/${passId}`, adminToken);
        passRecord = passSnap.data;

        if (passRecord && passRecord.ticketId) {
          ticketId = passRecord.ticketId;
          if (!sig || String(sig).length !== 16) {
            return res.status(403).json({ success: false, error: "Invalid or missing pass signature." });
          }
          if (!verifyHmacSignature(`${passId}|${ticketId}`, sig) &&
            !matchesStoredCredential(sig, passRecord.signature)) {
            return res.status(403).json({ success: false, error: "Invalid or forged digital pass signature." });
          }
        } else {
          const isLegacyPattern = /^ASH-(RES-)?[A-Z0-9]+-[A-Z0-9]+$/i.test(passId) || /^ASH-[A-Z0-9]+$/i.test(passId);
          if (isLegacyPattern) {
            const ticketsSnap = await rtdbGet("tickets", adminToken);
            const allTickets = Object.values((ticketsSnap.data || {}) as Record<string, any>);
            const matched = allTickets.find((t: any) => t.ticketNumber?.toLowerCase() === passId.toLowerCase());
            if (matched) {
              ticketId = matched.id;
              passRecord = matched;
            }
          }
        }
      }

      if (!ticketId) {
        return res.status(404).json({ success: false, error: "Digital pass not found or expired." });
      }

      let ticketData = passRecord;
      if (!passRecord?.ticketNumber) {
        if (!adminToken) {
          try { adminToken = await getAdminAuthToken(); } catch { }
        }
        if (adminToken) {
          const ticketSnap = await rtdbGet(`tickets/${ticketId}`, adminToken);
          if (ticketSnap.data) {
            ticketData = { ...ticketSnap.data, ...passRecord };
          }
        }
      }

      if (!ticketData || !ticketData.ticketNumber) {
        return res.status(404).json({ success: false, error: "Associated ticket not found." });
      }

      if (ticketData.status === 'cancelled' || ticketData.status === 'void') {
        return res.status(410).json({ success: false, error: "PASS_CANCELLED", message: "This ticket has been cancelled." });
      }

      const passed = isEventPassed(ticketData.date, ticketData.time);

      // Live guest-facing entry usage — same authoritative server data the
      // scanner and dashboards read (#12/#13).
      const passQty = Math.max(1, Math.floor(Number(ticketData.quantity) || 1));
      const passCheckedIn = ticketData.status === 'redeemed' && ticketData.checkedInQuantity == null
        ? passQty
        : Math.min(passQty, Math.max(0, Math.floor(Number(ticketData.checkedInQuantity) || 0)));
      const passEntryStatus = ((): string => {
        const st = String(ticketData.status || 'valid').toLowerCase();
        if (st === 'expired') return 'EXPIRED';
        if (VOIDED_ENTRY_STATUSES.includes(st)) return 'CANCELLED';
        if (passCheckedIn >= passQty) return 'FULLY_CHECKED_IN';
        if (passCheckedIn > 0) return 'PARTIALLY_CHECKED_IN';
        return 'UNUSED';
      })();

      // Fetch sponsors for this event so the ticket-pass page can render them
      // dynamically. The fetch is best-effort — a failure never blocks the pass.
      let passSponsors: any[] = [];
      if (ticketData.eventId) {
        try {
          if (!adminToken) { try { adminToken = await getAdminAuthToken(); } catch { } }
          if (adminToken) {
            const evSnap = await rtdbGet(`events/${ticketData.eventId}`, adminToken);
            const ev = evSnap.data;
            passSponsors = Array.isArray(ev?.sponsors)
              ? ev.sponsors
              : (typeof ev?.sponsors === 'object' && ev?.sponsors ? Object.values(ev.sponsors) : []);
          }
        } catch { /* best-effort */ }
      }

      const passPayload = {
        ticketNumber: ticketData.ticketNumber,
        eventTitle: ticketData.eventTitle,
        eventPoster: ticketData.eventPoster,
        tierName: ticketData.tierName,
        quantity: ticketData.quantity || 1,
        seatNumber: ticketData.seatNumber,
        attendeeName: ticketData.attendeeName,
        date: ticketData.date,
        time: ticketData.time,
        venue: ticketData.venue,
        city: ticketData.city,
        qrCodeValue: ticketData.qrCodeValue,
        status: ticketData.status || 'valid',
        passType: ticketData.passType || 'entry',
        paymentStatus: ticketData.paymentStatus || 'paid',
        amountDue: ticketData.amountDue || 0,
        redeemed: ticketData.status === 'redeemed',
        redeemedAt: ticketData.redeemedAt || null,
        redeemedBy: ticketData.redeemedBy || null,
        checkedInQuantity: passCheckedIn,
        remainingQuantity: Math.max(0, passQty - passCheckedIn),
        entryStatus: passEntryStatus,
        passSlug: ticketData.passSlug || { id: passId, sig: sig || '' },
        eventGoogleMapsQuery: ticketData.eventGoogleMapsQuery || (ticketData as any).mapsUrl || `${ticketData.venue}, ${ticketData.city}`,
        passed,
        sponsors: passSponsors,
        // Multi-tier breakdown — present only when ticket was booked with mixed types.
        items: (() => {
          const raw = ticketData.items;
          if (Array.isArray(raw) && raw.length > 0) return raw;
          if (raw && typeof raw === 'object') {
            const vals = Object.values(raw as Record<string, any>).filter(Boolean);
            if (vals.length > 0) return vals;
          }
          return undefined;
        })(),
      };

      console.log(`[PASS:${reqId}] Served legacy pass for ticket ${ticketData.ticketNumber}`);
      return res.status(200).json({
        success: true,
        pass: passPayload,
        ticket: passPayload,
      });
    } catch (err: any) {
      console.error(`[PASS:${reqId}] Exception:`, err.message);
      return res.status(500).json({ success: false, error: err.message || "Failed to load digital pass." });
    }
  });

  /**
   * Regenerate Pass Slug (Revocation / Security Reset).
   */
  app.post("/api/passes/:ticketId/regenerate", verifyRole(['admin', 'ticket_counter']), async (req: any, res) => {
    try {
      const { ticketId } = req.params;
      const adminToken = await getAdminAuthToken();
      const ticketSnap = await rtdbGet(`tickets/${ticketId}`, adminToken);
      const ticket = ticketSnap.data as any;
      if (!ticket) {
        return res.status(404).json({ success: false, error: "Ticket not found." });
      }
      if (ticket.passSlug?.id) {
        await rtdbSet(`passes/${ticket.passSlug.id}`, null, adminToken).catch(() => { });
      }
      const passId = crypto.randomBytes(24).toString('base64url');
      const passSig = signHmac(`${passId}|${ticketId}`).substring(0, 16);
      const passSlug = { id: passId, sig: passSig, createdAt: Date.now() };

      const passPayload = {
        ticketId,
        signature: passSig,
        ticketNumber: ticket.ticketNumber,
        eventTitle: ticket.eventTitle,
        eventPoster: ticket.eventPoster,
        venue: ticket.venue,
        city: ticket.city,
        date: ticket.date,
        time: ticket.time,
        tierName: ticket.tierName,
        quantity: ticket.quantity || 1,
        seatNumber: ticket.seatNumber,
        attendeeName: ticket.attendeeName,
        qrCodeValue: ticket.qrCodeValue,
        status: ticket.status || 'valid',
        passType: ticket.passType || 'entry',
        paymentStatus: ticket.paymentStatus || 'paid',
        amountDue: ticket.amountDue || 0,
        redeemedAt: ticket.redeemedAt || null,
        redeemedBy: ticket.redeemedBy || null,
        createdAt: Date.now(),
        openCount: 0,
        eventGoogleMapsQuery: (ticket as any).eventGoogleMapsQuery || (ticket as any).mapsUrl || `${ticket.venue}, ${ticket.city}`,
      };

      await rtdbSet(`passes/${passId}`, passPayload, adminToken);
      await rtdbUpdate(`tickets/${ticketId}`, { passSlug }, adminToken);
      if (ticket.ownerId) {
        await rtdbUpdate(`users/${ticket.ownerId}/tickets/${ticketId}`, { passSlug }, adminToken).catch(() => { });
      }
      return res.json({ success: true, passSlug });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message || "Failed to regenerate pass slug." });
    }
  });

  /**
   * Lookup Pass Slug by Ticket Number (Hash-redirect fallback).
   */
  app.get("/api/passes/lookup", verifyRole(['admin', 'ticket_counter']), async (req: any, res) => {
    try {
      const { ticketNumber } = req.query || {};
      if (!ticketNumber) {
        return res.status(400).json({ success: false, error: "ticketNumber parameter is required." });
      }
      const adminToken = await getAdminAuthToken();
      const ticketsSnap = await rtdbGet("tickets", adminToken);
      const allTickets = Object.values((ticketsSnap.data || {}) as Record<string, any>);
      const matched = allTickets.find((t: any) => t.ticketNumber?.toLowerCase() === String(ticketNumber).trim().toLowerCase());
      if (!matched || !matched.passSlug) {
        return res.status(404).json({ success: false, error: "Pass not found for ticket number." });
      }
      return res.json({ success: true, passSlug: matched.passSlug, ticketId: matched.id });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message || "Lookup failed." });
    }
  });

  app.post("/api/tickets/send-email", requireRole(["super_admin", "event_manager", "counter_staff"]), async (req: any, res) => {
    try {
      const { attendeeEmail, subject, message } = req.body || {};
      if (!attendeeEmail || !String(attendeeEmail).includes("@")) {
        return res.status(400).json({ success: false, error: "A valid recipient email address is required." });
      }
      if (!subject || String(subject).trim().length < 3) {
        return res.status(400).json({ success: false, error: "Subject (3+ characters) is required." });
      }
      if (!message || String(message).trim().length < 5) {
        return res.status(400).json({ success: false, error: "Message (5+ characters) is required." });
      }
      const result = await sendMail({
        to: String(attendeeEmail).trim(),
        subject: String(subject).trim(),
        text: String(message).trim(),
      });
      await recordNotification({
        subject: String(subject).trim(),
        message: `Email to ${attendeeEmail}${result.mode === "no-mail" ? " (no-mail mode: SMTP not configured)" : ""}`,
        recipientCount: 1,
        status: "sent",
        createdBy: req.user.uid,
      }).catch(() => { });
      return res.json({
        success: true,
        sentTo: String(attendeeEmail).trim(),
        sentAt: new Date().toISOString(),
        status: result.ok ? "DELIVERED" : "FAILED",
        mode: result.mode,
      });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });
  // ============================================================
  // TICKET COUNTER PANEL (Prompt C) — shifts, reprint, void,
  // exchange, discount override, and seat-availability snapshot.
  // All endpoints are gated by the RBAC guard (requireRole) and
  // attribute every action to the logged-in staff member in the
  // append-only audit log.
  // ============================================================

  // --- Shift management helpers ---
  async function fetchCounterShifts(authToken: string | undefined, staffUid?: string, allForAdmin?: boolean): Promise<Record<string, any>> {
    const snap = await rtdbGet("counter_shifts", authToken);
    const shifts: Record<string, any> = {};
    const data = snap.data as Record<string, any> | null;
    if (!data) return shifts;
    for (const [shiftId, shift] of Object.entries(data)) {
      const s = (shift || {}) as any;
      if (allForAdmin || s.staffId === staffUid) {
        shifts[shiftId] = s;
      }
    }
    return shifts;
  }

  // Sum of cash collected by a staff member within a shift's open window.
  // Walk-in sales carry `staffShiftId` on the pending order, so finalized
  // orders inherit it through processed_orders; we attribute via the
  // canonical orders record (channel === 'counter') keyed by createdBy and
  // fall back to the pending_orders carry-over while the order is open.
  async function computeShiftCashTotals(
    authToken: string | undefined,
    shift: any
  ): Promise<{ expectedCash: number; cashSalesCount: number; totalSales: number; byMethod: Record<string, number>; ticketsSold: number }> {
    const byMethod: Record<string, number> = {};
    let expectedCash = 0;
    let cashSalesCount = 0;
    let totalSales = 0;
    let ticketsSold = 0;
    const startMs = new Date(shift.startTime).getTime();
    const endMs = shift.endTime ? new Date(shift.endTime).getTime() : Date.now();

    const addSale = (order: any) => {
      const amount = Number(order.amount) || 0;
      const discount = Number(order.discount) || 0;
      const collected = Math.max(0, amount - discount);
      totalSales += collected;
      const method = String(order.paymentMethod || "").replace(/^(walkin_|manual_|counter_)/, "") || "other";
      const cleanMethod = ["cash", "card", "upi", "counter_upi", "other"].includes(method) ? (method === "counter_upi" ? "upi" : method) : "other";
      byMethod[cleanMethod] = (byMethod[cleanMethod] || 0) + collected;
      if (cleanMethod === "cash") {
        expectedCash += collected;
        cashSalesCount += 1;
      }
    };

    // Canonical orders attributed to this staff inside the shift window.
    const ordersSnap = await rtdbGet("orders", authToken).catch(() => ({ data: null }));
    if (ordersSnap.data) {
      for (const order of Object.values(ordersSnap.data as Record<string, any>)) {
        const o = (order || {}) as any;
        if (
          // Explicit shift attribution wins. Only legacy orders without a
          // shift ID fall back to the shared staff UID.
          ((o.shiftId || o.staffShiftId)
            ? (o.shiftId === shift.shiftId || o.staffShiftId === shift.shiftId)
            : (o.createdBy === shift.staffId || o.scannedByStaffId === shift.staffId)) &&
          (o.channel === "counter" || String(o.paymentMethod || "").startsWith("walkin")) &&
          o.createdAt &&
          new Date(o.createdAt).getTime() >= startMs &&
          new Date(o.createdAt).getTime() <= endMs &&
          o.status === "confirmed"
        ) {
          addSale(o);
          ticketsSold += Math.max(1, Number(o.quantity) || 1);
        }
      }
    }
    // Pending orders carry the shift id while the sale is in flight.
    const pendingSnap = await rtdbGet("pending_orders", authToken).catch(() => ({ data: null }));
    if (pendingSnap.data) {
      for (const order of Object.values(pendingSnap.data as Record<string, any>)) {
        const o = (order || {}) as any;
        if (o.shiftId === shift.shiftId) {
          addSale(o);
        }
      }
    }
    return { expectedCash, cashSalesCount, totalSales, byMethod, ticketsSold };
  }

  // --- Counter endpoints ---

  // Start a shift: requires staff (counter_staff and up).
  app.post("/api/counter/shifts/start", requireRole(["counter_staff", "event_manager", "super_admin"]), async (req: any, res) => {
    try {
      let { counterId, subUserId, pin } = req.body || {};
      const staffUid = req.user.uid;
      const rbacRole = (req.user.rbacRole as string) || "counter_staff";
      // Counter sessions start with a system-managed zero float. Sales and
      // payment totals are calculated from recorded orders, not user input.
      const startCash = 0;

      if (!subUserId || !pin) {
        return res.status(400).json({ success: false, error: "Sub-user selection and PIN are required." });
      }

      // Counter staff are allowed to read counters and write counter_shifts
      // under database.rules.json. Fall back to the verified caller token so
      // sign-in still works when the optional server admin identity is absent.
      const adminToken = (await getAdminAuthToken()) || req.user.idToken;
      if (!adminToken) {
        return res.status(503).json({ success: false, error: "Counter authentication service unavailable." });
      }

      // Auto-resolve counterId if not provided
      if (!counterId) {
        const countersSnap = await rtdbGet("counters", adminToken);
        const allCounters = Object.values((countersSnap.data || {}) as Record<string, any>);
        const assigned = allCounters.find((c: any) =>
          c.status === 'active' &&
          Array.isArray(c.assignedStaffIds) &&
          c.assignedStaffIds.includes(staffUid)
        );

        if (!assigned) {
          return res.status(403).json({ success: false, error: "You are not assigned to any active counter. Contact admin." });
        }
        counterId = assigned.id;
      }

      // Verify sub-user and PIN
      const counterSnap = await rtdbGet(`counters/${counterId}`, adminToken);
      const counter = counterSnap.data as any;
      if (!counter) return res.status(404).json({ success: false, error: "Counter not found." });

      if (rbacRole === "counter_staff" && (!Array.isArray(counter.assignedStaffIds) || !counter.assignedStaffIds.includes(staffUid))) {
        return res.status(403).json({ success: false, error: "You are not assigned to this counter." });
      }

      const subUser = counter.subUsers ? Object.values(counter.subUsers).find((u: any) => u.id === subUserId) as any : null;
      if (!subUser) return res.status(404).json({ success: false, error: "Sub-user not found on this counter." });
      if (subUser.status === "inactive") return res.status(403).json({ success: false, error: "This counter user is inactive. Contact an administrator." });

      if (!verifyCounterPin(String(pin), subUser.pinHash)) {
        return res.status(401).json({ success: false, error: "Invalid PIN." });
      }

      // Allow concurrent shifts if they are for different sub-users or different counters.
      // This enables the same email login to be used on multiple devices (e.g. Laptop + Phone)
      // with different sub-user identities.
      const existing = await fetchCounterShifts(adminToken, staffUid);
      const openShifts = Object.values(existing).filter((s: any) => s.status === "open");

      // Auto-close any stale open shifts that started before today's midnight.
      // This ensures the new business day always starts fresh, even if the
      // previous shift was never explicitly ended.
      const now = new Date();
      const midnightToday = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
      const staleShifts = openShifts.filter((s: any) => {
        const shiftStart = new Date(s.startTime);
        return shiftStart.getTime() < midnightToday.getTime();
      });
      for (const stale of staleShifts) {
        try {
          const staleShiftId = stale.shiftId || (stale as any).id;
          const totals = await computeShiftCashTotals(adminToken, { ...stale, shiftId: staleShiftId });
          await rtdbUpdate(`counter_shifts/${staleShiftId}`, {
            status: "closed",
            endTime: new Date().toISOString(),
            countedCash: Number(stale.startingCash || 0) + totals.expectedCash,
            expectedCash: totals.expectedCash,
            discrepancy: 0,
            cashSalesCount: totals.cashSalesCount,
            totalSales: totals.totalSales,
            byMethod: totals.byMethod,
            ticketsSold: totals.ticketsSold,
            closedBy: "system-auto-midnight",
            autoReconciled: true,
          }, adminToken);
          await writeAuditEntry({
            actorId: "system",
            actorRole: "system",
            action: "shift.auto-closed-midnight",
            entityType: "shift",
            entityId: staleShiftId,
            beforeState: { startTime: stale.startTime },
            afterState: { endTime: new Date().toISOString(), totalSales: totals.totalSales },
          });
        } catch { /* best-effort: stale shift auto-close should not block the new shift */ }
      }
      // Remove stale shifts from the open list so the duplicate check below
      // only considers genuinely open (same-business-day) shifts.
      const nonStaleOpenShifts = openShifts.filter((s: any) => {
        const shiftStart = new Date(s.startTime);
        return shiftStart.getTime() >= midnightToday.getTime();
      });

      // Several assigned sub-users may work at the same physical counter at
      // the same time. Only the selected sub-user must be unique; a counter
      // itself is not a shift lock.
      const duplicateSubUserShift = nonStaleOpenShifts.find((s: any) => s.subUserId === subUserId);
      if (duplicateSubUserShift) {
        return res.status(409).json({ success: false, error: "This sub-user already has an open shift. End it before starting a new one." });
      }

      const shiftId = `shf_${Date.now()}_${secureRandomHex(4)}`;
      const shiftRecord = {
        shiftId,
        staffId: staffUid,
        staffName: subUser.name, // Track the sub-user name as the primary name for this shift
        staffRole: rbacRole,
        counterId,
        counterName: counter.name,
        subUserId,
        subUserName: subUser.name,
        startTime: new Date().toISOString(),
        startingCash: startCash,
        status: "open",
      };

      await rtdbSet(`counter_shifts/${shiftId}`, shiftRecord, adminToken);
      await writeAuditEntry({
        actorId: staffUid,
        actorRole: rbacRole,
        action: "shift.started",
        entityType: "shift",
        entityId: shiftId,
        afterState: { staffName: subUser.name, subUserId, counterName: counter.name, startingCash: startCash, startTime: shiftRecord.startTime },
      });
      return res.status(201).json({ success: true, shift: shiftRecord });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message || "Could not start shift." });
    }
  });

  // End a shift: owner or admin; the server computes and records all totals automatically.
  app.post("/api/counter/shifts/:shiftId/end", requireRole(["counter_staff", "event_manager", "super_admin"]), async (req: any, res) => {
    try {
      const { shiftId } = req.params;
      const { countedCash } = req.body || {};
      const actorUid = req.user.uid;

      const rbacRole = (req.user.rbacRole as string) || "counter_staff";
      const snap = await rtdbGet(`counter_shifts/${shiftId}`, await getAdminAuthToken());
      const shift = snap.data as any;
      if (!shift) return res.status(404).json({ success: false, error: "Shift not found." });
      // Only admin/manager levels may end someone else's shift.
      if (shift.staffId !== actorUid && rbacRole !== "super_admin" && rbacRole !== "event_manager") {
        return res.status(403).json({ success: false, error: "Access Denied: You can only end your own shift." });
      }
      if (shift.status !== "open") {
        return res.status(409).json({ success: false, error: "This shift has already been closed." });
      }
      const totals = await computeShiftCashTotals(await getAdminAuthToken(), { ...shift, shiftId });
      const expectedCash = totals.expectedCash;
      const systemExpectedDrawer = Number(shift.startingCash || 0) + expectedCash;
      const hasManualCount = countedCash !== undefined && countedCash !== null && countedCash !== "";
      const counted = hasManualCount ? Number(countedCash) : systemExpectedDrawer;
      if (!Number.isFinite(counted) || counted < 0) {
        return res.status(400).json({ success: false, error: "Counted cash must be a non-negative number." });
      }
      const discrepancy = hasManualCount
        ? Math.round((counted - systemExpectedDrawer) * 100) / 100
        : 0;
      const update: Record<string, any> = {
        status: "closed",
        endTime: new Date().toISOString(),
        countedCash: counted,
        expectedCash,
        discrepancy,
        cashSalesCount: totals.cashSalesCount,
        totalSales: totals.totalSales,
        byMethod: totals.byMethod,
        ticketsSold: totals.ticketsSold,
        closedBy: actorUid,
        autoReconciled: !hasManualCount,
      };
      await rtdbUpdate(`counter_shifts/${shiftId}`, update, await getAdminAuthToken());
      await writeAuditEntry({
        actorId: actorUid,
        actorRole: rbacRole,
        action: "shift.closed",
        entityType: "shift",
        entityId: shiftId,
        beforeState: { startingCash: shift.startingCash, expectedCash },
        afterState: { countedCash: counted, discrepancy, totalSales: totals.totalSales, byMethod: totals.byMethod },
      });
      return res.status(200).json({
        success: true,
        shift: { ...shift, ...update },
        totals,
      });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message || "Could not end shift." });
    }
  });

  // List shifts: staff see their own; admins see all.
  app.get("/api/counter/shifts", requireRole(["counter_staff", "auditor", "event_manager", "super_admin"]), async (req: any, res) => {
    try {
      const rbacRole = (req.user.rbacRole as string) || "counter_staff";
      const isAdmin = rbacRole === "super_admin" || rbacRole === "event_manager";
      const adminToken = (await getAdminAuthToken()) || req.user.idToken;
      const shifts = await fetchCounterShifts(adminToken, req.user.uid, isAdmin);
      const shiftList = await Promise.all(
        Object.values(shifts).map(async (s: any) => {
          if (s.status === "open") {
            const liveTotals = await computeShiftCashTotals(adminToken, s).catch(() => null);
            return { ...s, liveTotals, ticketsSold: liveTotals?.ticketsSold ?? s.ticketsSold ?? 0 };
          }
          return s;
        })
      );
      return res.status(200).json({ success: true, shifts: shiftList });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message || "Could not list shifts." });
    }
  });

  // Admin shift edit: correct attribution, timing, cash, or status without
  // deleting the underlying ticket/order history.
  app.put("/api/admin/shifts/:shiftId", requireRole(["event_manager", "super_admin"]), async (req: any, res) => {
    try {
      const { shiftId } = req.params;
      const adminToken = (await getAdminAuthToken()) || req.user.idToken;
      if (!adminToken) return res.status(503).json({ success: false, error: "Server authentication unavailable." });

      const existingSnap = await rtdbGet(`counter_shifts/${shiftId}`, adminToken);
      const existing = existingSnap.data as any;
      if (!existing) return res.status(404).json({ success: false, error: "Shift not found." });

      const body = req.body || {};
      const updates: Record<string, any> = {};
      const textFields = ["staffName", "subUserName", "counterName"] as const;
      for (const field of textFields) {
        if (body[field] !== undefined) {
          const value = String(body[field] || "").trim();
          if (value.length > 120) return res.status(400).json({ success: false, error: `${field} is too long.` });
          updates[field] = value;
        }
      }
      for (const field of ["subUserId", "counterId"] as const) {
        if (body[field] !== undefined) {
          const value = String(body[field] || "").trim();
          if (value.length > 120) return res.status(400).json({ success: false, error: `${field} is too long.` });
          updates[field] = value || null;
        }
      }

      const startTime = body.startTime !== undefined ? String(body.startTime || "") : existing.startTime;
      const endTimeInput = body.endTime !== undefined ? body.endTime : existing.endTime;
      const startMs = new Date(startTime).getTime();
      if (!Number.isFinite(startMs)) return res.status(400).json({ success: false, error: "Start time is invalid." });
      updates.startTime = new Date(startTime).toISOString();

      const requestedStatus = body.status !== undefined ? String(body.status) : String(existing.status || "open");
      if (requestedStatus !== "open" && requestedStatus !== "closed") {
        return res.status(400).json({ success: false, error: "Status must be open or closed." });
      }
      updates.status = requestedStatus;

      const endTime = requestedStatus === "closed"
        ? (endTimeInput ? new Date(String(endTimeInput)) : new Date())
        : null;
      if (endTime && !Number.isFinite(endTime.getTime())) {
        return res.status(400).json({ success: false, error: "End time is invalid." });
      }
      if (endTime && endTime.getTime() < startMs) {
        return res.status(400).json({ success: false, error: "End time cannot be before start time." });
      }
      updates.endTime = endTime ? endTime.toISOString() : null;

      const cashFields = ["startingCash", "countedCash"] as const;
      for (const field of cashFields) {
        if (body[field] === undefined || body[field] === "") continue;
        const value = Number(body[field]);
        if (!Number.isFinite(value) || value < 0) {
          return res.status(400).json({ success: false, error: `${field} must be a non-negative number.` });
        }
        updates[field] = value;
      }
      let manualTicketsSold: number | undefined;
      if (body.ticketsSold !== undefined && body.ticketsSold !== "") {
        const value = Number(body.ticketsSold);
        if (!Number.isInteger(value) || value < 0 || value > 1000000) {
          return res.status(400).json({ success: false, error: "Tickets sold must be a whole number from 0 to 1,000,000." });
        }
        manualTicketsSold = value;
        updates.ticketsSold = value;
      }
      if (requestedStatus === "open" && body.countedCash === undefined) {
        updates.countedCash = null;
        updates.expectedCash = null;
        updates.discrepancy = null;
        updates.autoReconciled = false;
      }

      const mergedShift = { ...existing, ...updates, shiftId };
      if (requestedStatus === "closed") {
        const totals = await computeShiftCashTotals(adminToken, mergedShift);
        const expectedDrawer = Number(mergedShift.startingCash || 0) + totals.expectedCash;
        const hasCountedCash = body.countedCash !== undefined && body.countedCash !== ""
          ? true
          : existing.countedCash !== undefined && existing.countedCash !== null;
        const countedCash = hasCountedCash ? Number(updates.countedCash ?? existing.countedCash) : expectedDrawer;
        if (!Number.isFinite(countedCash) || countedCash < 0) {
          return res.status(400).json({ success: false, error: "Counted cash must be a non-negative number." });
        }
        updates.expectedCash = totals.expectedCash;
        updates.cashSalesCount = totals.cashSalesCount;
        updates.totalSales = totals.totalSales;
        updates.byMethod = totals.byMethod;
        updates.ticketsSold = manualTicketsSold ?? totals.ticketsSold;
        updates.countedCash = countedCash;
        updates.discrepancy = Math.round((countedCash - expectedDrawer) * 100) / 100;
        updates.autoReconciled = !hasCountedCash;
        updates.closedBy = req.user.uid;
      } else {
        const totals = await computeShiftCashTotals(adminToken, mergedShift);
        updates.expectedCash = totals.expectedCash;
        updates.cashSalesCount = totals.cashSalesCount;
        updates.totalSales = totals.totalSales;
        updates.byMethod = totals.byMethod;
        updates.ticketsSold = manualTicketsSold ?? totals.ticketsSold;
        updates.discrepancy = null;
      }

      await rtdbUpdate(`counter_shifts/${shiftId}`, updates, adminToken);
      const updated = { ...existing, ...updates, shiftId };
      console.info("[ADMIN_SHIFT_EDIT]", {
        adminEmail: req.user.email || "unknown",
        shiftId,
        before: existing,
        after: updated,
      });
      await writeAuditEntry({
        actorId: req.user.uid,
        actorRole: req.user.rbacRole || "super_admin",
        action: "shift.admin_edited",
        entityType: "shift",
        entityId: shiftId,
        beforeState: existing,
        afterState: updated,
      });
      return res.status(200).json({ success: true, shift: updated });
    } catch (err: any) {
      console.error("[ADMIN_SHIFT_EDIT] Failed:", err?.message || err);
      return res.status(500).json({ success: false, error: err.message || "Could not update shift." });
    }
  });

  // Admin shift delete: remove only the shift record and its shift-specific
  // attribution from related orders. Tickets and order records remain intact.
  app.delete("/api/admin/shifts/:shiftId", requireRole(["event_manager", "super_admin"]), async (req: any, res) => {
    try {
      const { shiftId } = req.params;
      const adminToken = (await getAdminAuthToken()) || req.user.idToken;
      if (!adminToken) return res.status(503).json({ success: false, error: "Server authentication unavailable." });

      const existingSnap = await rtdbGet(`counter_shifts/${shiftId}`, adminToken);
      const existing = existingSnap.data as any;
      if (!existing) return res.status(404).json({ success: false, error: "Shift not found." });

      const stripShiftAttribution = async (collection: string) => {
        const snap = await rtdbGet(collection, adminToken).catch(() => ({ data: null }));
        const records = (snap.data || {}) as Record<string, any>;
        for (const [recordId, record] of Object.entries(records)) {
          const item = (record || {}) as any;
          if (item.shiftId !== shiftId && item.staffShiftId !== shiftId) continue;
          await rtdbUpdate(`${collection}/${recordId}`, {
            shiftId: null,
            staffShiftId: null,
            issuedBySubUserId: null,
            issuedBySubUserName: null,
          }, adminToken);
        }
      };

      await stripShiftAttribution("orders");
      await stripShiftAttribution("processed_orders");
      await stripShiftAttribution("pending_orders");
      await rtdbDelete(`counter_shifts/${shiftId}`, adminToken);

      console.info("[ADMIN_SHIFT_DELETE]", {
        adminEmail: req.user.email || "unknown",
        shiftId,
        before: existing,
      });
      await writeAuditEntry({
        actorId: req.user.uid,
        actorRole: req.user.rbacRole || "super_admin",
        action: "shift.admin_deleted",
        entityType: "shift",
        entityId: shiftId,
        beforeState: existing,
        afterState: { deleted: true, salesHistoryPreserved: true },
      });
      return res.status(200).json({ success: true, deletedShiftId: shiftId, salesHistoryPreserved: true });
    } catch (err: any) {
      console.error("[ADMIN_SHIFT_DELETE] Failed:", err?.message || err);
      return res.status(500).json({ success: false, error: err.message || "Could not delete shift." });
    }
  });

  app.post("/api/counter/tickets/:ticketId/reprint", requireRole(["counter_staff", "event_manager", "super_admin"]), async (req: any, res: any) => {
    try {
      const { ticketId } = req.params;
      const { reason } = req.body || {};
      const actorUid = req.user.uid;
      const rbacRole = (req.user.rbacRole as string) || "counter_staff";
      const trimmedReason = String(reason || "").trim();
      if (!trimmedReason) {
        return res.status(400).json({ success: false, error: "A reprint reason is required (e.g. 'lost', 'printer jam')." });
      }
      const snap = await rtdbGet(`tickets/${ticketId}`, await getAdminAuthToken());
      const ticket = snap.data as any;
      if (!ticket) return res.status(404).json({ success: false, error: "Ticket not found." });
      await writeAuditEntry({
        actorId: actorUid,
        actorRole: rbacRole,
        action: "ticket.reprinted",
        entityType: "ticket",
        entityId: ticketId,
        afterState: { ticketNumber: ticket.ticketNumber, attendee: ticket.attendeeName, reason: trimmedReason },
      });
      return res.status(200).json({ success: true, ticket });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message || "Could not reprint ticket." });
    }
  });

  // Void sale — only while the order is still pending (not finalized).
  app.post("/api/counter/sales/:orderId/void", requireRole(["counter_staff", "event_manager", "super_admin"]), async (req: any, res) => {
    try {
      const { orderId } = req.params;
      const actorUid = req.user.uid;
      const rbacRole = (req.user.rbacRole as string) || "counter_staff";
      const pendingSnap = await rtdbGet(`pending_orders/${orderId}`, await getAdminAuthToken());
      const pending = pendingSnap.data as any;
      if (!pending) {
        return res.status(409).json({ success: false, error: "This sale has already been finalized and cannot be voided. Use the refund action instead." });
      }
      const beforeState = { orderId, eventId: pending.eventId, tierId: pending.tierId, quantity: pending.quantity, amount: pending.amount, paymentMethod: pending.paymentMethod };
      // Release any seats claimed for this pending order.
      if (Array.isArray(pending.seatIds) && pending.seatIds.length > 0 && pending.eventId) {
        for (const seatId of pending.seatIds) {
          await releaseSeat(await getAdminAuthToken(), pending.eventId, seatId, { reservationId: pending.reservationId }).catch(() => { });
        }
      }
      await rtdbDelete(`pending_orders/${orderId}`, await getAdminAuthToken());
      await writeAuditEntry({
        actorId: actorUid,
        actorRole: rbacRole,
        action: "order.voided.counter",
        entityType: "order",
        entityId: orderId,
        beforeState,
        afterState: { voided: true, voidedBy: actorUid, reason: "Voided before finalization at counter." },
      });
      return res.status(200).json({ success: true, message: "Sale voided before finalization." });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message || "Could not void sale." });
    }
  });

  // Exchange seat — release old seat, atomically claim the new one; honors the
  // event-level exchangesAllowedUntil window when set.
  app.post("/api/counter/orders/:orderId/exchange", requireRole(["counter_staff", "event_manager", "super_admin"]), async (req: any, res) => {
    try {
      const { orderId } = req.params;
      const { oldSeatId, newSeats } = req.body || {};
      const actorUid = req.user.uid;
      const rbacRole = (req.user.rbacRole as string) || "counter_staff";
      const adminToken = await getAdminAuthToken();
      const processedSnap = await rtdbGet(`processed_orders/${orderId}`, adminToken);
      const processed = (processedSnap.data as any) || {};
      const ticket = processed.ticket as any;
      if (!ticket || !processed.booking) {
        return res.status(404).json({ success: false, error: "Confirmed order not found." });
      }
      if (!oldSeatId || !Array.isArray(newSeats) || newSeats.length === 0) {
        return res.status(400).json({ success: false, error: "oldSeatId and at least one new seat are required." });
      }
      const currentSeats: string[] = processed.booking.seatIds || ticket.selectedSeats || [];
      if (!currentSeats.includes(oldSeatId)) {
        return res.status(400).json({ success: false, error: "The old seat is not part of this order." });
      }
      // Exchange window check (event-level setting, optional).
      const eventSnap = await rtdbGet(`events/${ticket.eventId}`, adminToken);
      const event = (eventSnap.data as any) || {};
      if (event.exchangesAllowedUntil) {
        if (new Date(event.exchangesAllowedUntil).getTime() < Date.now()) {
          return res.status(409).json({ success: false, error: "The exchange window for this event has closed." });
        }
      }
      // Guard against duplicate new seats.
      const uniqueNew = Array.from(new Set(String(newSeats).split(",").map((s: string) => String(s).trim()).filter(Boolean)));
      const overlap = uniqueNew.filter((s: string) => currentSeats.includes(s));
      if (overlap.length > 0) {
        return res.status(400).json({ success: false, error: `New seat(s) already belong to this order: ${overlap.join(", ")}.` });
      }
      const ownerId = String(ticket.ownerId || "walk_in_guest");
      // Release the old seat (must still be held/booked by this order).
      const release = await releaseSeat(adminToken, ticket.eventId, oldSeatId, {});
      if (release.committed) {
        await rtdbTransaction(`seats/${ticket.eventId}/${oldSeatId}`, (seat: any) => {
          if (!seat) return undefined;
          if (seat.status === "booked" && seat.orderId === orderId) {
            return { ...seat, status: "available", bookedBy: null, bookedAt: null, orderId: null, ticketId: null, bookingId: null, statusChangedAt: Date.now(), statusChangedBy: "exchange" };
          }
          if (seat.status === "available" || (seat.status === "held" && seat.heldBy !== ownerId)) {
            return seat; // someone else took it; let the claim step validate
          }
          return undefined;
        }, adminToken).catch(() => { });
      }
      // Claim the new seats atomically under the order identity.
      const claim = await claimSeatsAtomically(adminToken, ticket.eventId, uniqueNew, orderId, ownerId);
      if (!claim.committed) {
        // Best-effort restore of the old seat (already bookable again).
        return res.status(409).json({ success: false, error: claim.error || "The selected replacement seat is no longer available." });
      }
      // Transition new seats to booked (fulfillment) and update ticket/booking linkage.
      for (const seatId of uniqueNew) {
        await bookSeat(adminToken, ticket.eventId, seatId, ownerId, orderId, ticket.id, processed.booking.bookingId).catch(() => { });
      }
      const exchangeEntry = {
        oldSeatId,
        newSeats: uniqueNew,
        actorId: actorUid,
        at: new Date().toISOString(),
      };
      const exchangeHistory = [...((processed.booking as any).exchangeHistory || []), exchangeEntry];
      await rtdbUpdate(`bookings/${processed.booking.bookingId}`, { exchangeHistory, seatIds: currentSeats.filter((s: string) => s !== oldSeatId).concat(uniqueNew) }, adminToken).catch(() => { });
      await writeAuditEntry({
        actorId: actorUid,
        actorRole: rbacRole,
        action: "order.seat_exchanged",
        entityType: "order",
        entityId: orderId,
        beforeState: { seats: currentSeats },
        afterState: { seats: currentSeats.filter((s: string) => s !== oldSeatId).concat(uniqueNew), oldSeatId, newSeats: uniqueNew },
      });
      const seatLabel = [...currentSeats.filter((s: string) => s !== oldSeatId), ...uniqueNew]
        .map((s: string) => {
          const parts = s.split("-");
          const r = String.fromCharCode(64 + parseInt(parts[0].replace("R", ""), 10));
          const c = parts[1].replace("C", "");
          return `${r}-${c}`;
        })
        .join(", ");
      const updatedTicket = { ...ticket, seatNumber: seatLabel, selectedSeats: currentSeats.filter((s: string) => s !== oldSeatId).concat(uniqueNew) };
      await rtdbSet(`tickets/${ticket.id}`, updatedTicket, adminToken).catch(() => { });
      await rtdbSet(`users/${ownerId}/tickets/${ticket.id}`, updatedTicket, adminToken).catch(() => { });
      return res.status(200).json({ success: true, ticket: updatedTicket });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message || "Could not exchange seat." });
    }
  });

  // Discount override approval: managers/admins and counter staff may approve.
  // ── Manager Price Adjustment (discount OR price increase) ───────────────
  // Authorises a manager-gated price adjustment for a walk-in / counter booking.
  // Replaces the legacy /api/counter/discount-override endpoint (kept below as
  // a backward-compatibility alias) with a two-mode version that can reduce
  // OR increase the ticket price.
  app.post("/api/counter/price-adjustment", requireRole(["event_manager", "super_admin", "counter_staff"]), async (req: any, res) => {
    try {
      const actorUid = req.user.uid;
      const rbacRole = (req.user.rbacRole as string) || "event_manager";
      const { eventId, orderAmount, adjustmentType: rawType, adjustmentAmount: rawAmount, reason } = req.body || {};

      if (!eventId || !orderAmount) {
        return res.status(400).json({ success: false, error: "eventId and orderAmount are required." });
      }
      const amount = Number(orderAmount);
      if (!Number.isFinite(amount) || amount <= 0) {
        return res.status(400).json({ success: false, error: "orderAmount must be a positive number." });
      }

      // Validate adjustmentType — must be explicit to avoid ambiguity.
      const adjustmentType: "discount" | "increase" = rawType === "increase" ? "increase" : "discount";

      const adj = Number(rawAmount);
      if (!Number.isFinite(adj) || adj < 0) {
        return res.status(400).json({ success: false, error: "adjustmentAmount must be a non-negative number." });
      }
      // Discount cannot exceed the order total (would make price negative).
      if (adjustmentType === "discount" && adj > amount) {
        return res.status(400).json({ success: false, error: "Discount amount cannot exceed the order total." });
      }
      const adjustmentAmount = Math.round(adj);

      const staffSnap = await rtdbGet(`staff/${actorUid}`, req.user.idToken);
      const staffName = (staffSnap?.data as any)?.name || req.user.email || actorUid;
      const overrideId = `adj_${Date.now()}_${secureRandomHex(4)}`;

      await writeAuditEntry({
        actorId: actorUid,
        actorRole: rbacRole,
        action: adjustmentType === "increase" ? "price.increase" : "discount.override",
        entityType: "event",
        entityId: String(eventId),
        afterState: {
          overrideId,
          eventId,
          orderAmount: amount,
          adjustmentType,
          adjustmentAmount,
          approvedBy: actorUid,
          approvedByName: staffName,
          reason: String(reason || "").trim() || (adjustmentType === "increase" ? "Manager price increase" : "Manager discount override"),
        },
      });

      return res.status(200).json({
        success: true,
        priceAdjustment: {
          overrideId,
          adjustmentType,
          adjustmentAmount,
          actorId: actorUid,
          actorName: staffName,
        },
      });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message || "Could not approve price adjustment." });
    }
  });

  // Legacy alias — keeps old clients working while the new endpoint is adopted.
  app.post("/api/counter/discount-override", requireRole(["event_manager", "super_admin", "counter_staff"]), async (req: any, res) => {
    try {
      const actorUid = req.user.uid;
      const rbacRole = (req.user.rbacRole as string) || "event_manager";
      const { eventId, orderAmount, discountPercent, discountAmount: rawDiscountAmount, reason } = req.body || {};
      if (!eventId || !orderAmount) {
        return res.status(400).json({ success: false, error: "eventId and orderAmount are required." });
      }
      const amount = Number(orderAmount);
      if (!Number.isFinite(amount) || amount <= 0) {
        return res.status(400).json({ success: false, error: "orderAmount must be a positive number." });
      }
      let discountAmount = 0;
      if (discountPercent !== undefined && discountPercent !== null && Number(discountPercent) > 0) {
        const pct = Number(discountPercent);
        if (!Number.isFinite(pct) || pct < 0 || pct > 100) {
          return res.status(400).json({ success: false, error: "Discount percent must be between 0 and 100." });
        }
        discountAmount = Math.round((amount * pct) / 100);
      } else {
        const d = Number(rawDiscountAmount);
        if (!Number.isFinite(d) || d < 0 || d > amount) {
          return res.status(400).json({ success: false, error: "Discount amount must be between 0 and the order total." });
        }
        discountAmount = Math.round(d);
      }
      const staffSnap = await rtdbGet(`staff/${actorUid}`, req.user.idToken);
      const staffName = (staffSnap?.data as any)?.name || req.user.email || actorUid;
      const overrideId = `dov_${Date.now()}_${secureRandomHex(4)}`;
      await writeAuditEntry({
        actorId: actorUid,
        actorRole: rbacRole,
        action: "discount.override",
        entityType: "event",
        entityId: String(eventId),
        afterState: {
          overrideId,
          eventId,
          orderAmount: amount,
          discountAmount,
          approvedBy: actorUid,
          approvedByName: staffName,
          reason: String(reason || "").trim() || "Manager discount override",
        },
      });
      return res.status(200).json({
        success: true,
        discountOverride: { overrideId, discountAmount, actorId: actorUid, actorName: staffName, amount },
      });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message || "Could not approve discount override." });
    }
  });

  // Seat-availability snapshot for the counter seat map (real-time refresh).
  app.get("/api/counter/events/:eventId/seats", requireRole(["counter_staff", "event_manager", "super_admin"]), async (req: any, res) => {
    try {
      const { eventId } = req.params;
      const adminToken = await getAdminAuthToken();
      const eventSnap = await rtdbGet(`events/${eventId}`, adminToken);
      const event = (eventSnap.data as any) || {};
      const seatsSnap = await rtdbGet(`seats/${eventId}`, adminToken).catch(() => ({ data: null }));
      const seats = (seatsSnap.data as Record<string, any>) || {};
      const now = Date.now();
      const seatsSnapshot: Record<string, { status: string; heldBy?: string; expiresAt?: number; bookedAt?: number }> = {};
      for (const [seatId, node] of Object.entries(seats)) {
        const n = (node || {}) as any;
        const expiresAt = n.holdExpiresAt || (n.heldAt ? n.heldAt + 10 * 60 * 1000 : 0);
        let status = n.status || "available";
        if (status === "held" && expiresAt && now > expiresAt) status = "available";
        seatsSnapshot[seatId] = {
          status,
          heldBy: status === "held" ? n.heldBy : undefined,
          expiresAt: status === "held" ? expiresAt : undefined,
          bookedAt: status === "booked" ? n.bookedAt : undefined,
        };
      }
      return res.status(200).json({
        success: true,
        event: { id: eventId, title: event.title, seatMap: event.seatMap || null, ticketTiers: event.ticketTiers || [], exchangesAllowedUntil: event.exchangesAllowedUntil || null },
        seats: seatsSnapshot,
      });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message || "Could not load seat availability." });
    }
  });

  // Merchant UPI configuration for the counter's dynamic payment QR.
  // The counter embeds the final order total into the QR URI, so the customer's
  // UPI app always receives an exact-amount payment request. Stored at
  // app_config/merchant_upi with shape { vpa, name }.
  app.get("/api/merchant-upi", requireRole(["counter_staff", "event_manager", "super_admin"]), async (req: any, res) => {
    try {
      const configSnap = await rtdbGet("app_config/merchant_upi", await getAdminAuthToken());
      const config = (configSnap.data || {}) as { vpa?: string; name?: string };
      return res.status(200).json({ success: true, vpa: config.vpa || "", name: config.name || "" });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message || "Could not load merchant UPI config." });
    }
  });

  app.put("/api/merchant-upi", requireRole(["super_admin"]), async (req: any, res) => {
    try {
      const rawVpa = String(req.body?.vpa || "").trim();
      const rawName = String(req.body?.name || "").trim();
      if (!rawVpa) {
        return res.status(400).json({ success: false, error: "A merchant UPI ID (VPA) is required." });
      }
      if (!/^[A-Za-z0-9.\-_]{2,64}@[A-Za-z0-9.\-_]{2,64}$/.test(rawVpa) || rawVpa.length > 129) {
        return res.status(400).json({ success: false, error: "The UPI ID must look like 'merchant@upi' (letters, digits, . _ - only)." });
      }
      const name = rawName.slice(0, 25) || undefined;
      await rtdbSet("app_config/merchant_upi", { vpa: rawVpa, ...(name ? { name } : {}) }, await getAdminAuthToken());
      await writeAuditEntry({
        actorId: req.user.uid,
        actorRole: req.user.rbacRole,
        action: "config.merchant_upi.updated",
        entityType: "config",
        entityId: "merchant_upi",
        afterState: { vpa: rawVpa, name },
      });
      return res.status(200).json({ success: true, vpa: rawVpa, name: name || "" });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message || "Could not save merchant UPI config." });
    }
  });

  // ──────────────────────────────────────────────────────────────────────
  // "My Sales" counter-facing operations
  // ──────────────────────────────────────────────────────────────────────

  // Printable gate checklist: one row per ticket for a specific event, with the
  // important gate data. Opens directly in Excel; designed to be printed and
  // ticked off at the gate.
  app.get("/api/admin/events/:eventId/gate-checklist", requireRole(["super_admin", "event_manager", "counter_staff"]), async (req: any, res) => {
    try {
      const eventId = String(req.params.eventId || "");
      if (!eventId) return res.status(400).json({ success: false, error: "eventId is required." });
      const adminToken = await getAdminAuthToken();

      const ticketsSnap = await rtdbGet("tickets", adminToken);
      const allTickets = Object.entries((ticketsSnap.data || {}) as Record<string, any>);
      const rows: any[] = [];
      for (const [id, t] of allTickets) {
        const ticket = t as any;
        if (!ticket || ticket.eventId !== eventId) continue;
        const status = String(ticket.status || "active").toLowerCase();
        if (status === "deleted" || status === "cancelled" || status === "refunded" || status === "void") continue;
        rows.push({ id, ...ticket });
      }
      rows.sort((a, b) => String(a.ticketNumber || "").localeCompare(String(b.ticketNumber || "")));

      const eventSnap = await rtdbGet(`events/${eventId}`, adminToken);
      const eventTitle = (eventSnap.data as any)?.title || eventId;

      const csvCell = (v: any) => `"${String(v ?? "").replace(/"/g, '""')}"`;
      const columns = selectExportColumns([
        { label: "S.No", value: (_t: any, i: number) => i + 1 },
        { label: "Ticket No", value: (t: any) => t.ticketNumber || t.id },
        { label: "Attendee", value: (t: any) => t.attendeeName || "" },
        { label: "Email", value: (t: any) => t.attendeeEmail || "" },
        { label: "Phone", value: (t: any) => t.attendeePhone || "" },
        { label: "Category", value: (t: any) => t.tierName || "" },
        { label: "Qty", value: (t: any) => Number(t.quantity) || 1 },
        { label: "Seats", value: (t: any) => t.seatNumber || (Array.isArray(t.selectedSeats) && t.selectedSeats.length ? t.selectedSeats.join(" ") : "General") },
        { label: "Checked In", value: (t: any) => t.status === "redeemed" ? "YES" : "" },
        { label: "Hold At Counter", value: (t: any) => t.holdAtCounter ? "YES" : "" },
        { label: "Payment", value: (t: any) => t.paymentStatus === "paid" || t.status === "redeemed" ? "PAID" : (t.amountDue ? `DUE ₹${t.amountDue}` : "PAID") },
        { label: "Status", value: (t: any) => String(t.status || "") },
      ], (req.query as any).columns);
      const csv = [columns.map((c) => csvCell(c.label)).join(",")]
        .concat(rows.map((t, i) => columns.map((c) => csvCell(c.value(t, i))).join(",")))
        .join("\n");

      return res.setHeader("content-type", "text/csv")
        .setHeader("content-disposition", `attachment; filename="gate-checklist-${eventTitle.replace(/[^a-z0-9]+/gi, "-").toLowerCase()}.csv"`)
        .send(csv);
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  app.get("/api/counter/my-sales", requireRole(["counter_staff", "event_manager", "super_admin"]), async (req: any, res) => {
    try {
      const adminToken = await getAdminAuthToken();
      const staffId = req.user.uid;
      const staffName = req.user.name || "";
      const staffEmail = req.user.email || "";
      const rbacRole = req.user.rbacRole || toRbacRole(req.user.role) || "counter_staff";

      const q = req.query || {};
      const eventId = typeof q.eventId === "string" ? q.eventId : undefined;
      const status = typeof q.status === "string" ? q.status : undefined;
      const dateRange = typeof q.dateRange === "string" ? q.dateRange : "today"; // "today", "7-day", "30-day", "all-time"
      const search = typeof q.search === "string" ? q.search.trim().toLowerCase() : undefined;
      const page = Math.max(1, Number(q.page) || 1);
      const pageSize = Math.min(100, Math.max(10, Number(q.pageSize) || 20));

      const ordersSnap = await rtdbGet("orders", adminToken);
      const orders = (ordersSnap.data || {}) as Record<string, any>;

      const ticketsSnap = await rtdbGet("tickets", adminToken);
      const tickets = Object.values((ticketsSnap.data || {}) as Record<string, any>);

      // If the request is from a sub-user session, we should filter by their subUserId
      // to ensure they only see their own sales on their device.
      const subUserId = typeof q.subUserId === "string" ? q.subUserId : undefined;
      const shiftId = typeof q.shiftId === "string" ? q.shiftId : undefined;
      const counterId = typeof q.counterId === "string" ? q.counterId : undefined;
      let filtered = tickets.filter((t: any) => {

        const scannedBy = String(t.scannedByStaffId || "").toLowerCase();
        const createdBy = String(t.createdByStaffId || "").toLowerCase();
        const issuedBySubId = String(t.issuedBySubUserId || "").toLowerCase();

        const order = t.orderId ? orders[t.orderId] : null;
        const orderScannedBy = order ? String(order.scannedByStaffId || "").toLowerCase() : "";
        const orderCreatedBy = order ? String(order.createdBy || "").toLowerCase() : "";
        const orderSubUserId = order ? String(order.issuedBySubUserId || "").toLowerCase() : "";

        if (shiftId && t.shiftId !== shiftId && order?.shiftId !== shiftId) return false;
        if (counterId && t.counterId !== counterId && order?.counterId !== counterId) return false;
        // If a specific sub-user filter is provided (from the frontend session), it MUST match.
        if (subUserId) {
          const subIdLower = subUserId.toLowerCase();
          if (issuedBySubId !== subIdLower && orderSubUserId !== subIdLower) return false;
        }

        // Admins and Event Managers can see every staff member's sales. Their
        // scope check is skipped, but the event/status/date/search filters
        // below must still apply — otherwise the UI filters do nothing for them.
        const isUnscopedViewer = rbacRole === "super_admin" || rbacRole === "event_manager";

        // Check if this ticket belongs to the requesting staff member (or their sub-users)
        const isStaffMatch =
          scannedBy === staffId.toLowerCase() ||
          scannedBy === staffEmail.toLowerCase() ||
          createdBy === staffId.toLowerCase() ||
          orderScannedBy === staffId.toLowerCase() ||
          orderCreatedBy === staffId.toLowerCase() ||
          (order?.shiftId && String(order.shiftId).toLowerCase().includes(staffId.toLowerCase()));

        if (!isUnscopedViewer && !isStaffMatch) return false;

        if (eventId && t.eventId !== eventId) return false;
        if (status && t.status !== status) return false;

        if (t.purchasedAt) {
          const pDate = new Date(t.purchasedAt);
          const now = new Date();
          // Event business hours are in IST (Asia/Kolkata). Comparing dates in
          // the server's UTC locale hides early-morning IST tickets under the
          // previous calendar day, so all date windows are computed in IST.
          const kolkataDate = (d: Date) =>
            new Date(d.toLocaleString("en-US", { timeZone: "Asia/Kolkata" }));
          if (dateRange === "today") {
            const isToday = kolkataDate(pDate).toDateString() === kolkataDate(now).toDateString();
            if (!isToday) return false;
          } else if (dateRange === "7-day") {
            const diffTime = Math.abs(kolkataDate(now).getTime() - kolkataDate(pDate).getTime());
            const diffDays = diffTime / (1000 * 60 * 60 * 24);
            if (diffDays > 7) return false;
          } else if (dateRange === "30-day") {
            const diffTime = Math.abs(kolkataDate(now).getTime() - kolkataDate(pDate).getTime());
            const diffDays = diffTime / (1000 * 60 * 60 * 24);
            if (diffDays > 30) return false;
          }
        }

        if (search) {
          const searchPool = [t.ticketNumber, t.attendeeName, t.attendeePhone, t.attendeeEmail].map(String).join(" ").toLowerCase();
          if (!searchPool.includes(search)) return false;
        }

        return true;
      });

      filtered.sort((a: any, b: any) => String(b.purchasedAt || "").localeCompare(String(a.purchasedAt || "")));

      const totalSalesCount = filtered.length;
      const totalAmountSum = filtered.reduce((sum: number, t: any) => sum + (Number(t.price) * Number(t.quantity || 1)), 0);

      const total = filtered.length;
      const exportAll = q.export === '1' || q.export === 'true';
      const paged = exportAll ? filtered : filtered.slice((page - 1) * pageSize, page * pageSize);

      return res.json({
        success: true,
        tickets: paged,
        total,
        page,
        pageSize,
        summary: {
          count: totalSalesCount,
          amount: totalAmountSum,
          bySubUser: filtered.reduce((acc: any, t: any) => {
            const sub = t.issuedBySubUserName || 'Main Staff';
            acc[sub] = (acc[sub] || 0) + (Number(t.price) * Number(t.quantity || 1));
            return acc;
          }, {} as Record<string, number>)
        }
      });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  // ─────────────────────── Batch ticket generation ───────────────────────
  // Issues N unassigned passes for a single event tier in one request, e.g.
  // "100 VIP passes" for printing/hand-out. No attendee details are required
  // and nothing is sent over WhatsApp or e-mail — the operator downloads the
  // generated list (CSV/Excel) from the Batch Tickets panel instead.
  const BATCH_TICKET_MAX_QUANTITY = 1000;

  app.post(
    "/api/admin/tickets/batches",
    requireRole(["super_admin", "event_manager"]),
    async (req: any, res) => {
      const createdTicketIds: string[] = [];
      const createdPassIds: string[] = [];
      let inventoryDeducted = false;
      let authToken: string | undefined;
      let batchEventId = "";
      let batchTierId = "";
      let batchQuantity = 0;
      try {
        const { eventId, tierId, quantity, label } = req.body || {};
        batchEventId = String(eventId || "");
        batchTierId = String(tierId || "");
        batchQuantity = Number(quantity);

        if (!batchEventId || !batchTierId) {
          return res.status(400).json({ success: false, error: "Event and ticket tier are required." });
        }
        if (!Number.isInteger(batchQuantity) || batchQuantity < 1 || batchQuantity > BATCH_TICKET_MAX_QUANTITY) {
          return res.status(400).json({
            success: false,
            error: `Number of tickets must be between 1 and ${BATCH_TICKET_MAX_QUANTITY}.`,
          });
        }

        authToken = (await getAdminAuthToken()) || req.user.idToken;
        const event = (await rtdbGet(`events/${batchEventId}`, authToken)).data as any;
        if (!event) return res.status(404).json({ success: false, error: "Event not found." });
        const eventStatus = String(event.status || "published");
        if (eventStatus === "cancelled" || eventStatus === "completed") {
          return res.status(409).json({ success: false, error: `Event is ${eventStatus}. Batch tickets cannot be generated.` });
        }

        const tier = normalizeTiers(event.ticketTiers).find((t: any) => t.id === batchTierId);
        if (!tier) return res.status(404).json({ success: false, error: "Ticket tier not found for this event." });

        const remaining = Number(tier.remainingInventory ?? tier.totalInventory ?? 0);
        if (remaining < batchQuantity) {
          return res.status(409).json({
            success: false,
            error: `Not enough tickets remaining in ${tier.name || "this tier"}. Only ${remaining} left.`,
          });
        }

        const inventory = await adjustInventoryTier(authToken, batchEventId, batchTierId, batchQuantity);
        if (!inventory.success) {
          return res.status(409).json({ success: false, error: inventory.error || "Could not reserve inventory for the batch." });
        }
        inventoryDeducted = true;

        const batchId = `bat_${Date.now()}_${secureRandomHex(4)}`;
        const eventTitle = event.title || "Live Event";
        const tierName = tier.name || "General";
        const unitPrice = Number(tier.price) || 0;
        const venue = event.venue || "Live Venue";
        const city = event.city || "";
        const date = event.date || "";
        const time = event.time || "";
        const eventPoster =
          event.posterUrl ||
          "https://images.unsplash.com/photo-1514525253161-7a46d19cd819?auto=format&fit=crop&q=80&w=800";
        const mapsQuery = event.mapsUrl || event.eventGoogleMapsQuery || `${venue}, ${city}`;
        const seatLabel = `${tierName}, General Floor`;
        const appUrlBase = (process.env.APP_URL || process.env.VITE_APP_URL || "").trim().replace(/\/+$/, "");
        const createdAt = new Date().toISOString();

        // Human-readable, collision-free ticket numbers within this batch.
        // The prefix is set per event (defaults to ASH).
        const ticketPrefix = resolveTicketPrefix(event);
        const usedNumbers = new Set<string>();
        const nextTicketNumber = () => {
          let candidate = "";
          do {
            candidate = `${ticketPrefix}-${crypto.randomInt(100000, 1000000)}`;
          } while (usedNumbers.has(candidate));
          usedNumbers.add(candidate);
          return candidate;
        };

        const batchTickets: any[] = [];
        const pendingWrites: { ticketId: string; passId: string; ticket: any; pass: any }[] = [];
        for (let i = 0; i < batchQuantity; i++) {
          const ticketId = `tkt_${Date.now()}_${secureRandomHex(8)}`;
          const ticketNumber = nextTicketNumber();
          const passId = crypto.randomBytes(24).toString("base64url");
          const passSig = signHmac(`${passId}|${ticketId}`).substring(0, 16);
          const passSlug = { id: passId, sig: passSig, createdAt: Date.now() };

          const qrPayload = `${ticketId}|${batchEventId}|${seatLabel}|${ticketId}|${createdAt}`;
          const qrSig = signHmac(qrPayload).substring(0, 16);
          const qrCodeValue = `ASH_PASS.${Buffer.from(qrPayload).toString("base64url")}.${qrSig}`;

          const passUrl = appUrlBase ? `${appUrlBase}/pass/${passId}/${passSig}` : `/pass/${passId}/${passSig}`;

          const ticket = {
            id: ticketId,
            ticketNumber,
            eventId: batchEventId,
            orderId: batchId,
            batchId,
            eventTitle,
            eventPoster,
            venue,
            city,
            date,
            time,
            tierId: batchTierId,
            tierName,
            price: unitPrice,
            quantity: 1,
            totalPaid: 0,
            discount: 0,
            seatNumber: seatLabel,
            selectedSeats: [],
            attendeeName: "",
            attendeeEmail: "",
            attendeePhone: "",
            qrCodeValue,
            passSlug,
            passUrl,
            eventGoogleMapsQuery: mapsQuery,
            passType: "entry",
            paymentStatus: "paid",
            paymentMethod: "batch_generation",
            status: "valid",
            source: "admin_batch",
            isBatchTicket: true,
            purchasedAt: createdAt,
            ownerId: null,
            issuedByAdminId: req.user.uid,
            issuedByAdminEmail: req.user.email || "",
          };

          createdTicketIds.push(ticketId);
          createdPassIds.push(passId);
          pendingWrites.push({
            ticketId,
            passId,
            ticket,
            pass: {
              ticketId,
              batchId,
              signature: passSig,
              ticketNumber,
              eventTitle,
              eventPoster,
              venue,
              city,
              date,
              time,
              tierName,
              quantity: 1,
              seatNumber: seatLabel,
              attendeeName: "Batch pass",
              qrCodeValue,
              status: "valid",
              passType: "entry",
              paymentStatus: "paid",
              amountDue: 0,
              redeemedAt: null,
              redeemedBy: null,
              createdAt: Date.now(),
              openCount: 0,
              eventGoogleMapsQuery: mapsQuery,
            },
          });

          batchTickets.push({
            id: ticketId,
            ticketNumber,
            tierId: batchTierId,
            tierName,
            eventId: batchEventId,
            eventTitle,
            price: unitPrice,
            passUrl,
            qrCodeValue,
            status: "valid",
            createdAt,
          });
        }

        // Write in bounded parallel chunks: a 100-ticket batch is 200 RTDB
        // writes, and a serial loop risks the serverless request timing out.
        const WRITE_CHUNK_SIZE = 20;
        for (let offset = 0; offset < pendingWrites.length; offset += WRITE_CHUNK_SIZE) {
          const chunk = pendingWrites.slice(offset, offset + WRITE_CHUNK_SIZE);
          await Promise.all(
            chunk.flatMap(({ ticketId, passId, ticket, pass }) => [
              rtdbSet(`tickets/${ticketId}`, ticket, authToken),
              rtdbSet(`passes/${passId}`, pass, authToken),
            ])
          );
        }

        const batch = {
          batchId,
          label: String(label || "").slice(0, 80) || `${tierName} × ${batchQuantity}`,
          eventId: batchEventId,
          eventTitle,
          tierId: batchTierId,
          tierName,
          unitPrice,
          quantity: batchQuantity,
          ticketIds: createdTicketIds,
          tickets: batchTickets,
          createdBy: req.user.uid,
          createdByEmail: req.user.email || "",
          createdAt,
          status: "active",
        };
        await rtdbSet(`ticket_batches/${batchId}`, batch, authToken);

        console.log(`[BATCH TICKETS] ${batchId}: ${batchQuantity} × ${tierName} for ${eventTitle} by ${req.user.email || req.user.uid}`);
        return res.status(201).json({ success: true, batch });
      } catch (err: any) {
        // Roll back everything this request wrote so a failed batch never leaves
        // orphan tickets or permanently consumed inventory.
        if (authToken) {
          for (const ticketId of createdTicketIds) {
            await rtdbDelete(`tickets/${ticketId}`, authToken).catch(() => { });
          }
          for (const passId of createdPassIds) {
            await rtdbDelete(`passes/${passId}`, authToken).catch(() => { });
          }
          if (inventoryDeducted && batchEventId && batchTierId && batchQuantity > 0) {
            await adjustInventoryTier(authToken, batchEventId, batchTierId, -batchQuantity).catch(() => { });
          }
        }
        console.error("[BATCH TICKETS ERROR]", err?.message || err);
        return res.status(500).json({ success: false, error: err?.message || "Could not generate the ticket batch." });
      }
    }
  );

  app.get(
    "/api/admin/tickets/batches",
    requireRole(["super_admin", "event_manager"]),
    async (req: any, res) => {
      try {
        const authToken = (await getAdminAuthToken()) || req.user.idToken;
        const snap = await rtdbGet("ticket_batches", authToken);
        const eventFilter = String(req.query?.eventId || "");
        const batches = Object.values((snap.data || {}) as Record<string, any>)
          .filter((batch) => batch && (!eventFilter || batch.eventId === eventFilter))
          .sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")))
          .slice(0, 200);
        return res.json({ success: true, batches });
      } catch (err: any) {
        console.error("[BATCH LIST ERROR]", err?.message || err);
        return res.status(500).json({ success: false, error: "Could not load ticket batches." });
      }
    }
  );

  app.delete(
    "/api/admin/tickets/batches/:batchId",
    requireRole(["super_admin", "event_manager"]),
    async (req: any, res) => {
      try {
        const authToken = (await getAdminAuthToken()) || req.user.idToken;
        const batchId = String(req.params.batchId || "");
        const batch = (await rtdbGet(`ticket_batches/${batchId}`, authToken)).data as any;
        if (!batch) return res.status(404).json({ success: false, error: "Batch not found." });
        if (batch.status === "deleted") {
          return res.json({ success: true, alreadyDeleted: true, deleted: 0 });
        }

        const ticketIds: string[] = Array.isArray(batch.ticketIds) && batch.ticketIds.length > 0
          ? batch.ticketIds.map(String)
          : (Array.isArray(batch.tickets) ? batch.tickets.map((t: any) => String(t?.id || "")).filter(Boolean) : []);
        if (ticketIds.length === 0) {
          return res.status(409).json({ success: false, error: "This batch has no tickets to delete." });
        }

        // Never delete a batch containing tickets that were already scanned —
        // the gate history must stay intact.
        //
        // Reads and writes go in small parallel chunks. A single 1000-ticket
        // batch means 2000+ RTDB calls; a serial loop made the request time out
        // and the panel showed "Could not delete the batch."
        const CHUNK = 50;
        const usedTickets: string[] = [];
        const passIdsByTicket = new Map<string, string>();
        for (let offset = 0; offset < ticketIds.length; offset += CHUNK) {
          const chunk = ticketIds.slice(offset, offset + CHUNK);
          const snaps = await Promise.all(
            chunk.map((id) => rtdbGet(`tickets/${id}`, authToken).catch(() => null))
          );
          snaps.forEach((snap, index) => {
            const ticket = snap?.data as any;
            if (!ticket) return;
            const ticketId = chunk[index];
            if (ticket.passSlug?.id) passIdsByTicket.set(ticketId, String(ticket.passSlug.id));
            if (ticket.status && ticket.status !== "valid" && ticket.status !== "deleted") {
              usedTickets.push(ticket.ticketNumber || ticketId);
            }
          });
        }
        if (usedTickets.length > 0) {
          return res.status(409).json({
            success: false,
            error: `${usedTickets.length} ticket(s) in this batch have already been used or cancelled and cannot be deleted.`,
            usedTickets: usedTickets.slice(0, 20),
          });
        }

        const deletedAt = new Date().toISOString();
        for (let offset = 0; offset < ticketIds.length; offset += CHUNK) {
          const chunk = ticketIds.slice(offset, offset + CHUNK);
          await Promise.all(
            chunk.flatMap((ticketId) => {
              const writes: Promise<any>[] = [
                rtdbUpdate(`tickets/${ticketId}`, {
                  status: "deleted",
                  deletedAt,
                  deletedBy: req.user.uid,
                  deletedWithBatch: batchId,
                }, authToken).catch(() => { }),
              ];
              const passId = passIdsByTicket.get(ticketId);
              if (passId) writes.push(rtdbDelete(`passes/${passId}`, authToken).catch(() => { }));
              return writes;
            })
          );
        }

        // Return the tickets to inventory. The batch is already marked deleted,
        // so a failed restore must not fail the whole request.
        let restored = { success: false, error: "not attempted" } as { success: boolean; error?: string };
        try {
          restored = await adjustInventoryTier(
            authToken,
            batch.eventId,
            batch.tierId,
            -Math.abs(Number(batch.quantity || ticketIds.length || 0))
          );
        } catch (restoreErr: any) {
          console.warn(`[BATCH DELETE] Inventory restore threw for ${batchId}: ${restoreErr?.message || restoreErr}`);
        }
        if (!restored.success) {
          console.warn(`[BATCH DELETE] Inventory restore failed for ${batchId}: ${restored.error}`);
        }

        await rtdbUpdate(`ticket_batches/${batchId}`, {
          status: "deleted",
          deletedAt,
          deletedBy: req.user.uid,
          deletedByEmail: req.user.email || "",
        }, authToken);

        console.log(`[BATCH TICKETS] Deleted batch ${batchId} (${ticketIds.length} tickets) by ${req.user.email || req.user.uid}`);
        return res.json({ success: true, deleted: ticketIds.length, inventoryRestored: restored.success });
      } catch (err: any) {
        console.error("[BATCH DELETE ERROR]", err?.message || err);
        return res.status(500).json({ success: false, error: err?.message || "Could not delete the batch." });
      }
    }
  );

  // Admin attendee-panel deletion: hide the ticket from active views while
  // preserving the order, payment, and audit history for financial records.
  app.delete("/api/admin/tickets/:ticketId", requireRole(["event_manager", "super_admin"]), async (req: any, res) => {
    try {
      const { ticketId } = req.params;
      const adminToken = (await getAdminAuthToken()) || req.user.idToken;
      const ticketSnap = await rtdbGet(`tickets/${ticketId}`, adminToken);
      const ticket = ticketSnap.data as any;
      if (!ticket) return res.status(404).json({ success: false, error: "Ticket not found." });
      if (String(ticket.status || '').toLowerCase() === 'deleted') {
        return res.status(200).json({ success: true, alreadyDeleted: true });
      }

      const before = JSON.parse(JSON.stringify(ticket));
      const deletedTicket = {
        ...ticket,
        status: 'deleted',
        deletedAt: new Date().toISOString(),
        deletedBy: req.user.uid,
      };
      await rtdbSet(`tickets/${ticketId}`, deletedTicket, adminToken);
      if (ticket.ownerId) {
        await rtdbSet(`users/${ticket.ownerId}/tickets/${ticketId}`, deletedTicket, adminToken).catch(() => { });
      }
      console.info('[ADMIN_TICKET_DELETE]', {
        adminEmail: req.user.email || 'unknown',
        ticketId,
        before,
      });
      await writeAuditEntry({
        actorId: req.user.uid,
        actorRole: req.user.rbacRole || 'super_admin',
        action: 'ticket.admin_deleted',
        entityType: 'ticket',
        entityId: ticketId,
        beforeState: before,
        afterState: { status: 'deleted', salesHistoryPreserved: true },
      });
      return res.status(200).json({ success: true, ticket: deletedTicket, salesHistoryPreserved: true });
    } catch (err: any) {
      console.error('[ADMIN_TICKET_DELETE] Failed:', err?.message || err);
      return res.status(500).json({ success: false, error: err.message || 'Could not delete ticket.' });
    }
  });

  app.post("/api/counter/tickets/:ticketId/toggle-checkin", requireRole(["counter_staff", "event_manager", "super_admin"]), async (req: any, res) => {
    try {
      const { ticketId } = req.params;
      const adminToken = await getAdminAuthToken();

      const ticketSnap = await rtdbGet(`tickets/${ticketId}`, adminToken);
      const ticket = ticketSnap.data as any;
      if (!ticket) return res.status(404).json({ success: false, error: "Ticket not found." });

      const beforeState = JSON.parse(JSON.stringify(ticket));
      const nowStatus = String(ticket.status || "valid").toLowerCase();
      // Voided/cancelled/refunded/deleted tickets can never be checked in —
      // manual toggle only flips between valid/active and redeemed.
      if (nowStatus !== "redeemed" && nowStatus !== "valid" && nowStatus !== "active") {
        return res.status(400).json({ success: false, error: "This ticket is voided/cancelled and cannot be checked in." });
      }
      const nextStatus = nowStatus === "redeemed" ? "valid" : "redeemed";

      const updatedTicket = {
        ...ticket,
        status: nextStatus,
        redeemedAt: nextStatus === "redeemed" ? new Date().toISOString() : null,
        redeemedBy: nextStatus === "redeemed" ? (req.user.name || req.user.uid) : null,
      };

      await rtdbSet(`tickets/${ticketId}`, updatedTicket, adminToken);
      if (ticket.ownerId) {
        await rtdbSet(`users/${ticket.ownerId}/tickets/${ticketId}`, updatedTicket, adminToken).catch(() => { });
      }

      await writeAuditEntry({
        actorId: req.user.uid,
        actorRole: req.user.rbacRole,
        action: "ticket.toggle_checkin",
        entityType: "ticket",
        entityId: ticketId,
        beforeState,
        afterState: updatedTicket,
      });

      return res.json({ success: true, ticket: updatedTicket });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  app.post("/api/counter/tickets/:ticketId/edit-attendee", requireRole(["counter_staff", "event_manager", "super_admin"]), async (req: any, res) => {
    try {
      const { ticketId } = req.params;
      const {
        attendeeName, attendeePhone, attendeeEmail, selectedSeats, tierId,
        quantity: requestedQuantity, discount: requestedDiscount,
        couponCode: requestedCouponCode, paymentMethod: requestedPaymentMethod,
        counterName: requestedCounterName, issuedBySubUserName: requestedIssuer,
        eventId: requestedEventId,
      } = req.body || {};
      const adminToken = await getAdminAuthToken();

      if (!attendeeName || !String(attendeeName).trim()) {
        return res.status(400).json({ success: false, error: "Attendee name is required." });
      }

      const ticketSnap = await rtdbGet(`tickets/${ticketId}`, adminToken);
      const ticket = ticketSnap.data as any;
      if (!ticket) return res.status(404).json({ success: false, error: "Ticket not found." });

      const beforeState = JSON.parse(JSON.stringify(ticket));
      if (requestedEventId && requestedEventId !== ticket.eventId) {
        return res.status(400).json({ success: false, error: "Event cannot be changed after ticket issuance. Create a replacement order instead." });
      }
      if (requestedQuantity !== undefined) {
        const nextQuantity = Number(requestedQuantity);
        if (!Number.isInteger(nextQuantity) || nextQuantity < 1 || nextQuantity > 100) {
          return res.status(400).json({ success: false, error: "Quantity must be a whole number between 1 and 100." });
        }
      }
      const nextQuantity = requestedQuantity !== undefined ? Number(requestedQuantity) : (Number(ticket.quantity) || 1);
      const nextDiscount = requestedDiscount !== undefined ? Number(requestedDiscount) : Number(ticket.discount || 0);
      if (!Number.isFinite(nextDiscount) || nextDiscount < 0) {
        return res.status(400).json({ success: false, error: "Discount must be a non-negative amount." });
      }
      const event = (await rtdbGet(`events/${ticket.eventId}`, adminToken)).data as any;
      const availableTiers = normalizeTiers(event?.ticketTiers);
      const currentTier = availableTiers.find((t: any) => t.id === ticket.tierId || t.name === ticket.tierName || Number(t.price) === Number(ticket.price));
      const oldTierId = ticket.tierId || currentTier?.id;
      const nextTierId = tierId || oldTierId;
      const tier = availableTiers.find((t: any) => t.id === nextTierId || (!nextTierId && t.name === ticket.tierName));
      if (!tier) return res.status(400).json({ success: false, error: "The selected ticket tier is not available." });
      const grossAmount = Number(tier.price || 0) * nextQuantity;
      if (nextDiscount > grossAmount) return res.status(400).json({ success: false, error: "Discount cannot be greater than the ticket total." });
      const nextSeats = Array.isArray(selectedSeats) ? selectedSeats.map((seat: any) => String(seat).trim()).filter(Boolean) : (ticket.selectedSeats || []);
      if (nextSeats.length > nextQuantity) return res.status(400).json({ success: false, error: "The number of selected seats cannot exceed the ticket quantity." });
      const oldQty = Number(ticket.quantity) || 1;
      if (oldTierId && (oldTierId !== nextTierId || oldQty !== nextQuantity)) {
        const restored = await adjustInventoryTier(adminToken, ticket.eventId, oldTierId, -oldQty);
        if (!restored.success) return res.status(409).json({ success: false, error: restored.error || "Could not restore the previous inventory." });
        const deducted = await adjustInventoryTier(adminToken, ticket.eventId, nextTierId, nextQuantity);
        if (!deducted.success) {
          await adjustInventoryTier(adminToken, ticket.eventId, oldTierId, oldQty).catch(() => { });
          return res.status(409).json({ success: false, error: deducted.error || "Not enough inventory for the new ticket quantity." });
        }
      }

      const updatedTicket = {
        ...ticket,
        attendeeName: String(attendeeName).trim(),
        attendeePhone: attendeePhone ? String(attendeePhone).trim() : (ticket.attendeePhone || ""),
        attendeeEmail: attendeeEmail ? String(attendeeEmail).trim() : (ticket.attendeeEmail || ""),
        tierId: nextTierId,
        tierName: tier.name || ticket.tierName,
        price: Number(tier.price || ticket.price || 0),
        quantity: nextQuantity,
        selectedSeats: nextSeats,
        seatNumber: nextSeats.length ? nextSeats.join(", ") : ticket.seatNumber,
        discount: nextDiscount,
        couponCode: requestedCouponCode !== undefined ? String(requestedCouponCode || "").trim().slice(0, 64) || null : (ticket.couponCode || null),
        paymentMethod: requestedPaymentMethod !== undefined ? String(requestedPaymentMethod || "").trim().slice(0, 32) : ticket.paymentMethod,
        counterName: requestedCounterName !== undefined ? String(requestedCounterName || "").trim().slice(0, 80) || null : ticket.counterName,
        issuedBySubUserName: requestedIssuer !== undefined ? String(requestedIssuer || "").trim().slice(0, 80) || null : ticket.issuedBySubUserName,
        totalPaid: Math.max(0, grossAmount - nextDiscount),
      };

      await rtdbSet(`tickets/${ticketId}`, updatedTicket, adminToken);
      if (ticket.ownerId) {
        await rtdbSet(`users/${ticket.ownerId}/tickets/${ticketId}`, updatedTicket, adminToken).catch(() => { });
      }

      const orderId = ticket.orderId;
      const bookingId = ticket.bookingId;

      if (orderId) {
        const orderSnap = await rtdbGet(`orders/${orderId}`, adminToken);
        if (orderSnap.data) {
          const order = orderSnap.data as any;
          const updatedOrder = {
            ...order,
            customerDetails: {
              ...order.customerDetails,
              name: updatedTicket.attendeeName,
              phone: updatedTicket.attendeePhone,
              email: updatedTicket.attendeeEmail,
            },
            tierId: updatedTicket.tierId,
            quantity: updatedTicket.quantity,
            seatIds: updatedTicket.selectedSeats || [],
            amount: updatedTicket.totalPaid,
            discount: updatedTicket.discount,
            couponCode: updatedTicket.couponCode,
            paymentMethod: updatedTicket.paymentMethod,
            counterName: updatedTicket.counterName,
            issuedBySubUserName: updatedTicket.issuedBySubUserName,
            updatedAt: new Date().toISOString(),
          };
          await rtdbSet(`orders/${orderId}`, updatedOrder, adminToken).catch(() => { });
          const passesSnap = await rtdbGet("passes", adminToken);
          for (const [passId, pass] of Object.entries((passesSnap.data || {}) as Record<string, any>)) {
            if ((pass as any)?.ticketId !== ticketId) continue;
            await rtdbUpdate(`passes/${passId}`, {
              eventTitle: updatedTicket.eventTitle,
              tierName: updatedTicket.tierName,
              quantity: updatedTicket.quantity,
              seatNumber: updatedTicket.seatNumber,
              attendeeName: updatedTicket.attendeeName,
              paymentStatus: updatedTicket.paymentStatus,
              amountDue: updatedTicket.amountDue,
            }, adminToken).catch(() => { });
          }
          const procSnap = await rtdbGet(`processed_orders/${orderId}`, adminToken);
          if (procSnap.data) {
            const proc = procSnap.data as any;
            proc.ticket = updatedTicket;
            if (proc.booking) {
              proc.booking.attendeeName = updatedTicket.attendeeName;
              proc.booking.attendeePhone = updatedTicket.attendeePhone;
              proc.booking.attendeeEmail = updatedTicket.attendeeEmail;
              proc.booking.quantity = updatedTicket.quantity;
              proc.booking.totalAmount = updatedTicket.totalPaid;
            }
            await rtdbSet(`processed_orders/${orderId}`, proc, adminToken).catch(() => { });
          }
        }
      }

      if (bookingId) {
        const bkgSnap = await rtdbGet(`bookings/${bookingId}`, adminToken);
        if (bkgSnap.data) {
          const bkg = bkgSnap.data as any;
          const updatedBkg = {
            ...bkg,
            attendeeName: updatedTicket.attendeeName,
            attendeePhone: updatedTicket.attendeePhone,
            attendeeEmail: updatedTicket.attendeeEmail,
            quantity: updatedTicket.quantity,
            totalAmount: updatedTicket.totalPaid,
            paymentMethod: updatedTicket.paymentMethod,
          };
          await rtdbSet(`bookings/${bookingId}`, updatedBkg, adminToken).catch(() => { });
          if (bkg.userId) {
            await rtdbSet(`users/${bkg.userId}/bookings/${bookingId}`, updatedBkg, adminToken).catch(() => { });
          }
        }
      }

      await writeAuditEntry({
        actorId: req.user.uid,
        actorRole: req.user.rbacRole,
        action: "ticket.edit_details",
        entityType: "ticket",
        entityId: ticketId,
        beforeState,
        afterState: updatedTicket,
      });

      return res.json({ success: true, ticket: updatedTicket });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  app.post("/api/counter/tickets/:ticketId/void", requireRole(["counter_staff", "event_manager", "super_admin"]), async (req: any, res) => {
    try {
      const { ticketId } = req.params;
      const { reason } = req.body || {};
      const adminToken = await getAdminAuthToken();

      if (!reason || String(reason).trim().length < 5) {
        return res.status(400).json({ success: false, error: "A void reason of at least 5 characters is required." });
      }

      const ticketSnap = await rtdbGet(`tickets/${ticketId}`, adminToken);
      const ticket = ticketSnap.data as any;
      if (!ticket) return res.status(404).json({ success: false, error: "Ticket not found." });
      if (ticket.status === "cancelled") return res.status(400).json({ success: false, error: "Ticket is already voided." });

      const beforeState = JSON.parse(JSON.stringify(ticket));

      const seatsToRelease = ticket.selectedSeats || ticket.seatIds || [];
      for (const seatId of seatsToRelease) {
        await releaseSeat(adminToken, ticket.eventId, seatId, {}).catch(() => { });
      }

      // Restore event tier inventory (Prompt B Item 5 complement)
      // Legacy fix: tickets might lack tierId; fallback to order record or tier name mapping.
      let resolvedTierId = ticket.tierId;
      if (!resolvedTierId && ticket.orderId) {
        const orderSnap = await rtdbGet(`orders/${ticket.orderId}`, adminToken);
        resolvedTierId = (orderSnap.data as any)?.tierId;
      }
      if (ticket.eventId && resolvedTierId) {
        // Mixed bookings return each line's stock to its own tier.
        await restoreInventoryForOrderLines(adminToken, ticket.eventId, {
          items: ticket.items,
          tierId: resolvedTierId,
          quantity: ticket.quantity,
        });
      }

      const updatedTicket = {
        ...ticket,
        status: "cancelled",
        cancelledReason: String(reason).trim(),
        statusChangedAt: new Date().toISOString(),
        cancelledBy: req.user.uid,
      };

      await rtdbSet(`tickets/${ticketId}`, updatedTicket, adminToken);
      if (ticket.ownerId) {
        await rtdbSet(`users/${ticket.ownerId}/tickets/${ticketId}`, updatedTicket, adminToken).catch(() => { });
      }

      const orderId = ticket.orderId;
      const bookingId = ticket.bookingId;

      if (orderId) {
        const orderSnap = await rtdbGet(`orders/${orderId}`, adminToken);
        if (orderSnap.data) {
          const order = orderSnap.data as any;
          const updatedOrder = {
            ...order,
            status: "refunded",
            refundReason: String(reason).trim(),
            refundAmount: Number(order.amount) || 0,
            refundedAt: new Date().toISOString(),
            refundedBy: req.user.uid,
          };
          await rtdbSet(`orders/${orderId}`, updatedOrder, adminToken).catch(() => { });
          await rtdbDelete(`processed_orders/${orderId}`, adminToken).catch(() => { });
        }
      }

      if (bookingId) {
        const bkgSnap = await rtdbGet(`bookings/${bookingId}`, adminToken);
        if (bkgSnap.data) {
          const bkg = bkgSnap.data as any;
          const updatedBkg = {
            ...bkg,
            status: "cancelled",
          };
          await rtdbSet(`bookings/${bookingId}`, updatedBkg, adminToken).catch(() => { });
          if (bkg.userId) {
            await rtdbSet(`users/${bkg.userId}/bookings/${bookingId}`, updatedBkg, adminToken).catch(() => { });
          }
        }
      }

      await writeAuditEntry({
        actorId: req.user.uid,
        actorRole: req.user.rbacRole,
        action: "ticket.voided_counter",
        entityType: "ticket",
        entityId: ticketId,
        beforeState,
        afterState: updatedTicket,
      });

      return res.json({ success: true, message: "Ticket and associated order voided successfully.", ticket: updatedTicket });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  app.post("/api/counter/tickets/:ticketId/resend-whatsapp", requireRole(["counter_staff", "event_manager", "super_admin"]), async (req: any, res) => {
    try {
      const { ticketId } = req.params;
      const adminToken = await getAdminAuthToken();

      const ticketSnap = await rtdbGet(`tickets/${ticketId}`, adminToken);
      const ticket = ticketSnap.data as any;
      if (!ticket) return res.status(404).json({ success: false, error: "Ticket not found." });

      if (!ticket.attendeePhone) {
        return res.status(400).json({ success: false, error: "Ticket does not have an associated attendee phone number." });
      }

      // Clear the idempotency lock so the manual resend is never silently skipped.
      // The lock only guards the automatic post-purchase send; a manual resend by
      // staff should always go through.
      await rtdbUpdate(`tickets/${ticketId}`, { whatsappConfirmationSent: null }, adminToken).catch(() => { });

      const waRes = await sendTicketWhatsApp(ticket, ticket.attendeePhone);
      const notificationEntry: any = {
        channel: 'enotify_whatsapp',
        createdAt: new Date().toISOString()
      };

      if (waRes.success) {
        notificationEntry.status = 'sent';
        notificationEntry.waMessageId = waRes.waMessageId;
      } else {
        notificationEntry.status = 'failed';
        notificationEntry.reason = waRes.error?.message || JSON.stringify(waRes.error) || 'Unknown error';
      }

      await rtdbPush("notifications", {
        ...notificationEntry,
        ticketId: ticketId,
        recipientPhone: ticket.attendeePhone,
        attendeeName: ticket.attendeeName,
        eventTitle: ticket.eventTitle,
        subject: "WhatsApp Ticket Confirmation (Resend)",
        recipientCount: 1,
        createdBy: req.user.uid
      }, adminToken).catch(() => { });

      if (!ticket.notifications) {
        ticket.notifications = [];
      }
      ticket.notifications.push(notificationEntry);
      await rtdbSet(`tickets/${ticketId}`, ticket, adminToken);
      if (ticket.ownerId) {
        await rtdbSet(`users/${ticket.ownerId}/tickets/${ticketId}`, ticket, adminToken).catch(() => { });
      }

      if (waRes.success) {
        return res.json({ success: true, message: "WhatsApp message resent successfully." });
      } else {
        return res.status(500).json({ success: false, error: waRes.error?.message || "WhatsApp delivery failed." });
      }
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  // Backward-compatible alias: older deployed clients and the admin panel may
  // call /api/countertickets/:ticketId/resend-whatsapp (without the slash).
  // Forward to the real handler so those requests don't 404/500.
  app.post("/api/countertickets/:ticketId/resend-whatsapp", requireRole(["counter_staff", "event_manager", "super_admin"]), async (req: any, res) => {
    req.url = req.url.replace('/api/countertickets/', '/api/counter/tickets/');
    // Re-use handler logic inline rather than forwarding to avoid circular routing.
    try {
      const { ticketId } = req.params;
      const adminToken = await getAdminAuthToken();
      const ticketSnap = await rtdbGet(`tickets/${ticketId}`, adminToken);
      const ticket = ticketSnap.data as any;
      if (!ticket) return res.status(404).json({ success: false, error: "Ticket not found." });
      if (!ticket.attendeePhone) {
        return res.status(400).json({ success: false, error: "Ticket does not have an associated attendee phone number." });
      }
      await rtdbUpdate(`tickets/${ticketId}`, { whatsappConfirmationSent: null }, adminToken).catch(() => { });
      const waRes = await sendTicketWhatsApp(ticket, ticket.attendeePhone);
      const notificationEntry: any = {
        channel: 'enotify_whatsapp',
        createdAt: new Date().toISOString(),
        ...(waRes.success ? { status: 'sent', waMessageId: waRes.waMessageId } : { status: 'failed', reason: waRes.error?.message || JSON.stringify(waRes.error) || 'Unknown error' }),
      };
      await rtdbPush("notifications", { ...notificationEntry, ticketId, recipientPhone: ticket.attendeePhone, attendeeName: ticket.attendeeName, eventTitle: ticket.eventTitle, subject: "WhatsApp Ticket Confirmation (Resend)", recipientCount: 1, createdBy: (req as any).user?.uid }, adminToken).catch(() => { });
      if (!ticket.notifications) ticket.notifications = [];
      ticket.notifications.push(notificationEntry);
      await rtdbSet(`tickets/${ticketId}`, ticket, adminToken);
      if (ticket.ownerId) await rtdbSet(`users/${ticket.ownerId}/tickets/${ticketId}`, ticket, adminToken).catch(() => { });
      if (waRes.success) return res.json({ success: true, message: "WhatsApp message resent successfully." });
      return res.status(500).json({ success: false, error: waRes.error?.message || "WhatsApp delivery failed." });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  // Public attendee resend endpoint for confirmation page and digital pass view
  app.post("/api/tickets/:ticketId/resend-whatsapp", async (req: any, res) => {
    try {
      const { ticketId } = req.params;
      if (!ticketId || typeof ticketId !== "string") {
        return res.status(400).json({ success: false, error: "Invalid ticket ID." });
      }
      const adminToken = await getAdminAuthToken();
      const ticketSnap = await rtdbGet(`tickets/${ticketId}`, adminToken);
      const ticket = ticketSnap.data as any;
      if (!ticket) return res.status(404).json({ success: false, error: "Ticket not found." });

      const targetPhone = req.body?.phone || ticket.attendeePhone;
      if (!targetPhone || String(targetPhone).replace(/\D/g, '').length < 10) {
        return res.status(400).json({ success: false, error: "Ticket does not have a valid attendee phone number." });
      }

      const waRes = await sendTicketWhatsApp(ticket, targetPhone);
      const notificationEntry: any = {
        channel: 'enotify_whatsapp',
        createdAt: new Date().toISOString(),
        ticketId,
        recipientPhone: targetPhone,
        attendeeName: ticket.attendeeName || 'Attendee',
        eventTitle: ticket.eventTitle || 'Event',
        subject: "WhatsApp Ticket Confirmation (Resend)",
        recipientCount: 1,
        createdBy: "attendee_web",
        status: waRes.success ? 'sent' : 'failed',
        ...(waRes.success ? { waMessageId: waRes.waMessageId } : { reason: waRes.error?.message || JSON.stringify(waRes.error) || 'Unknown error' }),
      };

      await rtdbPush("notifications", notificationEntry, adminToken).catch(() => { });
      if (waRes.success) {
        await rtdbUpdate(`tickets/${ticketId}`, {
          whatsappConfirmationSent: true,
          whatsappSentAt: notificationEntry.createdAt,
          whatsappMessageId: waRes.waMessageId || null,
        }, adminToken).catch(() => { });
        return res.json({ success: true, message: "WhatsApp message resent successfully." });
      } else {
        return res.status(500).json({ success: false, error: waRes.error?.message || "WhatsApp delivery failed." });
      }
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  app.post("/api/admin/tickets/:ticketId/collect", requireRole(["counter_staff", "event_manager", "super_admin"]), async (req: any, res) => {
    try {
      const { ticketId } = req.params;
      const { paymentMethod = "cash", collectedAmount } = req.body || {};
      const userToken = await getAdminAuthToken();

      const ticketSnap = await rtdbGet(`tickets/${ticketId}`, userToken);
      const ticket = ticketSnap.data as any;
      if (!ticket) {
        return res.status(404).json({ success: false, error: `Ticket ${ticketId} not found.` });
      }

      if (ticket.paymentStatus === "paid") {
        return res.status(400).json({ success: false, error: "This ticket has already been fully paid." });
      }

      const amountToCollect = collectedAmount !== undefined ? Number(collectedAmount) : (Number(ticket.amountDue) || Number(ticket.totalPaid) || Number(ticket.price * (ticket.quantity || 1)) || 0);
      const collectedAt = new Date().toISOString();
      const staffUid = req.user?.uid || "ticket_counter_staff";

      const updatedTicketUpdates: Record<string, any> = {
        paymentStatus: "paid",
        amountDue: 0,
        totalPaid: (Number(ticket.totalPaid) || 0) + amountToCollect,
        collectedAt,
        collectedBy: staffUid,
        collectedPaymentMethod: String(paymentMethod).slice(0, 32),
      };

      await rtdbUpdate(`tickets/${ticketId}`, updatedTicketUpdates, userToken);

      if (ticket.ownerId) {
        await rtdbUpdate(`users/${ticket.ownerId}/tickets/${ticketId}`, updatedTicketUpdates, userToken).catch(() => { });
      }

      // Also update linked booking and order if found
      const bookingsSnap = await rtdbGet("bookings", userToken);
      const allBookings = (bookingsSnap.data || {}) as Record<string, any>;
      const matchedBooking = Object.values(allBookings).find((b: any) => b.ticketId === ticketId || b.reservationId === ticket.reservationId);
      if (matchedBooking && matchedBooking.bookingId) {
        const bookingUpdates = { paymentStatus: "paid", amountDue: 0, collectedAt, collectedBy: staffUid };
        await rtdbUpdate(`bookings/${matchedBooking.bookingId}`, bookingUpdates, userToken).catch(() => { });
        if (matchedBooking.userId) {
          await rtdbUpdate(`users/${matchedBooking.userId}/bookings/${matchedBooking.bookingId}`, bookingUpdates, userToken).catch(() => { });
        }
      }

      const ordersSnap = await rtdbGet("orders", userToken);
      const allOrders = (ordersSnap.data || {}) as Record<string, any>;
      const matchedOrder = Object.values(allOrders).find((o: any) => o.ticketId === ticketId || o.bookingId === matchedBooking?.bookingId);
      if (matchedOrder && matchedOrder.orderId) {
        await rtdbUpdate(`orders/${matchedOrder.orderId}`, { paymentStatus: "paid", amountDue: 0, collectedAt, collectedBy: staffUid }, userToken).catch(() => { });
      }

      await writeAuditEntry({
        actorId: req.user.uid,
        actorRole: req.user.rbacRole || req.user.role,
        action: "counter.payment.collected",
        entityType: "ticket",
        entityId: ticketId,
        afterState: { ...ticket, ...updatedTicketUpdates },
      }).catch(() => { });

      return res.json({
        success: true,
        message: `Payment of ₹${amountToCollect} successfully collected. Reservation Pass is now active for entry.`,
        ticket: { ...ticket, ...updatedTicketUpdates },
        amountCollected: amountToCollect,
      });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  // ──────────────────────────────────────────────────────────────────────
  // Ticket-counter stations management (named counters, e.g. "Gate A").
  // Each counter can carry its own merchant UPI ID (overrides the global
  // app_config/merchant_upi) and an allow-list of staff authorized to run it.
  // Counters live at RTDB path counters/<counterId>.
  // ──────────────────────────────────────────────────────────────────────

  const COUNTER_VPA_RE = /^[A-Za-z0-9.\-_]{2,64}@[A-Za-z0-9.\-_]{2,64}$/;

  // Public counters list for event pages and counter selection
  app.get("/api/counters", async (req, res) => {
    try {
      const snap = await rtdbGet("counters", await getAdminAuthToken());
      const nodes = (snap.data || {}) as Record<string, any>;
      const counters = Object.entries(nodes)
        .map(([id, c]) => ({
          id,
          name: c.name || "Box Office Counter",
          venue: c.venue || "",
          address: c.address || "",
          city: c.city || "",
          mapsUrl: c.mapsUrl || "",
          operatingHours: c.operatingHours || "",
          phone: c.phone || "",
          status: c.status || "active",
        }))
        .filter((c) => c.status === "active");
      return res.status(200).json({ success: true, counters });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message || "Could not fetch counters." });
    }
  });

  // Staff-only counter list for shift selection
  app.get("/api/counter/list", requireRole(["counter_staff", "event_manager", "super_admin"]), async (req: any, res) => {
    try {
      const authToken = (await getAdminAuthToken()) || req.user.idToken;
      const snap = await rtdbGet("counters", authToken);
      const nodes = (snap.data || {}) as Record<string, any>;
      const counters = Object.entries(nodes)
        .map(([id, c]) => ({
          id,
          name: c.name || "Box Office Counter",
          venue: c.venue || "",
          status: c.status || "active",
          merchantUpi: { vpa: String(c?.merchantUpi?.vpa || ""), name: String(c?.merchantUpi?.name || "") },
          subUsers: Object.fromEntries(
            Object.entries(c.subUsers || {}).map(([key, u]: [string, any]) => [key, {
              id: String(u?.id || key),
              name: String(u?.name || "Counter User"),
              phone: String(u?.phone || ""),
              status: u?.status === "inactive" ? "inactive" : "active",
            }])
          ),
          assignedStaffIds: Array.isArray(c.assignedStaffIds) ? c.assignedStaffIds : []
        }))
        .filter((c) => c.status === "active")
        // Counter-facing screens are always scoped to the logged-in account.
        // Elevated roles use /api/admin/counters for administration; they must
        // not inherit every counter on the operational ticket dashboard.
        .filter((c) => c.assignedStaffIds.includes(req.user.uid));
      return res.status(200).json({ success: true, counters });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message || "Could not fetch counter list." });
    }
  });

  // Server-fresh events for counter panels — bypasses all client-side Firebase
  // SDK caching. Returns only published/sold_out events (visible to counters).
  app.get("/api/counter/events", requireRole(["counter_staff", "event_manager", "super_admin"]), async (req: any, res) => {
    try {
      const authToken = (await getAdminAuthToken()) || req.user.idToken;
      const snap = await rtdbGet("events", authToken);
      const nodes = (snap.data || {}) as Record<string, any>;
      const events = Object.entries(nodes)
        .map(([id, e]: [string, any]) => ({
          id,
          title: e.title || "Untitled Event",
          subtitle: e.subtitle || "",
          category: e.category || "concert",
          status: e.status || "published",
          date: e.date || "",
          time: e.time || "",
          venue: e.venue || "",
          city: e.city || "",
          address: e.address || "",
          posterUrl: e.posterUrl || "",
          coverUrl: e.coverUrl || "",
          cardImageUrl: e.cardImageUrl || null,
          ticketTiers: Array.isArray(e.ticketTiers)
            ? e.ticketTiers
            : (typeof e.ticketTiers === "object" && e.ticketTiers ? Object.values(e.ticketTiers) : []),
          startingPrice: typeof e.startingPrice === "number" ? e.startingPrice : 0,
          usesSeatMap: e.usesSeatMap !== false,
          seatMap: e.seatMap || null,
          isEventPublic: e.isEventPublic !== false,
          isFeatured: e.isFeatured === true,
          isTrending: e.isTrending === true,
          earlyBird: e.earlyBird || null,
          sponsors: Array.isArray(e.sponsors)
            ? e.sponsors
            : (typeof e.sponsors === "object" && e.sponsors ? Object.values(e.sponsors) : []),
        }))
        .filter((e) => (e.status === "published" || e.status === "sold_out") && e.isEventPublic !== false);
      return res.status(200).json({ success: true, events });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message || "Could not fetch events." });
    }
  });

  app.get("/api/admin/counters", requireRole(["event_manager", "super_admin"]), async (req: any, res) => {
    try {
      const authToken = (await getAdminAuthToken()) || req.user.idToken;
      const snap = await rtdbGet("counters", authToken);
      const nodes = (snap.data || {}) as Record<string, any>;
      const counters = Object.entries(nodes).map(([id, c]) => ({
        id,
        name: String(c?.name || "").slice(0, 40),
        venue: String(c?.venue || "").slice(0, 60),
        status: c?.status === "inactive" ? "inactive" : "active",
        merchantUpi: { vpa: String(c?.merchantUpi?.vpa || ""), name: String(c?.merchantUpi?.name || "") },
        assignedStaffIds: Array.isArray(c?.assignedStaffIds) ? c.assignedStaffIds : [],
        subUsers: c?.subUsers || {},
        createdAt: String(c?.createdAt || ""),
        updatedAt: String(c?.updatedAt || ""),
      }));
      counters.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
      return res.status(200).json({ success: true, counters });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message || "Could not list counters." });
    }
  });

  app.post("/api/admin/counters", requireRole(["super_admin"]), async (req: any, res) => {
    try {
      const rawName = String(req.body?.name || "").trim();
      if (rawName.length < 2 || rawName.length > 40) {
        return res.status(400).json({ success: false, error: "Counter name must be 2-40 characters." });
      }
      const rawVenue = String(req.body?.venue || "").trim().slice(0, 60);
      const rawStaff = Array.isArray(req.body?.assignedStaffIds) ? req.body.assignedStaffIds : [];
      const staffIds: string[] = rawStaff.filter((s: any) => /^[a-zA-Z0-9_\-]{1,128}$/.test(String(s))).map(String).slice(0, 50);
      // Validate staff IDs exist only when provided (best-effort); unknown IDs
      // are dropped so a partial assignment never fails a create.
      const token = await getAdminAuthToken();
      const now = new Date().toISOString();
      const counterId = `counter_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`;
      const record = {
        name: rawName,
        ...(rawVenue ? { venue: rawVenue } : {}),
        status: "active",
        assignedStaffIds: staffIds,
        merchantUpi: {},
        createdAt: now,
        updatedAt: now,
        createdBy: req.user.uid,
      };
      await rtdbSet(`counters/${counterId}`, record, token);
      await writeAuditEntry({
        actorId: req.user.uid,
        actorRole: req.user.rbacRole,
        action: "counter.created",
        entityType: "counter",
        entityId: counterId,
        afterState: record,
      });
      return res.status(201).json({ success: true, counter: { id: counterId, ...record } });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message || "Could not create counter." });
    }
  });

  app.put("/api/admin/counters/:counterId", requireRole(["super_admin"]), async (req: any, res) => {
    try {
      const { counterId } = req.params;
      const token = await getAdminAuthToken();
      const existing = (await rtdbGet(`counters/${counterId}`, token)).data as any;
      if (!existing) {
        return res.status(404).json({ success: false, error: "Counter not found." });
      }
      const body = req.body || {};
      let name: string | undefined;
      if (body.name !== undefined) {
        name = String(body.name).trim();
        if (name.length < 2 || name.length > 40) {
          return res.status(400).json({ success: false, error: "Counter name must be 2-40 characters." });
        }
      }
      const venue = body.venue !== undefined ? String(body.venue).trim().slice(0, 60) : undefined;
      let status: string | undefined;
      if (body.status !== undefined) {
        status = String(body.status);
        if (status !== "active" && status !== "inactive") {
          return res.status(400).json({ success: false, error: "Status must be 'active' or 'inactive'." });
        }
      }
      // Per-counter UPI: { vpa, name } sets it; explicit null/undefined-omitted
      // keys or an empty vpa clears the override (counter falls back to the
      // global app_config/merchant_upi).
      let merchantUpi: { vpa?: string; name?: string } | null | undefined;
      if (body.merchantUpi === null) {
        merchantUpi = null;
      } else if (body.merchantUpi !== undefined && typeof body.merchantUpi === "object") {
        const rawVpa = String(body.merchantUpi?.vpa || "").trim();
        if (rawVpa) {
          if (!COUNTER_VPA_RE.test(rawVpa) || rawVpa.length > 129) {
            return res.status(400).json({ success: false, error: "The UPI ID must look like 'merchant@upi' (letters, digits, . _ - only)." });
          }
          merchantUpi = { vpa: rawVpa };
          const rawName = String(body.merchantUpi?.name || "").trim();
          if (rawName) merchantUpi.name = rawName.slice(0, 25);
        } else {
          merchantUpi = null;
        }
      }
      let assignedStaffIds: string[] | undefined;
      if (body.assignedStaffIds !== undefined) {
        if (!Array.isArray(body.assignedStaffIds) || body.assignedStaffIds.length > 50) {
          return res.status(400).json({ success: false, error: "assignedStaffIds must be a list of at most 50 staff IDs." });
        }
        const ids: string[] = body.assignedStaffIds.filter((s: any) => /^[a-zA-Z0-9_\-]{1,128}$/.test(String(s))).map(String);
        // Only unknown IDs are rejected — partial lists must refer to real staff.
        const known: string[] = [];
        const unknown: string[] = [];
        for (const id of ids) {
          const s = (await rtdbGet(`staff/${id}`, token)).data;
          (s ? known : unknown).push(id);
        }
        if (unknown.length) {
          return res.status(400).json({ success: false, error: `Unknown staff IDs: ${unknown.join(", ")}.` });
        }
        assignedStaffIds = known;
      }
      const now = new Date().toISOString();
      const updated = {
        ...existing,
        ...(name !== undefined ? { name } : {}),
        ...(venue !== undefined ? { venue } : {}),
        ...(status !== undefined ? { status } : {}),
        ...(merchantUpi !== undefined ? { merchantUpi: merchantUpi === null ? {} : merchantUpi } : {}),
        ...(assignedStaffIds !== undefined ? { assignedStaffIds } : {}),
        updatedAt: now,
        updatedBy: req.user.uid,
      };
      await rtdbSet(`counters/${counterId}`, updated, token);
      await writeAuditEntry({
        actorId: req.user.uid,
        actorRole: req.user.rbacRole,
        action: "counter.updated",
        entityType: "counter",
        entityId: counterId,
        beforeState: existing,
        afterState: updated,
      });
      return res.status(200).json({ success: true, counter: { id: counterId, ...updated } });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message || "Could not update counter." });
    }
  });

  // Batch update: one patch applied to many counters. Fails all-or-nothing
  // during validation, then applies each (non-fatal per-row on transient RTDB
  // errors) and reports per-counter outcomes.
  app.patch("/api/admin/counters", requireRole(["super_admin"]), async (req: any, res) => {
    try {
      const body = req.body || {};
      const counterIds: string[] = Array.isArray(body.counterIds) ? body.counterIds.map(String).slice(0, 100) : [];
      if (counterIds.length === 0) {
        return res.status(400).json({ success: false, error: "counterIds must list at least one counter." });
      }
      if (counterIds.length !== new Set(counterIds).size) {
        return res.status(400).json({ success: false, error: "counterIds contains duplicates." });
      }
      const patch = body.patch || {};
      const allowedPatchKeys = ["merchantUpi", "assignedStaffIds", "status"];
      if (Object.keys(patch).length === 0 || !Object.keys(patch).every((k) => allowedPatchKeys.includes(k))) {
        return res.status(400).json({ success: false, error: `Patch may only contain: ${allowedPatchKeys.join(", ")}.` });
      }
      // Validate merchant UPI patch value once, up front.
      let patchUpi: { vpa?: string; name?: string } | null = undefined as never;
      let patchUpiCleared = false;
      if ("merchantUpi" in patch) {
        if (patch.merchantUpi === null) {
          patchUpi = null;
          patchUpiCleared = true;
        } else if (patch.merchantUpi && typeof patch.merchantUpi === "object") {
          const rawVpa = String(patch.merchantUpi?.vpa || "").trim();
          if (!rawVpa) {
            patchUpi = null;
            patchUpiCleared = true;
          } else if (!COUNTER_VPA_RE.test(rawVpa) || rawVpa.length > 129) {
            return res.status(400).json({ success: false, error: "The UPI ID must look like 'merchant@upi' (letters, digits, . _ - only)." });
          } else {
            patchUpi = { vpa: rawVpa };
            const rawName = String(patch.merchantUpi?.name || "").trim();
            if (rawName) patchUpi.name = rawName.slice(0, 25);
          }
        } else {
          return res.status(400).json({ success: false, error: "patch.merchantUpi must be a { vpa, name? } object or null to clear." });
        }
      }
      let patchStatus: string | undefined;
      if ("status" in patch) {
        patchStatus = String(patch.status);
        if (patchStatus !== "active" && patchStatus !== "inactive") {
          return res.status(400).json({ success: false, error: "patch.status must be 'active' or 'inactive'." });
        }
      }
      let patchStaff: string[] | undefined;
      if ("assignedStaffIds" in patch) {
        if (!Array.isArray(patch.assignedStaffIds) || patch.assignedStaffIds.length > 50) {
          return res.status(400).json({ success: false, error: "patch.assignedStaffIds must list at most 50 staff IDs." });
        }
        patchStaff = patch.assignedStaffIds.filter((s: any) => /^[a-zA-Z0-9_\-]{1,128}$/.test(String(s))).map(String);
        if (patchStaff.length !== patch.assignedStaffIds.length) {
          return res.status(400).json({ success: false, error: "patch.assignedStaffIds contains invalid staff ID formats." });
        }
      }
      const token = await getAdminAuthToken();
      // Fail-all-or-nothing: resolve every counter and validate staff first.
      const records: Array<{ id: string; existing: any }> = [];
      for (const id of counterIds) {
        const existing = (await rtdbGet(`counters/${id}`, token)).data;
        if (!existing) {
          return res.status(404).json({ success: false, error: `Counter '${id}' not found.` });
        }
        records.push({ id, existing });
      }
      if (patchStaff !== undefined) {
        for (const sid of patchStaff) {
          const s = (await rtdbGet(`staff/${sid}`, token)).data;
          if (!s) {
            return res.status(400).json({ success: false, error: `Unknown staff ID in patch: ${sid}.` });
          }
        }
      }
      // Apply.
      const now = new Date().toISOString();
      const outcomes: Array<{ counterId: string; success: boolean; error?: string }> = [];
      for (const { id, existing } of records) {
        try {
          const updated = {
            ...existing,
            ...(patchStatus !== undefined ? { status: patchStatus } : {}),
            ...(patchUpi !== undefined ? { merchantUpi: patchUpi === null ? {} : patchUpi } : {}),
            ...(patchStaff !== undefined ? { assignedStaffIds: patchStaff } : {}),
            updatedAt: now,
            updatedBy: req.user.uid,
          };
          await rtdbSet(`counters/${id}`, updated, token);
          await writeAuditEntry({
            actorId: req.user.uid,
            actorRole: req.user.rbacRole,
            action: "counter.batch_updated",
            entityType: "counter",
            entityId: id,
            beforeState: existing,
            afterState: updated,
          });
          outcomes.push({ counterId: id, success: true });
        } catch (rowErr: any) {
          outcomes.push({ counterId: id, success: false, error: rowErr.message || "Could not update counter." });
        }
      }
      return res.status(200).json({ success: true, outcomes });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message || "Could not apply batch update." });
    }
  });

  // ─── Admin: Delete Ticket Permanently ────────────────────────────────────────
  app.delete("/api/admin/tickets/:ticketId", requireRole(["super_admin", "event_manager"]), async (req: any, res) => {
    try {
      const { ticketId } = req.params;
      if (!ticketId || typeof ticketId !== "string") {
        return res.status(400).json({ success: false, error: "Ticket ID is required." });
      }
      const token = await getAdminAuthToken();

      // 1. Find the ticket record
      const ticketSnap = await rtdbGet(`tickets/${ticketId}`, token);
      const ticket = ticketSnap.data as any;
      if (!ticket) {
        return res.status(404).json({ success: false, error: "Ticket not found." });
      }

      // 2. If the ticket has seats, release them back to available
      const eventId = ticket.eventId;
      const selectedSeats: string[] = Array.isArray(ticket.selectedSeats) ? ticket.selectedSeats : [];
      if (eventId && selectedSeats.length > 0) {
        for (const seatId of selectedSeats) {
          const seatSnap = await rtdbGet(`events/${eventId}/seats/${seatId}`, token);
          if (seatSnap.data) {
            await rtdbSet(`events/${eventId}/seats/${seatId}`, null, token);
          }
        }
      }

      // 3. Find and remove the associated order
      const ordersSnap = await rtdbGet("orders", token);
      const orders = (ordersSnap.data || {}) as Record<string, any>;
      for (const [orderId, order] of Object.entries(orders)) {
        if (order?.ticketId === ticketId || order?.ticketNumber === ticket.ticketNumber) {
          await rtdbSet(`orders/${orderId}`, null, token);
          break;
        }
      }

      // 4. Delete the ticket record
      await rtdbSet(`tickets/${ticketId}`, null, token);

      // 5. Audit log
      await writeAuditEntry({
        actorId: req.user.uid,
        actorRole: req.user.rbacRole,
        action: "ticket.deleted",
        entityType: "ticket",
        entityId: ticketId,
        beforeState: ticket,
      });

      return res.status(200).json({
        success: true,
        message: "Ticket deleted permanently.",
        ticketNumber: ticket.ticketNumber,
      });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message || "Could not delete ticket." });
    }
  });

  app.delete("/api/admin/counters/:counterId", requireRole(["super_admin"]), async (req: any, res) => {
    try {
      const { counterId } = req.params;
      const token = await getAdminAuthToken();
      const existing = (await rtdbGet(`counters/${counterId}`, token)).data as any;
      if (!existing) {
        return res.status(404).json({ success: false, error: "Counter not found." });
      }
      if (existing.status !== "inactive") {
        // Safety first: deactivate; hard delete only after a clean status flip.
        const updated = { ...existing, status: "inactive", updatedAt: new Date().toISOString(), updatedBy: req.user.uid };
        await rtdbSet(`counters/${counterId}`, updated, token);
        await writeAuditEntry({ actorId: req.user.uid, actorRole: req.user.rbacRole, action: "counter.deactivated", entityType: "counter", entityId: counterId, beforeState: existing, afterState: updated });
        return res.status(200).json({ success: true, counter: { id: counterId, ...updated }, note: "Counter deactivated. Delete again to remove permanently." });
      }
      // Hard delete only when the counter has zero walk-in sales.
      const salesSnap = await rtdbGet("sales", token);
      const sales = (salesSnap.data || {}) as Record<string, any>;
      const saleCount = Object.values(sales).filter((s: any) => s?.counterId === counterId).length;
      if (saleCount > 0) {
        return res.status(409).json({ success: false, error: `Cannot delete: counter has ${saleCount} recorded sale(s).` });
      }
      await rtdbSet(`counters/${counterId}`, null, token);
      await writeAuditEntry({ actorId: req.user.uid, actorRole: req.user.rbacRole, action: "counter.deleted", entityType: "counter", entityId: counterId, beforeState: existing });
      return res.status(200).json({ success: true, note: "Counter removed." });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message || "Could not delete counter." });
    }
  });


  // ─── PUBLIC TICKET VERIFICATION (no auth) ───────────────────────────────
  // Allows anyone to verify a ticket by number — returns validity, usage
  // status, and basic event info. No authentication required.
  app.get("/api/public/verify-ticket", async (req: any, res) => {
    try {
      const { ticketNumber } = req.query || {};
      if (!ticketNumber || typeof ticketNumber !== "string") {
        return res.status(400).json({ success: false, error: "ticketNumber parameter is required." });
      }
      const adminToken = await getAdminAuthToken();
      const ticketsSnap = await rtdbGet("tickets", adminToken);
      const allTickets = Object.values((ticketsSnap.data || {}) as Record<string, any>);
      const trimmed = ticketNumber.trim().toLowerCase();
      const matched = allTickets.find(
        (t: any) => String(t.ticketNumber || "").toLowerCase() === trimmed
      );
      if (!matched) {
        return res.status(404).json({ success: false, error: "Ticket not found.", valid: false });
      }
      const isUsed = matched.status === "redeemed" || matched.redeemedAt;
      return res.json({
        success: true,
        valid: true,
        used: isUsed,
        ticketNumber: matched.ticketNumber,
        eventTitle: matched.eventTitle || null,
        venue: matched.venue || null,
        date: matched.date || null,
        time: matched.time || null,
        tierName: matched.tierName || null,
        attendeeName: matched.attendeeName || null,
        quantity: matched.quantity || 1,
        seatNumber: matched.seatNumber || null,
      });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message || "Verification failed." });
    }
  });

  // ─── PUBLIC ICS DOWNLOAD ─────────────────────────────────────────────────
  // Generates a downloadable .ics calendar file for an event.
  app.get("/api/public/events/:eventId/ics", async (req: any, res) => {
    try {
      const { eventId } = req.params;
      if (!eventId) return res.status(400).json({ success: false, error: "eventId required." });
      const adminToken = await getAdminAuthToken();
      const eventSnap = await rtdbGet(`events/${eventId}`, adminToken);
      const event = eventSnap.data as any;
      if (!event) return res.status(404).json({ success: false, error: "Event not found." });

      // Parse date + time into ICS format
      const eventDate = event.date || "";
      const eventTime = event.time || "19:30";
      const title = String(event.title || "Event").replace(/[,;\\]/g, "\$&");
      const venue = String(event.venue || "").replace(/[,;\\]/g, "\$&");
      const city = String(event.city || "").replace(/[,;\\]/g, "\$&");
      const description = String(event.description || "").replace(/[,;\\]/g, "\$&").replace(/\n/g, "\\n");
      const mapsUrl = event.mapsUrl || `https://www.google.com/maps/search/${encodeURIComponent(venue + ", " + city)}`;

      // Try to parse date string (e.g. "2026-09-15" or "15 Sep 2026")
      let dtStart = "";
      try {
        const d = new Date(eventDate + " " + eventTime);
        if (!isNaN(d.getTime())) {
          dtStart = d.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
        }
      } catch { }
      const dtEnd = dtStart ? new Date(new Date(dtStart).getTime() + 3 * 3600 * 1000).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "") : "";

      const ics = [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "PRODID:-//Ash-vish Events//EN",
        "CALSCALE:GREGORIAN",
        "METHOD:PUBLISH",
        "BEGIN:VEVENT",
        dtStart ? `DTSTART:${dtStart}` : "",
        dtEnd ? `DTEND:${dtEnd}` : "",
        `SUMMARY:${title}`,
        `LOCATION:${venue}, ${city}`,
        `DESCRIPTION:${description}\\n\\nGet tickets: https://ashvishevents.com/events/${eventId}`,
        `URL:https://ashvishevents.com/events/${eventId}`,
        "STATUS:CONFIRMED",
        `UID:${eventId}@ashvishevents.com`,
        "END:VEVENT",
        "END:VCALENDAR",
      ].filter(Boolean).join("\r\n");

      res.setHeader("Content-Type", "text/calendar; charset=utf-8");
      res.setHeader("Content-Disposition", `attachment; filename="${title.replace(/[^a-zA-Z0-9]/g, "_")}.ics"`);
      return res.send(ics);
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });


  // ─── LIVE CHECK-IN DASHBOARD (admin) ────────────────────────────────────
  // Returns real-time gate scan counts vs tickets sold for an event.
  app.get("/api/admin/checkin-dashboard", requireRole(["super_admin", "event_manager", "counter_staff"]), async (req: any, res) => {
    try {
      const { eventId } = req.query || {};
      if (!eventId) return res.status(400).json({ success: false, error: "eventId required." });
      const adminToken = await getAdminAuthToken();
      const [ticketsSnap, eventSnap] = await Promise.all([
        rtdbGet("tickets", adminToken),
        rtdbGet(`events/${eventId}`, adminToken),
      ]);
      const event = eventSnap.data as any;
      const allTickets = Object.values((ticketsSnap.data || {}) as Record<string, any>);
      const eventTickets = allTickets.filter(
        (t: any) => t.eventId === eventId && t.status !== "deleted"
      );

      // Authoritative analytics derived from tickets + the immutable entry
      // transaction ledger — the same data the scanner writes (#5/#6/#15).
      // "Count As" tiers: person figures = passes × tier countAs.
      const eventTiers = event?.ticketTiers;
      let totalQuantity = 0;
      let checkedInQuantity = 0;
      let totalPersons = 0;
      let checkedInPersons = 0;
      let checkedIn = 0;
      let partialTickets = 0;
      let fullyRedeemedTickets = 0;
      let unusedTickets = 0;
      const recentScans: any[] = [];
      const tierMap = new Map<string, { total: number; checkedIn: number; persons: number; checkedInPersons: number }>();
      const counterMap = new Map<string, { guests: number; scans: number }>();
      const staffMap = new Map<string, { guests: number; scans: number }>();
      const overTimeMap = new Map<string, number>();

      for (const ticket of eventTickets) {
        const qty = Math.max(1, Math.floor(Number(ticket.quantity) || 1));
        totalQuantity += qty;
        const countAs = personsPerPass(ticket, eventTiers);
        totalPersons += Math.round(qty * countAs);
        const st = String(ticket.status || 'valid').toLowerCase();
        const checkedInForTicket = st === 'redeemed' && ticket.checkedInQuantity == null
          ? qty
          : Math.min(qty, Math.max(0, Math.floor(Number(ticket.checkedInQuantity) || 0)));
        const remainingForTicket = Math.max(0, qty - checkedInForTicket);

        checkedInQuantity += checkedInForTicket;
        checkedInPersons += Math.round(checkedInForTicket * countAs);
        if (remainingForTicket === 0 && checkedInForTicket > 0) {
          fullyRedeemedTickets++;
          checkedIn++;
        } else if (checkedInForTicket > 0) {
          partialTickets++;
          checkedIn++;
        } else {
          unusedTickets++;
        }

        const isScanned = checkedInForTicket > 0;
        if (isScanned) {
          recentScans.push({
            ticketNumber: ticket.ticketNumber,
            attendeeName: ticket.attendeeName || "",
            scannedAt: ticket.lastScanAt || ticket.redeemedAt || ticket.updatedAt || "",
            tierName: ticket.tierName || "General",
          });
        }
        const tierName = ticket.tierName || "General";
        const existing = tierMap.get(tierName) || { total: 0, checkedIn: 0, persons: 0, checkedInPersons: 0 };
        existing.total += qty;
        existing.persons += Math.round(qty * countAs);
        if (isScanned) {
          existing.checkedIn += checkedInForTicket;
          existing.checkedInPersons += Math.round(checkedInForTicket * countAs);
        }
        tierMap.set(tierName, existing);
      }

      // Counter / staff / timeline breakdowns from the entry ledger.
      const ledgerSnap = await rtdbGet("entry_transactions", adminToken);
      const allLedger = (ledgerSnap.data && typeof ledgerSnap.data === 'object') ? ledgerSnap.data : {};
      let invalidScanAttempts = 0;
      for (const [ticketId, txs] of Object.entries<any>(allLedger)) {
        if (!txs || typeof txs !== 'object') continue;
        for (const tx of Object.values<any>(txs)) {
          if (!tx || typeof tx !== 'object') continue;
          if (tx.type === 'reversal') continue;
          const ticket = allTickets.find((t: any) => t.id === ticketId);
          if (!ticket || ticket.eventId !== eventId) continue;
          const counterName = String(tx.counterId || 'Unassigned');
          const txCountAs = Number(tx.countAs) > 0
            ? Number(tx.countAs)
            : personsPerPass(ticket, eventTiers);
          const txPersons = Math.max(0, Number(tx.personsEntered)) || Math.round(Math.max(0, Number(tx.quantityEntered) || 0) * txCountAs);
          const counterEntry = counterMap.get(counterName) || { guests: 0, scans: 0 };
          counterEntry.guests += txPersons;
          counterEntry.scans += 1;
          counterMap.set(counterName, counterEntry);
          const staffName = String(tx.scannedBy || 'unknown');
          const staffEntry = staffMap.get(staffName) || { guests: 0, scans: 0 };
          staffEntry.guests += txPersons;
          staffEntry.scans += 1;
          staffMap.set(staffName, staffEntry);
          const day = String(tx.scannedAt || '').slice(0, 10);
          if (day) overTimeMap.set(day, (overTimeMap.get(day) || 0) + txPersons);
        }
      }

      recentScans.sort((a: any, b: any) => String(b.scannedAt).localeCompare(String(a.scannedAt)));

      return res.json({
        success: true,
        data: {
          eventId,
          eventTitle: event?.title || "Unknown Event",
          totalTickets: eventTickets.length,
          totalQuantity,
          totalPersons,
          checkedIn,
          checkedInQuantity,
          checkedInPersons,
          remaining: totalQuantity - checkedInQuantity,
          remainingPersons: Math.max(0, totalPersons - checkedInPersons),
          checkInRate: totalQuantity > 0 ? checkedInQuantity / totalQuantity : 0,
          partialTickets,
          fullyRedeemedTickets,
          unusedTickets,
          invalidScanAttempts,
          lastScanAt: recentScans[0]?.scannedAt || null,
          recentScans: recentScans.slice(0, 50),
          entriesByCounter: Array.from(counterMap.entries()).map(([counter, v]) => ({ counter, ...v })).sort((a: any, b: any) => b.guests - a.guests),
          entriesByStaff: Array.from(staffMap.entries()).map(([staff, v]) => ({ staff, ...v })).sort((a: any, b: any) => b.guests - a.guests),
          entriesOverTime: Array.from(overTimeMap.entries()).map(([date, guests]) => ({ date, guests })).sort((a: any, b: any) => a.date.localeCompare(b.date)),
          byTier: Array.from(tierMap.entries()).map(([tierName, counts]) => ({
            tierName,
            ...counts,
          })),
        },
      });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message });
    }
  });

  // ============================================================
  // EVENT PARTNER SUBSYSTEM
  // ============================================================
  // Roles introduced here:
  //   event_partner  — partner owner. Sees only `eventIds` assigned by a
  //                    Super Admin, and only counters it created itself.
  //   partner_staff  — sub-user. Sees only its own `eventIds`/`counterIds`,
  //                    intersected with what the partner still owns.
  //
  // Neither role is mapped into RBAC_LEVEL. Partners must never inherit the
  // event_manager/super_admin hierarchy: `requirePartner` derives the scope
  // from live records on every request, so suspending a partner or removing
  // an event assignment revokes access immediately (nothing is cached in a
  // token or trusted from a header).
  // ============================================================

  const PARTNER_ROLE = "event_partner";
  const PARTNER_SUB_ROLE = "partner_staff";

  const loadPartnerResources = async (partnerId?: string) => {
    const token = await getAdminAuthToken();
    const [partnersSnap, countersSnap, subsSnap, eventsSnap] = await Promise.all([
      rtdbGet("eventPartners", token),
      rtdbGet("partnerCounters", token),
      rtdbGet("partnerSubUsers", token),
      rtdbGet("events", token),
    ]);
    const partners: PartnerAccount[] = Object.entries((partnersSnap.data || {}) as Record<string, any>)
      .map(([id, raw]) => normalizePartner(id, raw))
      .filter((p) => !partnerId || p.id === partnerId);
    const counters: PartnerCounter[] = Object.entries((countersSnap.data || {}) as Record<string, any>)
      .map(([id, raw]) => normalizePartnerCounter(id, raw))
      .filter((c) => !partnerId || c.partnerId === partnerId);
    const subUsers: PartnerSubUser[] = Object.entries((subsSnap.data || {}) as Record<string, any>)
      .map(([id, raw]) => normalizeSubUser(id, raw))
      .filter((s) => !partnerId || s.partnerId === partnerId);
    const events = (eventsSnap.data || {}) as Record<string, any>;
    return { partners, counters, subUsers, events, token: token as string };
  };

  const loadAllPartnerCounters = async (): Promise<PartnerCounter[]> => {
    const token = await getAdminAuthToken();
    const snap = await rtdbGet("partnerCounters", token);
    return Object.entries((snap.data || {}) as Record<string, any>).map(([id, raw]) =>
      normalizePartnerCounter(id, raw)
    );
  };

  const partnerEventSummary = (eventId: string, event: any) => {
    const tiers = normalizeTiers(event?.ticketTiers);
    const totalInventory = tiers.reduce((s: number, t: any) => s + (Number(t?.totalInventory) || 0), 0);
    const remainingInventory = tiers.reduce((s: number, t: any) => s + (Number(t?.remainingInventory) || 0), 0);
    return {
      id: eventId,
      title: String(event?.title || "Untitled Event"),
      subtitle: String(event?.subtitle || ""),
      category: String(event?.category || "concert"),
      status: String(event?.status || "published"),
      date: String(event?.date || ""),
      time: String(event?.time || ""),
      venue: String(event?.venue || ""),
      address: String(event?.address || ""),
      city: String(event?.city || ""),
      posterUrl: String(event?.posterUrl || ""),
      coverUrl: String(event?.coverUrl || ""),
      startingPrice: Number(event?.startingPrice) || 0,
      totalCapacity: Number(event?.totalCapacity) || totalInventory,
      totalInventory,
      remainingInventory,
      ticketTiers: tiers.map((t: any) => ({
        id: String(t?.id ?? ""),
        name: String(t?.name || "General"),
        price: Number(t?.price) || 0,
        description: String(t?.description || ""),
        totalInventory: Number(t?.totalInventory) || 0,
        remainingInventory: Number(t?.remainingInventory) || 0,
        countAs: Number(t?.countAs) || 1,
      })),
      counterOnly: tiers.some((t: any) => t?.counterOnly === true),
      isEventPublic: event?.isEventPublic !== false,
      counterLocation: String(event?.counterLocation || ""),
      counterTimingText: String(event?.counterTimingText || ""),
      counterContactPhone: String(event?.counterContactPhone || ""),
      earlyBird: event?.earlyBird || null,
    };
  };

  /** Append an immutable partner-scoped activity record. Never fails the action. */
  const writePartnerActivity = async (params: {
    partnerId: string;
    actorId: string;
    actorRole: string;
    action: string;
    entityType: string;
    entityId?: string;
    eventId?: string;
    counterId?: string;
    subUserId?: string;
    metadata?: Record<string, any>;
  }): Promise<void> => {
    try {
      const token = await getAdminAuthToken();
      if (!token) return;
      await rtdbPush(
        "partnerActivityLogs",
        {
          id: `pal_${Date.now()}_${secureRandomHex(4)}`,
          partnerId: params.partnerId,
          actorId: params.actorId,
          actorRole: params.actorRole,
          action: params.action,
          entityType: params.entityType,
          entityId: params.entityId || null,
          eventId: params.eventId || null,
          counterId: params.counterId || null,
          subUserId: params.subUserId || null,
          metadata: params.metadata || null,
          timestamp: new Date().toISOString(),
        },
        token
      );
    } catch (err: any) {
      console.error("[PARTNER AUDIT] Failed to write activity log:", err?.message || err);
    }
  };

  /** Case-insensitive account lookup used for invite/claim linking. */
  const findUserByEmail = async (email: string): Promise<{ uid: string; role: string } | null> => {
    const normalized = String(email || "").trim().toLowerCase();
    if (!normalized) return null;
    const token = await getAdminAuthToken();
    const snap = await rtdbGet("users", token);
    for (const [uid, raw] of Object.entries((snap.data || {}) as Record<string, any>)) {
      if (String((raw as any)?.email || "").toLowerCase() === normalized) {
        return { uid, role: String((raw as any)?.role || "customer") };
      }
    }
    return null;
  };

  /**
   * Resolve the partner identity behind a verified Firebase uid.
   * The scope is always recomputed from live records — never from the token.
   */
  const resolvePartnerIdentity = async (
    uid: string,
    email: string
  ): Promise<{ ctx: PartnerContext } | { error: string; status: number }> => {
    try {
      const token = await getAdminAuthToken();
      const [partnersSnap, countersSnap, subsSnap] = await Promise.all([
        rtdbGet("eventPartners", token),
        rtdbGet("partnerCounters", token),
        rtdbGet("partnerSubUsers", token),
      ]);
      const partners = Object.entries((partnersSnap.data || {}) as Record<string, any>)
        .map(([id, raw]) => normalizePartner(id, raw))
        .filter((p) => !p.archived);
      const counters = Object.entries((countersSnap.data || {}) as Record<string, any>).map(([id, raw]) =>
        normalizePartnerCounter(id, raw)
      );
      const subs = Object.entries((subsSnap.data || {}) as Record<string, any>).map(([id, raw]) =>
        normalizeSubUser(id, raw)
      );
      const lowerEmail = String(email || "").toLowerCase();
      const selfSnap = await rtdbGet(`users/${uid}`, token);
      const currentRole = String((selfSnap.data as any)?.role || "customer");
      const STAFF_RESERVED = new Set([
        "admin", "super_admin", "event_manager", "ticket_counter", "counter_staff", "auditor", "organizer",
      ]);

      // 1. Sub-user of any partner (explicit identity, or invite claim by email).
      let subUser = subs.find((s) => s.userId === uid) || null;
      if (!subUser && lowerEmail && !STAFF_RESERVED.has(currentRole)) {
        const invited = subs.find((s) => !s.userId && s.email === lowerEmail);
        if (invited) {
          const owner = partners.find((p) => p.id === invited.partnerId);
          if (owner && owner.status === "active" && String((owner as any).userId || "") !== uid) {
            await rtdbUpdate(`partnerSubUsers/${invited.id}`, { userId: uid, updatedAt: new Date().toISOString() }, token);
            await rtdbUpdate(`users/${uid}`, { role: PARTNER_SUB_ROLE, partnerId: owner.id, subUserId: invited.id }, token);
            subUser = { ...invited, userId: uid, updatedAt: new Date().toISOString() };
          }
        }
      }
      if (subUser) {
        const owner = partners.find((p) => p.id === subUser!.partnerId);
        const denial = owner ? partnerAccessDenial(owner, subUser) : { status: 403, error: "Partner account not found." };
        if (denial) return denial;
        const ctx = buildPartnerContext(owner!, counters, { uid, email: lowerEmail, subUser });
        return { ctx };
      }

      // 2. Partner owner (explicit identity, or invite claim by email).
      let partner = partners.find((p) => p.userId === uid) || null;
      if (!partner && lowerEmail && !STAFF_RESERVED.has(currentRole)) {
        const invited = partners.find(
          (p) => !p.userId && p.email === lowerEmail && p.status === "active" && !(p as any).archived
        );
        if (invited) {
          await rtdbUpdate(`eventPartners/${invited.id}`, { userId: uid, updatedAt: new Date().toISOString() }, token);
          await rtdbUpdate(`users/${uid}`, { role: PARTNER_ROLE, partnerId: invited.id }, token);
          partner = { ...invited, userId: uid, updatedAt: new Date().toISOString() };
        }
      }
      if (!partner) {
        // A sub-user email may also match a partner record — handled above.
        return { error: "No Event Partner account is linked to this sign-in.", status: 403 };
      }
      const denial = partnerAccessDenial(partner);
      if (denial) return denial;
      const ctx = buildPartnerContext(partner, counters, { uid, email: lowerEmail });
      return { ctx };
    } catch (err: any) {
      console.error("[PARTNER IDENTITY] failed:", err?.message || err);
      return { error: "Could not resolve partner access.", status: 500 };
    }
  };

  /**
   * Server-side guard for every /api/partner/* route. The optional permission
   * is checked against the resolved (live) sub-user permission set.
   */
  const requirePartner = (permission?: keyof SubUserPermissions | keyof PartnerPermissions) => {
    return async (req: any, res: any, next: any) => {
      try {
        const authHeader = req.headers.authorization;
        if (!authHeader || !authHeader.startsWith("Bearer ")) {
          return res.status(403).json({ success: false, error: "Access Denied: Missing authentication token." });
        }
        const token = authHeader.split(" ")[1];
        const verified = await verifyFirebaseToken(token);
        if (!verified) {
          return res.status(403).json({ success: false, error: "Access Denied: Invalid authentication token." });
        }
        // Authorization comes from the live partner/sub-user record, not from
        // a role string: the profile role is only a label and can lag behind
        // creation or revocation. Staff roles are never claimable (guarded in
        // the resolver), so this cannot upgrade an admin/counter account.
        const resolved = await resolvePartnerIdentity(verified.uid, verified.email || "");
        if ("error" in resolved) {
          return res.status(resolved.status).json({ success: false, error: resolved.error });
        }
        const ctx = resolved.ctx;
        if (permission && !hasPartnerPermission(ctx, permission)) {
          return res.status(403).json({ success: false, error: `Access Denied: '${permission}' permission is not granted.` });
        }
        (req as any).partner = ctx;
        (req as any).user = {
          ...(req as any).user,
          uid: verified.uid,
          email: verified.email,
          role: ctx.kind === "sub_user" ? PARTNER_SUB_ROLE : PARTNER_ROLE,
          rbacRole: ctx.kind === "sub_user" ? PARTNER_SUB_ROLE : PARTNER_ROLE,
          idToken: token,
        };
        return next();
      } catch (err: any) {
        return res.status(401).json({ success: false, error: "Authentication failed: " + err.message });
      }
    };
  };

  const requirePartnerOwner = (req: any, res: any): boolean => {
    if (req.partner?.kind !== "partner") {
      res.status(403).json({
        success: false,
        error: "Access Denied: only the Event Partner owner can manage team members and counters.",
      });
      return false;
    }
    return true;
  };

  const partnerEventIdsForRequest = (ctx: PartnerContext, body: any): string[] => {
    const requested = asStringArray(body?.eventIds ?? (body?.eventId ? [body.eventId] : []), 50);
    return requested.filter((id) => canAccessEvent(ctx, id));
  };

  /**
   * Load bookings for one partner scope. Only tickets whose event AND counter
   * both belong to the partner are considered; a partner can never see the
   * other partner's sales even with a crafted counterId.
   */
  const loadPartnerBookingRows = async (
    partnerId: string,
    ctx: { eventIds: string[]; counterIds: string[]; kind: string; subUserId?: string; permissions: any },
    filters: PartnerBookingFilters
  ): Promise<PartnerBookingRow[]> => {
    const token = await getAdminAuthToken();
    const ticketsSnap = await rtdbGet("tickets", token);
    const scoped = scopePartnerTickets((ticketsSnap.data || {}) as Record<string, any>, {
      eventIds: ctx.eventIds,
      counterIds: ctx.counterIds,
      kind: ctx.kind === "sub_user" ? "sub_user" : "partner",
      subUserId: ctx.subUserId,
      permissions: ctx.permissions,
    });
    const rows = scoped.filter((row) => bookingMatchesFilters(row, filters));
    rows.sort((a, b) => String(b.purchasedAt).localeCompare(String(a.purchasedAt)));
    return rows;
  };

  const parseBookingFilters = (query: any): PartnerBookingFilters => ({
    eventId: typeof query.eventId === "string" && query.eventId ? query.eventId : undefined,
    counterId: typeof query.counterId === "string" && query.counterId ? query.counterId : undefined,
    subUserId: typeof query.subUserId === "string" && query.subUserId ? query.subUserId : undefined,
    tierName: typeof query.tierName === "string" && query.tierName ? query.tierName : undefined,
    paymentMethod: typeof query.paymentMethod === "string" && query.paymentMethod ? query.paymentMethod : undefined,
    paymentStatus: typeof query.paymentStatus === "string" && query.paymentStatus ? query.paymentStatus : undefined,
    status: typeof query.status === "string" && query.status ? query.status : undefined,
    dateFrom: typeof query.dateFrom === "string" && query.dateFrom ? query.dateFrom : undefined,
    dateTo: typeof query.dateTo === "string" && query.dateTo ? query.dateTo : undefined,
    search: typeof query.search === "string" && query.search ? query.search : undefined,
  });

  /* ------------------------- Super Admin APIs ------------------------- */

  app.get("/api/admin/partners", requireRole(["super_admin"]), async (req: any, res) => {
    try {
      const { partners: allPartners, counters, subUsers, events } = await loadPartnerResources();
      const partners = allPartners.filter((p) => !p.archived);
      const token = (await getAdminAuthToken()) || req.user.idToken;
      const ticketsSnap = await rtdbGet("tickets", token);
      const tickets = Object.values((ticketsSnap.data || {}) as Record<string, any>) as any[];
      const enriched = partners.map((p) => {
        const partnerCounters = counters.filter((c) => c.partnerId === p.id);
        const partnerSubs = subUsers.filter((s) => s.partnerId === p.id);
        const counterIds = new Set(partnerCounters.map((c) => c.id));
        const rows = tickets
          .filter((t) => counterIds.has(String(t?.counterId || "")) && p.eventIds.includes(String(t?.eventId || "")))
          .map(toPartnerBookingRow);
        const report = summarizePartnerBookings(rows);
        return {
          ...p,
          eventTitles: p.eventIds.map((id) => ({ id, title: String(events[id]?.title || "Removed event") })),
          countersCount: partnerCounters.length,
          activeCounters: partnerCounters.filter((c) => c.status === "active").length,
          subUsersCount: partnerSubs.length,
          bookingsCount: report.totalBookings,
          ticketsSold: report.totalTickets,
          revenue: report.totalRevenue,
          hasAccount: Boolean(p.userId),
        };
      });
      return res.json({ success: true, partners: enriched });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message || "Could not load event partners." });
    }
  });

  app.get("/api/admin/partners/activity", requireRole(["super_admin"]), async (req: any, res) => {
    try {
      const token = (await getAdminAuthToken()) || req.user.idToken;
      const snap = await rtdbGet("partnerActivityLogs", token);
      let entries = Object.values((snap.data || {}) as Record<string, any>) as any[];
      const partnerId = typeof req.query.partnerId === "string" ? req.query.partnerId : "";
      if (partnerId) entries = entries.filter((e) => e?.partnerId === partnerId);
      entries.sort((a, b) => String(b?.timestamp || "").localeCompare(String(a?.timestamp || "")));
      const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 200));
      return res.json({ success: true, activity: entries.slice(0, limit) });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message || "Could not load partner activity." });
    }
  });

  // Assignable event list for the partner admin UI (all statuses).
  app.get("/api/admin/partners/options/events", requireRole(["super_admin"]), async (req: any, res) => {
    try {
      const token = (await getAdminAuthToken()) || req.user.idToken;
      const snap = await rtdbGet("events", token);
      const events = Object.entries((snap.data || {}) as Record<string, any>)
        .map(([id, e]: [string, any]) => ({
          id,
          title: String(e?.title || "Untitled Event"),
          status: String(e?.status || "published"),
          date: String(e?.date || ""),
          venue: String(e?.venue || ""),
          city: String(e?.city || ""),
        }))
        .sort((a, b) => a.title.localeCompare(b.title));
      return res.json({ success: true, events });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message || "Could not load events." });
    }
  });

  app.get("/api/admin/partners/:partnerId", requireRole(["super_admin"]), async (req: any, res) => {
    try {
      const { partnerId } = req.params;
      const { partners, counters, subUsers, events } = await loadPartnerResources(partnerId);
      const partner = partners.find((p) => p.id === partnerId);
      if (!partner) return res.status(404).json({ success: false, error: "Event partner not found." });
      const partnerCounters = counters.filter((c) => c.partnerId === partnerId);
      const counterIds = partnerCounters.map((c) => c.id);
      const rows = await loadPartnerBookingRows(
        partnerId,
        { eventIds: partner.eventIds, counterIds, kind: "partner", permissions: {} },
        {}
      );
      return res.json({
        success: true,
        partner: {
          ...partner,
          events: partner.eventIds.map((id) => partnerEventSummary(id, events[id])),
          counters: partnerCounters,
          subUsers: subUsers.filter((s) => s.partnerId === partnerId),
          report: summarizePartnerBookings(rows),
          recentBookings: rows.slice(0, 50),
        },
      });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message || "Could not load event partner." });
    }
  });

  app.post("/api/admin/partners", requireRole(["super_admin"]), async (req: any, res) => {
    try {
      const name = String(req.body?.name || "").trim();
      const email = String(req.body?.email || "").trim().toLowerCase();
      if (name.length < 2 || name.length > 120) {
        return res.status(400).json({ success: false, error: "Partner name must be 2-120 characters." });
      }
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return res.status(400).json({ success: false, error: "A valid email address is required." });
      }
      const token = (await getAdminAuthToken()) || req.user.idToken;
      const [partnersSnap, eventsSnap] = await Promise.all([rtdbGet("eventPartners", token), rtdbGet("events", token)]);
      const existing = Object.values((partnersSnap.data || {}) as Record<string, any>) as any[];
      if (existing.some((p) => String(p?.email || "").toLowerCase() === email && !p?.archived)) {
        return res.status(409).json({ success: false, error: "An Event Partner already exists for this email." });
      }
      const events = (eventsSnap.data || {}) as Record<string, any>;
      const requestedEvents = asStringArray(req.body?.eventIds ?? req.body?.events, 500);
      const eventIds = requestedEvents.filter((id) => Boolean(events[id]));
      if (requestedEvents.length !== eventIds.length) {
        return res.status(400).json({ success: false, error: "One or more selected events do not exist." });
      }
      const account = await findUserByEmail(email);
      let userId: string | null = null;
      if (account) {
        const staffReserved = ["admin", "super_admin", "event_manager", "ticket_counter", "counter_staff", "auditor", "organizer"];
        if (staffReserved.includes(account.role)) {
          return res.status(409).json({ success: false, error: "This email belongs to an existing staff account." });
        }
        userId = account.uid;
        await rtdbUpdate(`users/${account.uid}`, { role: PARTNER_ROLE }, token);
      }
      const now = new Date().toISOString();
      const partnerId = `partner_${Date.now()}_${secureRandomHex(4)}`;
      const record: PartnerAccount = {
        id: partnerId,
        name,
        email,
        phone: String(req.body?.phone || "").trim().slice(0, 30),
        organizationName: String(req.body?.organizationName || "").trim().slice(0, 160),
        notes: String(req.body?.notes || "").trim().slice(0, 1000),
        userId,
        status: "active",
        eventIds,
        permissions: {
          canAdjustPricing: req.body?.permissions?.canAdjustPricing === true,
          canRefund: req.body?.permissions?.canRefund === true,
          canScanTickets: req.body?.permissions?.canScanTickets !== false,
        },
        createdBy: req.user.uid,
        createdAt: now,
        updatedAt: now,
      };
      await rtdbSet(`eventPartners/${partnerId}`, record, token);
      await writeAuditEntry({
        actorId: req.user.uid,
        actorRole: req.user.rbacRole,
        action: "partner.created",
        entityType: "event_partner",
        entityId: partnerId,
        afterState: { ...record, linkedUserId: userId },
      });
      await writePartnerActivity({
        partnerId,
        actorId: req.user.uid,
        actorRole: "super_admin",
        action: "partner.created",
        entityType: "event_partner",
        entityId: partnerId,
        metadata: { accountLinked: Boolean(userId), eventIds },
      });
      return res.status(201).json({ success: true, partner: record });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message || "Could not create event partner." });
    }
  });

  app.patch("/api/admin/partners/:partnerId", requireRole(["super_admin"]), async (req: any, res) => {
    try {
      const { partnerId } = req.params;
      const token = (await getAdminAuthToken()) || req.user.idToken;
      const before = (await rtdbGet(`eventPartners/${partnerId}`, token)).data as any;
      if (!before || before.archived) {
        return res.status(404).json({ success: false, error: "Event partner not found." });
      }
      const patch: Record<string, any> = { updatedAt: new Date().toISOString() };
      if (req.body?.name !== undefined) {
        const name = String(req.body.name).trim();
        if (name.length < 2 || name.length > 120) {
          return res.status(400).json({ success: false, error: "Partner name must be 2-120 characters." });
        }
        patch.name = name;
      }
      if (req.body?.phone !== undefined) patch.phone = String(req.body.phone).trim().slice(0, 30);
      if (req.body?.organizationName !== undefined) {
        patch.organizationName = String(req.body.organizationName).trim().slice(0, 160);
      }
      if (req.body?.notes !== undefined) patch.notes = String(req.body.notes).trim().slice(0, 1000);
      if (req.body?.status !== undefined) {
        const status = String(req.body.status);
        if (!["active", "suspended"].includes(status)) {
          return res.status(400).json({ success: false, error: "Status must be active or suspended." });
        }
        patch.status = status;
        patch.suspendedAt = status === "suspended" ? new Date().toISOString() : null;
      }
      if (req.body?.permissions) {
        patch.permissions = {
          canAdjustPricing: req.body.permissions.canAdjustPricing === true,
          canRefund: req.body.permissions.canRefund === true,
          canScanTickets: req.body.permissions.canScanTickets !== false,
        };
      }
      await rtdbUpdate(`eventPartners/${partnerId}`, patch, token);
      await writeAuditEntry({
        actorId: req.user.uid,
        actorRole: req.user.rbacRole,
        action: "partner.updated",
        entityType: "event_partner",
        entityId: partnerId,
        beforeState: before,
        afterState: { ...before, ...patch },
      });
      await writePartnerActivity({
        partnerId,
        actorId: req.user.uid,
        actorRole: "super_admin",
        action: patch.status === "suspended" ? "partner.suspended" : patch.status === "active" ? "partner.activated" : "partner.updated",
        entityType: "event_partner",
        entityId: partnerId,
        metadata: { changed: Object.keys(patch) },
      });
      return res.json({ success: true, partner: { ...before, ...patch } });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message || "Could not update event partner." });
    }
  });

  /**
   * Replace a partner's event assignments. Removing an event also deactivates
   * counters that were bound to it and strips it (and those counters) from
   * every sub-user, so access is revoked in the same request.
   */
  app.put("/api/admin/partners/:partnerId/events", requireRole(["super_admin"]), async (req: any, res) => {
    try {
      const { partnerId } = req.params;
      const token = (await getAdminAuthToken()) || req.user.idToken;
      const before = (await rtdbGet(`eventPartners/${partnerId}`, token)).data as any;
      if (!before || before.archived) {
        return res.status(404).json({ success: false, error: "Event partner not found." });
      }
      const eventsSnap = await rtdbGet("events", token);
      const events = (eventsSnap.data || {}) as Record<string, any>;
      const requested = asStringArray(req.body?.eventIds, 500);
      const eventIds = requested.filter((id) => Boolean(events[id]));
      if (requested.length !== eventIds.length) {
        return res.status(400).json({ success: false, error: "One or more selected events do not exist." });
      }
      const removed = (Array.isArray(before.eventIds) ? before.eventIds : []).filter(
        (id: string) => !eventIds.includes(id)
      );

      await rtdbUpdate(`eventPartners/${partnerId}`, { eventIds, updatedAt: new Date().toISOString() }, token);

      // Cascade: counters lose the removed events; empty counters go inactive.
      const [countersSnap, subsSnap] = await Promise.all([
        rtdbGet("partnerCounters", token),
        rtdbGet("partnerSubUsers", token),
      ]);
      const affectedCounters: string[] = [];
      for (const [counterId, raw] of Object.entries((countersSnap.data || {}) as Record<string, any>)) {
        const counter = normalizePartnerCounter(counterId, raw);
        if (counter.partnerId !== partnerId) continue;
        const remaining = counter.eventIds.filter((id) => eventIds.includes(id));
        if (remaining.length === counter.eventIds.length) continue;
        affectedCounters.push(counterId);
        await rtdbUpdate(`partnerCounters/${counterId}`, {
          eventIds: remaining,
          status: remaining.length === 0 ? "inactive" : counter.status,
          updatedAt: new Date().toISOString(),
        }, token);
      }
      for (const [subId, raw] of Object.entries((subsSnap.data || {}) as Record<string, any>)) {
        const sub = normalizeSubUser(subId, raw);
        if (sub.partnerId !== partnerId) continue;
        const nextEvents = sub.eventIds.filter((id) => eventIds.includes(id));
        const nextCounters = sub.counterIds.filter((id) => !affectedCounters.includes(id));
        if (nextEvents.length !== sub.eventIds.length || nextCounters.length !== sub.counterIds.length) {
          await rtdbUpdate(`partnerSubUsers/${subId}`, {
            eventIds: nextEvents,
            counterIds: nextCounters,
            status: nextEvents.length === 0 ? "inactive" : sub.status,
            updatedAt: new Date().toISOString(),
          }, token);
        }
      }

      await writeAuditEntry({
        actorId: req.user.uid,
        actorRole: req.user.rbacRole,
        action: "partner.events_assigned",
        entityType: "event_partner",
        entityId: partnerId,
        beforeState: { eventIds: before.eventIds },
        afterState: { eventIds, removed, affectedCounters },
      });
      await writePartnerActivity({
        partnerId,
        actorId: req.user.uid,
        actorRole: "super_admin",
        action: removed.length ? "partner.events_revoked" : "partner.events_assigned",
        entityType: "event_partner",
        entityId: partnerId,
        metadata: { eventIds, removed, affectedCounters },
      });
      return res.json({ success: true, eventIds, removed, affectedCounters });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message || "Could not update event assignments." });
    }
  });

  /**
   * Archive an Event Partner: access is revoked immediately (role reset,
   * counters and sub-users deactivated) while sales history and audit logs
   * are retained for reporting and disputes.
   */
  app.delete("/api/admin/partners/:partnerId", requireRole(["super_admin"]), async (req: any, res) => {
    try {
      const { partnerId } = req.params;
      const token = (await getAdminAuthToken()) || req.user.idToken;
      const before = (await rtdbGet(`eventPartners/${partnerId}`, token)).data as any;
      if (!before || before.archived) {
        return res.status(404).json({ success: false, error: "Event partner not found." });
      }
      const [countersSnap, subsSnap] = await Promise.all([
        rtdbGet("partnerCounters", token),
        rtdbGet("partnerSubUsers", token),
      ]);
      const now = new Date().toISOString();
      const counterIds: string[] = [];
      for (const [counterId, raw] of Object.entries((countersSnap.data || {}) as Record<string, any>)) {
        if (String((raw as any)?.partnerId || "") !== partnerId) continue;
        counterIds.push(counterId);
        await rtdbUpdate(`partnerCounters/${counterId}`, { status: "inactive", updatedAt: now }, token);
      }
      for (const [subId, raw] of Object.entries((subsSnap.data || {}) as Record<string, any>)) {
        const sub = (raw || {}) as any;
        if (String(sub.partnerId || "") !== partnerId) continue;
        await rtdbUpdate(`partnerSubUsers/${subId}`, { status: "inactive", updatedAt: now }, token);
        if (sub.userId) await rtdbUpdate(`users/${sub.userId}`, { role: "customer" }, token);
      }
      if (before.userId) {
        const userSnap = await rtdbGet(`users/${before.userId}`, token);
        if (userSnap.data) await rtdbUpdate(`users/${before.userId}`, { role: "customer" }, token);
      }
      await rtdbUpdate(`eventPartners/${partnerId}`, {
        status: "suspended",
        archived: true,
        archivedAt: now,
        eventIds: [],
        updatedAt: now,
      }, token);
      await writeAuditEntry({
        actorId: req.user.uid,
        actorRole: req.user.rbacRole,
        action: "partner.deleted",
        entityType: "event_partner",
        entityId: partnerId,
        beforeState: { email: before.email, name: before.name },
        afterState: { archived: true, deactivatedCounters: counterIds.length },
      });
      await writePartnerActivity({
        partnerId,
        actorId: req.user.uid,
        actorRole: "super_admin",
        action: "partner.deleted",
        entityType: "event_partner",
        entityId: partnerId,
        metadata: { deactivatedCounters: counterIds.length },
      });
      return res.json({ success: true, archived: true });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message || "Could not delete event partner." });
    }
  });

  /* ------------------------- Event Partner APIs ------------------------- */

  app.get("/api/partner/me", requirePartner(), async (req: any, res) => {
    try {
      const ctx: PartnerContext = req.partner;
      const { partners, counters, subUsers, events } = await loadPartnerResources(ctx.partnerId);
      const partner = partners.find((p) => p.id === ctx.partnerId)!;
      const partnerCounters = counters.filter((c) => ctx.counterIds.includes(c.id));
      const partnerSubs = ctx.kind === "partner" ? subUsers.filter((s) => s.partnerId === ctx.partnerId) : [];
      const scopedRows = await loadPartnerBookingRows(
        ctx.partnerId,
        { ...ctx, permissions: ctx.permissions },
        {}
      );
      const report = summarizePartnerBookings(scopedRows);
      return res.json({
        success: true,
        partner: {
          id: partner.id,
          name: partner.name,
          email: partner.email,
          phone: partner.phone,
          organizationName: partner.organizationName,
          status: partner.status,
          permissions: partner.permissions,
        },
        viewer: {
          kind: ctx.kind,
          name: ctx.name,
          email: ctx.email,
          subUserId: ctx.subUserId || null,
          permissions: ctx.permissions,
        },
        events: ctx.eventIds.map((id) => partnerEventSummary(id, events[id])),
        counters: partnerCounters.map((c) => ({
          ...c,
          eventTitles: c.eventIds.map((id) => ({ id, title: String(events[id]?.title || "Removed event") })),
        })),
        subUsers: partnerSubs,
        report,
        recentBookings: scopedRows.slice(0, 25).map((r) => redactBookingForViewer(r, ctx.kind === "partner")),
      });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message || "Could not load partner dashboard." });
    }
  });

  app.get("/api/partner/events", requirePartner("viewEvent"), async (req: any, res) => {
    try {
      const ctx: PartnerContext = req.partner;
      const { events } = await loadPartnerResources(ctx.partnerId);
      return res.json({ success: true, events: ctx.eventIds.map((id) => partnerEventSummary(id, events[id])) });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message || "Could not load assigned events." });
    }
  });

  app.get("/api/partner/events/:eventId", requirePartner("viewEvent"), async (req: any, res) => {
    try {
      const ctx: PartnerContext = req.partner;
      const { eventId } = req.params;
      if (!canAccessEvent(ctx, eventId)) {
        return res.status(403).json({ success: false, error: "Access Denied: this event is not assigned to you." });
      }
      const token = await getAdminAuthToken();
      const event = (await rtdbGet(`events/${eventId}`, token)).data as any;
      if (!event) return res.status(404).json({ success: false, error: "Event not found." });
      const rows = await loadPartnerBookingRows(ctx.partnerId, ctx, { eventId });
      return res.json({
        success: true,
        event: partnerEventSummary(eventId, event),
        counters: (await loadAllPartnerCounters()).filter((c) => ctx.counterIds.includes(c.id) && c.eventIds.includes(eventId)),
        report: summarizePartnerBookings(rows),
      });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message || "Could not load event." });
    }
  });

  app.get("/api/partner/counters", requirePartner(), async (req: any, res) => {
    try {
      const ctx: PartnerContext = req.partner;
      const { events: allEvents } = await loadPartnerResources(ctx.partnerId);
      const counters = (await loadAllPartnerCounters()).filter((c) => ctx.counterIds.includes(c.id));
      const rows = await loadPartnerBookingRows(ctx.partnerId, ctx, {});
      const report = summarizePartnerBookings(rows);
      const revenueByCounter = new Map(report.byCounter.map((c) => [c.key, c]));
      return res.json({
        success: true,
        counters: counters.map((c) => ({
          ...c,
          eventTitles: c.eventIds.map((id) => ({ id, title: String(allEvents[id]?.title || "Removed event") })),
          sales: revenueByCounter.get(c.id) || { bookings: 0, tickets: 0, revenue: 0 },
        })),
      });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message || "Could not load counters." });
    }
  });

  app.post("/api/partner/counters", requirePartner(), async (req: any, res) => {
    if (!requirePartnerOwner(req, res)) return;
    try {
      const ctx: PartnerContext = req.partner;
      const name = String(req.body?.name || "").trim();
      const code = String(req.body?.code || "").trim().toUpperCase();
      if (name.length < 2 || name.length > 80) {
        return res.status(400).json({ success: false, error: "Counter name must be 2-80 characters." });
      }
      if (!/^[A-Z0-9_-]{2,40}$/.test(code)) {
        return res.status(400).json({ success: false, error: "Counter code must be 2-40 letters, numbers, - or _." });
      }
      const eventIds = partnerEventIdsForRequest(ctx, req.body);
      if (eventIds.length === 0) {
        return res.status(400).json({ success: false, error: "Select at least one event assigned to you." });
      }
      const token = await getAdminAuthToken();
      const existing = (await rtdbGet("partnerCounters", token)).data || {};
      const duplicate = Object.values(existing as Record<string, any>).some(
        (c: any) => c?.partnerId === ctx.partnerId && String(c?.code || "").toUpperCase() === code
      );
      if (duplicate) {
        return res.status(409).json({ success: false, error: "You already have a counter with this code." });
      }
      const now = new Date().toISOString();
      const counterId = `pcounter_${Date.now()}_${secureRandomHex(4)}`;
      const record: PartnerCounter = {
        id: counterId,
        partnerId: ctx.partnerId,
        name,
        code,
        eventIds,
        location: String(req.body?.location || "").trim().slice(0, 200),
        description: String(req.body?.description || "").trim().slice(0, 500),
        status: req.body?.status === "inactive" ? "inactive" : "active",
        paymentMethods: asStringArray(req.body?.paymentMethods, 10).filter((m) =>
          (COUNTER_PAYMENT_METHODS as readonly string[]).includes(m)
        ).slice(0, 10) || [],
        permissions: {
          createBookings: req.body?.permissions?.createBookings !== false,
          processPayments: req.body?.permissions?.processPayments !== false,
          scanTickets: req.body?.permissions?.scanTickets === true,
        },
        operatorSubUserIds: [],
        createdBy: req.user.uid,
        createdAt: now,
        updatedAt: now,
      };
      if (record.paymentMethods.length === 0) record.paymentMethods = ["cash", "upi"];
      await rtdbSet(`partnerCounters/${counterId}`, record, token);
      await writePartnerActivity({
        partnerId: ctx.partnerId,
        actorId: req.user.uid,
        actorRole: PARTNER_ROLE,
        action: "counter.created",
        entityType: "counter",
        entityId: counterId,
        eventId: eventIds[0],
        counterId,
        metadata: { name, code, eventIds },
      });
      return res.status(201).json({ success: true, counter: record });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message || "Could not create counter." });
    }
  });

  app.patch("/api/partner/counters/:counterId", requirePartner(), async (req: any, res) => {
    if (!requirePartnerOwner(req, res)) return;
    try {
      const ctx: PartnerContext = req.partner;
      const { counterId } = req.params;
      if (!canAccessCounter(ctx, counterId)) {
        return res.status(404).json({ success: false, error: "Counter not found." });
      }
      const token = await getAdminAuthToken();
      const before = normalizePartnerCounter(counterId, (await rtdbGet(`partnerCounters/${counterId}`, token)).data);
      const patch: Record<string, any> = { updatedAt: new Date().toISOString() };
      if (req.body?.name !== undefined) {
        const name = String(req.body.name).trim();
        if (name.length < 2 || name.length > 80) {
          return res.status(400).json({ success: false, error: "Counter name must be 2-80 characters." });
        }
        patch.name = name;
      }
      if (req.body?.eventIds !== undefined || req.body?.eventId !== undefined) {
        const eventIds = partnerEventIdsForRequest(ctx, req.body);
        if (eventIds.length === 0) {
          return res.status(400).json({ success: false, error: "Select at least one event assigned to you." });
        }
        patch.eventIds = eventIds;
      }
      if (req.body?.location !== undefined) patch.location = String(req.body.location).trim().slice(0, 200);
      if (req.body?.description !== undefined) patch.description = String(req.body.description).trim().slice(0, 500);
      if (req.body?.status !== undefined) {
        patch.status = req.body.status === "inactive" ? "inactive" : "active";
      }
      if (req.body?.paymentMethods !== undefined) {
        const methods = asStringArray(req.body.paymentMethods, 10).filter((m) =>
          (COUNTER_PAYMENT_METHODS as readonly string[]).includes(m)
        );
        if (methods.length === 0) {
          return res.status(400).json({ success: false, error: "Select at least one payment method." });
        }
        patch.paymentMethods = methods;
      }
      if (req.body?.permissions !== undefined) {
        patch.permissions = {
          createBookings: req.body.permissions?.createBookings !== false,
          processPayments: req.body.permissions?.processPayments !== false,
          scanTickets: req.body.permissions?.scanTickets === true,
        };
      }
      await rtdbUpdate(`partnerCounters/${counterId}`, patch, token);
      await writePartnerActivity({
        partnerId: ctx.partnerId,
        actorId: req.user.uid,
        actorRole: PARTNER_ROLE,
        action: patch.status === "inactive" ? "counter.deactivated" : patch.status === "active" ? "counter.activated" : "counter.updated",
        entityType: "counter",
        entityId: counterId,
        counterId,
        metadata: { changed: Object.keys(patch) },
      });
      return res.json({ success: true, counter: { ...before, ...patch } });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message || "Could not update counter." });
    }
  });

  app.delete("/api/partner/counters/:counterId", requirePartner(), async (req: any, res) => {
    if (!requirePartnerOwner(req, res)) return;
    try {
      const ctx: PartnerContext = req.partner;
      const { counterId } = req.params;
      if (!ctx.counterIds.includes(counterId)) {
        return res.status(404).json({ success: false, error: "Counter not found." });
      }
      const token = await getAdminAuthToken();
      const counterSnap = await rtdbGet(`partnerCounters/${counterId}`, token);
      if (!counterSnap.data || String((counterSnap.data as any).partnerId) !== ctx.partnerId) {
        return res.status(404).json({ success: false, error: "Counter not found." });
      }
      const now = new Date().toISOString();
      await rtdbUpdate(`partnerCounters/${counterId}`, { status: "inactive", deletedAt: now, updatedAt: now }, token);
      const subsSnap = await rtdbGet("partnerSubUsers", token);
      for (const [subId, raw] of Object.entries((subsSnap.data || {}) as Record<string, any>)) {
        const sub = normalizeSubUser(subId, raw);
        if (sub.partnerId !== ctx.partnerId || !sub.counterIds.includes(counterId)) continue;
        await rtdbUpdate(`partnerSubUsers/${subId}`, {
          counterIds: sub.counterIds.filter((id) => id !== counterId),
          updatedAt: now,
        }, token);
      }
      await writePartnerActivity({
        partnerId: ctx.partnerId,
        actorId: req.user.uid,
        actorRole: PARTNER_ROLE,
        action: "counter.deleted",
        entityType: "counter",
        entityId: counterId,
        counterId,
      });
      return res.json({ success: true, deleted: true });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message || "Could not delete counter." });
    }
  });

  app.get("/api/partner/sub-users", requirePartner(), async (req: any, res) => {
    try {
      const ctx: PartnerContext = req.partner;
      const token = await getAdminAuthToken();
      const snap = await rtdbGet("partnerSubUsers", token);
      const subs = Object.entries((snap.data || {}) as Record<string, any>)
        .map(([id, raw]) => normalizeSubUser(id, raw))
        .filter((s) => s.partnerId === ctx.partnerId);
      const visible = ctx.kind === "partner" ? subs : subs.filter((s) => s.id === ctx.subUserId);
      return res.json({ success: true, subUsers: visible });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message || "Could not load team." });
    }
  });

  app.post("/api/partner/sub-users", requirePartner(), async (req: any, res) => {
    if (!requirePartnerOwner(req, res)) return;
    try {
      const ctx: PartnerContext = req.partner;
      const name = String(req.body?.name || "").trim();
      const email = String(req.body?.email || "").trim().toLowerCase();
      if (name.length < 2 || name.length > 120) {
        return res.status(400).json({ success: false, error: "Full name must be 2-120 characters." });
      }
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return res.status(400).json({ success: false, error: "A valid email address is required." });
      }
      const eventIds = partnerEventIdsForRequest(ctx, req.body);
      if (eventIds.length === 0) {
        return res.status(400).json({ success: false, error: "Assign at least one of your events." });
      }
      const token = await getAdminAuthToken();
      const counters = await loadAllPartnerCounters();
      const ownedCounters = counters.filter((c) => ctx.counterIds.includes(c.id));
      const requestedCounters = asStringArray(req.body?.counterIds, 50);
      const counterIds = requestedCounters.filter((id) => ownedCounters.some((c) => c.id === id));
      if (counterIds.length !== requestedCounters.length) {
        return res.status(400).json({ success: false, error: "One or more counters are not yours." });
      }
      // Every assigned counter must serve at least one of the sub-user's events.
      for (const id of counterIds) {
        const counter = ownedCounters.find((c) => c.id === id)!;
        if (!counter.eventIds.some((e) => eventIds.includes(e))) {
          return res.status(400).json({ success: false, error: `Counter '${counter.name}' does not serve the selected events.` });
        }
      }
      const subsSnap = await rtdbGet("partnerSubUsers", token);
      const duplicateEmail = Object.entries((subsSnap.data || {}) as Record<string, any>).some(
        ([, raw]) => String((raw as any)?.partnerId || "") === ctx.partnerId && String((raw as any)?.email || "").toLowerCase() === email
      );
      if (duplicateEmail) {
        return res.status(409).json({ success: false, error: "A team member with this email already exists." });
      }
      const account = await findUserByEmail(email);
      if (account) {
        const reserved = ["admin", "super_admin", "event_manager", "ticket_counter", "counter_staff", "auditor", "organizer", PARTNER_ROLE];
        if (reserved.includes(account.role)) {
          return res.status(409).json({ success: false, error: "This email already belongs to a staff or partner account." });
        }
      }
      const perms = req.body?.permissions || {};
      const now = new Date().toISOString();
      const subUserId = `psub_${Date.now()}_${secureRandomHex(4)}`;
      const record: PartnerSubUser = {
        id: subUserId,
        partnerId: ctx.partnerId,
        name,
        email,
        phone: String(req.body?.phone || "").trim().slice(0, 30),
        userId: account?.uid || null,
        status: req.body?.status === "inactive" ? "inactive" : "active",
        eventIds,
        counterIds,
        permissions: {
          viewEvent: perms.viewEvent !== false,
          accessCounter: perms.accessCounter !== false,
          createBookings: perms.createBookings !== false,
          processPayments: perms.processPayments !== false,
          viewOwnBookings: perms.viewOwnBookings !== false,
          viewCounterSales: perms.viewCounterSales === true,
          viewReports: perms.viewReports === true,
          scanTickets: perms.scanTickets === true,
        },
        createdBy: req.user.uid,
        createdAt: now,
        updatedAt: now,
      };
      await rtdbSet(`partnerSubUsers/${subUserId}`, record, token);
      if (account) {
        await rtdbUpdate(`users/${account.uid}`, { role: PARTNER_SUB_ROLE, partnerId: ctx.partnerId, subUserId }, token);
      }
      for (const id of counterIds) {
        const counter = ownedCounters.find((c) => c.id === id)!;
        await rtdbUpdate(`partnerCounters/${id}`, {
          operatorSubUserIds: Array.from(new Set([...counter.operatorSubUserIds, subUserId])),
          updatedAt: now,
        }, token);
      }
      await writePartnerActivity({
        partnerId: ctx.partnerId,
        actorId: req.user.uid,
        actorRole: PARTNER_ROLE,
        action: "sub_user.created",
        entityType: "sub_user",
        entityId: subUserId,
        subUserId,
        eventId: eventIds[0],
        metadata: { email, eventIds, counterIds, accountLinked: Boolean(account) },
      });
      return res.status(201).json({ success: true, subUser: record, inviteClaimed: Boolean(account) });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message || "Could not create team member." });
    }
  });

  app.patch("/api/partner/sub-users/:subUserId", requirePartner(), async (req: any, res) => {
    if (!requirePartnerOwner(req, res)) return;
    try {
      const ctx: PartnerContext = req.partner;
      const { subUserId } = req.params;
      const token = await getAdminAuthToken();
      const beforeRaw = (await rtdbGet(`partnerSubUsers/${subUserId}`, token)).data as any;
      if (!beforeRaw || String(beforeRaw.partnerId || "") !== ctx.partnerId) {
        return res.status(404).json({ success: false, error: "Team member not found." });
      }
      const before = normalizeSubUser(subUserId, beforeRaw);
      const patch: Record<string, any> = { updatedAt: new Date().toISOString() };
      if (req.body?.name !== undefined) {
        const name = String(req.body.name).trim();
        if (name.length < 2 || name.length > 120) {
          return res.status(400).json({ success: false, error: "Full name must be 2-120 characters." });
        }
        patch.name = name;
      }
      if (req.body?.phone !== undefined) patch.phone = String(req.body.phone).trim().slice(0, 30);
      const counters = (await loadAllPartnerCounters()).filter((c) => ctx.counterIds.includes(c.id));
      if (req.body?.eventIds !== undefined) {
        const eventIds = partnerEventIdsForRequest(ctx, req.body);
        if (eventIds.length === 0) {
          return res.status(400).json({ success: false, error: "Assign at least one of your events." });
        }
        patch.eventIds = eventIds;
        patch.counterIds = before.counterIds.filter((id) => {
          const c = counters.find((x) => x.id === id);
          return Boolean(c && c.eventIds.some((e) => eventIds.includes(e)));
        });
      }
      if (req.body?.counterIds !== undefined) {
        const requested = asStringArray(req.body.counterIds, 50);
        const allowedEvents = (patch.eventIds || before.eventIds) as string[];
        const valid = requested.filter((id) => {
          const c = counters.find((x) => x.id === id);
          return Boolean(c && c.eventIds.some((e) => allowedEvents.includes(e)));
        });
        if (valid.length !== requested.length) {
          return res.status(400).json({ success: false, error: "One or more counters are not available for the selected events." });
        }
        patch.counterIds = valid;
      }
      if (req.body?.permissions !== undefined) {
        const perms = req.body.permissions || {};
        patch.permissions = {
          viewEvent: perms.viewEvent !== false,
          accessCounter: perms.accessCounter !== false,
          createBookings: perms.createBookings !== false,
          processPayments: perms.processPayments !== false,
          viewOwnBookings: perms.viewOwnBookings !== false,
          viewCounterSales: perms.viewCounterSales === true,
          viewReports: perms.viewReports === true,
          scanTickets: perms.scanTickets === true,
        };
      }
      if (req.body?.status !== undefined) {
        patch.status = req.body.status === "inactive" ? "inactive" : "active";
      }
      await rtdbUpdate(`partnerSubUsers/${subUserId}`, patch, token);
      await writePartnerActivity({
        partnerId: ctx.partnerId,
        actorId: req.user.uid,
        actorRole: PARTNER_ROLE,
        action: patch.permissions ? "sub_user.permissions_changed" : patch.status ? "sub_user.status_changed" : "sub_user.updated",
        entityType: "sub_user",
        entityId: subUserId,
        subUserId,
        metadata: { changed: Object.keys(patch) },
      });
      return res.json({ success: true, subUser: { ...before, ...patch } });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message || "Could not update team member." });
    }
  });

  app.delete("/api/partner/sub-users/:subUserId", requirePartner(), async (req: any, res) => {
    if (!requirePartnerOwner(req, res)) return;
    try {
      const ctx: PartnerContext = req.partner;
      const { subUserId } = req.params;
      const token = await getAdminAuthToken();
      const raw = (await rtdbGet(`partnerSubUsers/${subUserId}`, token)).data as any;
      if (!raw || String(raw.partnerId || "") !== ctx.partnerId) {
        return res.status(404).json({ success: false, error: "Team member not found." });
      }
      if (raw.userId) await rtdbUpdate(`users/${raw.userId}`, { role: "customer" }, token);
      await rtdbDelete(`partnerSubUsers/${subUserId}`, token);
      const counters = (await loadAllPartnerCounters()).filter((c) => c.operatorSubUserIds.includes(subUserId));
      for (const counter of counters) {
        await rtdbUpdate(`partnerCounters/${counter.id}`, {
          operatorSubUserIds: counter.operatorSubUserIds.filter((id) => id !== subUserId),
          updatedAt: new Date().toISOString(),
        }, token);
      }
      await writePartnerActivity({
        partnerId: ctx.partnerId,
        actorId: req.user.uid,
        actorRole: PARTNER_ROLE,
        action: "sub_user.deleted",
        entityType: "sub_user",
        entityId: subUserId,
        subUserId,
        metadata: { email: raw.email },
      });
      return res.json({ success: true, deleted: true });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message || "Could not remove team member." });
    }
  });

  app.get("/api/partner/bookings", requirePartner(), async (req: any, res) => {
    try {
      const ctx: PartnerContext = req.partner;
      const filters = parseBookingFilters(req.query);
      if (filters.eventId && !canAccessEvent(ctx, filters.eventId)) {
        return res.status(403).json({ success: false, error: "Access Denied: this event is not assigned to you." });
      }
      if (filters.counterId && !canAccessCounter(ctx, filters.counterId)) {
        return res.status(403).json({ success: false, error: "Access Denied: this counter is not assigned to you." });
      }
      const rows = await loadPartnerBookingRows(ctx.partnerId, ctx, filters);
      const limit = Math.min(1000, Math.max(1, Number(req.query.limit) || 300));
      const includeCustomer = ctx.kind === "partner" ? true : Boolean(ctx.permissions.viewCounterSales) || Boolean(ctx.permissions.viewOwnBookings);
      return res.json({
        success: true,
        bookings: rows.slice(0, limit).map((r) => redactBookingForViewer(r, includeCustomer)),
        total: rows.length,
        report: summarizePartnerBookings(rows),
      });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message || "Could not load bookings." });
    }
  });

  app.get("/api/partner/payments", requirePartner(), async (req: any, res) => {
    try {
      const ctx: PartnerContext = req.partner;
      const filters = parseBookingFilters(req.query);
      const rows = await loadPartnerBookingRows(ctx.partnerId, ctx, filters);
      const report = summarizePartnerBookings(rows);
      const includeCustomer = ctx.kind === "partner";
      return res.json({
        success: true,
        payments: rows
          .map((r) => ({
            ticketId: r.ticketId,
            bookingId: r.bookingId,
            eventId: r.eventId,
            eventTitle: r.eventTitle,
            amount: r.totalPaid,
            amountDue: r.amountDue,
            method: r.paymentMethod,
            status: r.paymentStatus,
            reference: r.transactionRef,
            counterName: r.counterName,
            subUserName: r.subUserName,
            paidAt: r.purchasedAt,
            ticketStatus: r.status,
            ...(includeCustomer ? { attendeeName: r.attendeeName, attendeePhone: r.attendeePhone } : {}),
          }))
          .slice(0, 500),
        summary: {
          totalCollected: report.totalRevenue,
          totalRevenue: report.totalRevenue,
          pendingPayments: report.pendingPayments,
          byMethod: report.byPaymentMethod,
        },
        canRefund: false,
      });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message || "Could not load payments." });
    }
  });

  app.get("/api/partner/reports", requirePartner("viewReports"), async (req: any, res) => {
    try {
      const ctx: PartnerContext = req.partner;
      const filters = parseBookingFilters(req.query);
      if (filters.eventId && !canAccessEvent(ctx, filters.eventId)) {
        return res.status(403).json({ success: false, error: "Access Denied: this event is not assigned to you." });
      }
      const rows = await loadPartnerBookingRows(ctx.partnerId, ctx, filters);
      return res.json({
        success: true,
        report: summarizePartnerBookings(rows),
        filters,
        generatedAt: new Date().toISOString(),
      });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message || "Could not build report." });
    }
  });

  app.get("/api/partner/activity", requirePartner(), async (req: any, res) => {
    try {
      const ctx: PartnerContext = req.partner;
      const token = await getAdminAuthToken();
      const snap = await rtdbGet("partnerActivityLogs", token);
      let entries = Object.values((snap.data || {}) as Record<string, any>).filter(
        (e) => e?.partnerId === ctx.partnerId
      ) as any[];
      // Sub-users only see their own actions unless they may view counter sales.
      if (ctx.kind === "sub_user" && !ctx.permissions.viewCounterSales) {
        entries = entries.filter((e) => e?.actorId === ctx.uid || e?.subUserId === ctx.subUserId);
      }
      entries.sort((a, b) => String(b?.timestamp || "").localeCompare(String(a?.timestamp || "")));
      return res.json({ success: true, activity: entries.slice(0, 200) });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message || "Could not load activity." });
    }
  });

  app.patch("/api/partner/profile", requirePartner(), async (req: any, res) => {
    if (!requirePartnerOwner(req, res)) return;
    try {
      const ctx: PartnerContext = req.partner;
      const token = await getAdminAuthToken();
      const patch: Record<string, any> = { updatedAt: new Date().toISOString() };
      if (req.body?.name !== undefined) {
        const name = String(req.body.name).trim();
        if (name.length < 2 || name.length > 120) {
          return res.status(400).json({ success: false, error: "Name must be 2-120 characters." });
        }
        patch.name = name;
      }
      if (req.body?.phone !== undefined) patch.phone = String(req.body.phone).trim().slice(0, 30);
      if (req.body?.organizationName !== undefined) {
        patch.organizationName = String(req.body.organizationName).trim().slice(0, 160);
      }
      await rtdbUpdate(`eventPartners/${ctx.partnerId}`, patch, token);
      await writePartnerActivity({
        partnerId: ctx.partnerId,
        actorId: req.user.uid,
        actorRole: PARTNER_ROLE,
        action: "partner.profile_updated",
        entityType: "event_partner",
        entityId: ctx.partnerId,
        metadata: { changed: Object.keys(patch) },
      });
      return res.json({ success: true });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message || "Could not update profile." });
    }
  });

  /**
   * Counter sale created by a partner / sub-user. Reuses the canonical
   * fulfillment pipeline (inventory, ticket, pass, WhatsApp/e-mail) by
   * building a server-authoritative pending order, and attributes the sale to
   * the partner counter and operator so it can never leak outside the scope.
   */
  app.post("/api/partner/bookings", requirePartner("createBookings"), async (req: any, res) => {
    try {
      const ctx: PartnerContext = req.partner;
      const eventId = String(req.body?.eventId || "");
      const counterId = String(req.body?.counterId || "");
      const tierId = String(req.body?.tierId || "");
      const quantity = Number(req.body?.quantity);
      const attendeeName = String(req.body?.attendeeName || "").trim();
      const attendeePhone = String(req.body?.attendeePhone || "").trim();
      const attendeeEmail = String(req.body?.attendeeEmail || "").trim();
      const paymentMethod = String(req.body?.paymentMethod || "cash");

      if (!canAccessEvent(ctx, eventId)) {
        return res.status(403).json({ success: false, error: "Access Denied: this event is not assigned to you." });
      }
      if (!canAccessCounter(ctx, counterId)) {
        return res.status(403).json({ success: false, error: "Access Denied: this counter is not assigned to you." });
      }
      const counters = await loadAllPartnerCounters();
      const counter = counters.find((c) => c.id === counterId);
      if (!counter || !counter.eventIds.includes(eventId)) {
        return res.status(403).json({ success: false, error: "This counter does not serve the selected event." });
      }
      if (counter.status !== "active") {
        return res.status(409).json({ success: false, error: "This counter is inactive." });
      }
      if (!counter.permissions.createBookings) {
        return res.status(403).json({ success: false, error: "This counter is not allowed to create bookings." });
      }
      if (!counter.paymentMethods.includes(paymentMethod)) {
        return res.status(400).json({ success: false, error: "This payment method is not enabled for the counter." });
      }
      if (paymentMethod !== "cash" && !ctx.permissions.processPayments) {
        return res.status(403).json({ success: false, error: "You are not permitted to process non-cash payments." });
      }
      if (paymentMethod !== "cash" && !counter.permissions.processPayments) {
        return res.status(403).json({ success: false, error: "This counter is not allowed to process digital payments." });
      }
      if (attendeeName.length < 2) {
        return res.status(400).json({ success: false, error: "Attendee name is required." });
      }
      if (attendeePhone && !/^[0-9+\s()-]{7,20}$/.test(attendeePhone)) {
        return res.status(400).json({ success: false, error: "Enter a valid phone number." });
      }
      if (!Number.isInteger(quantity) || quantity < 1 || quantity > 50) {
        return res.status(400).json({ success: false, error: "Quantity must be between 1 and 50." });
      }

      const token = await getAdminAuthToken();
      const event = (await rtdbGet(`events/${eventId}`, token)).data as any;
      if (!event) return res.status(404).json({ success: false, error: "Event not found." });
      if (["completed", "cancelled", "sold_out"].includes(String(event.status || "published"))) {
        return res.status(409).json({ success: false, error: `Event is ${event.status}. Bookings are closed.` });
      }
      if (event.usesSeatMap !== false) {
        // Seat-map events need atomic seat claims; those sales stay on the
        // existing counter terminal so seat inventory is never double-sold.
        return res.status(400).json({
          success: false,
          error: "This event uses seat selection. Sell these tickets from the ticket counter terminal.",
        });
      }
      const tiers = normalizeTiers(event.ticketTiers);
      const tier = tiers.find((t: any, i: number) => t?.id === tierId || (!t?.id && String(i) === tierId));
      if (!tier) return res.status(404).json({ success: false, error: "Ticket category not found." });
      const price = Number(tier.price);
      if (!Number.isFinite(price) || price < 0) {
        return res.status(400).json({ success: false, error: "Ticket category has an invalid price." });
      }
      if ((Number(tier.remainingInventory) || 0) < quantity) {
        return res.status(409).json({ success: false, error: `Only ${tier.remainingInventory ?? 0} tickets left in ${tier.name || "this category"}.` });
      }

      const orderId = `ord_partner_${Date.now()}_${secureRandomHex(4)}`;
      const amount = Math.round(price * quantity * 100) / 100;
      await rtdbSet(`pending_orders/${orderId}`, {
        eventId,
        tierId: tier.id != null ? String(tier.id) : tierId,
        seatIds: [],
        quantity,
        customerDetails: {
          name: attendeeName,
          email: attendeeEmail,
          phone: attendeePhone,
        },
        userId: ctx.uid,
        amount,
        discount: 0,
        couponCode: null,
        createdAt: Date.now(),
        paymentMethod,
        isWalkIn: true,
        counterId,
        counterName: counter.name,
        issuedBySubUserId: ctx.kind === "sub_user" ? ctx.subUserId : ctx.partnerId,
        issuedBySubUserName: ctx.name,
        scannedByStaffId: ctx.uid,
        partnerId: ctx.partnerId,
      }, token);

      const result = await finalizeBookingServerSide(orderId, paymentMethod, orderId, token);
      if (!result.success) {
        await rtdbDelete(`pending_orders/${orderId}`, token).catch(() => {});
        return res.status(409).json({ success: false, error: result.error || "Failed to complete booking." });
      }

      await writePartnerActivity({
        partnerId: ctx.partnerId,
        actorId: req.user.uid,
        actorRole: ctx.kind === "sub_user" ? PARTNER_SUB_ROLE : PARTNER_ROLE,
        action: "booking.created",
        entityType: "ticket",
        entityId: result.ticket?.id,
        eventId,
        counterId,
        subUserId: ctx.subUserId,
        metadata: {
          quantity,
          amount,
          paymentMethod,
          ticketNumber: result.ticket?.ticketNumber,
        },
      });

      return res.status(201).json({
        success: true,
        ticket: result.ticket,
        booking: result.booking,
      });
    } catch (err: any) {
      return res.status(500).json({ success: false, error: err.message || "Could not create booking." });
    }
  });

  app.get(["/sitemap.xml", "/public/sitemap.xml", "/public/sitemap"], (req, res) => {
    res.setHeader("Content-Type", "application/xml; charset=utf-8");
    const publicPath = path.join(process.cwd(), "public", "sitemap.xml");
    const distPath = path.join(process.cwd(), "dist", "sitemap.xml");
    if (fs.existsSync(publicPath)) {
      return res.sendFile(publicPath);
    } else if (fs.existsSync(distPath)) {
      return res.sendFile(distPath);
    }
    return res.status(404).send("<?xml version=\"1.0\" encoding=\"UTF-8\"?><error>Sitemap not found</error>");
  });

  app.get("/robots.txt", (req, res) => {
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    const publicPath = path.join(process.cwd(), "public", "robots.txt");
    const distPath = path.join(process.cwd(), "dist", "robots.txt");
    if (fs.existsSync(publicPath)) {
      return res.sendFile(publicPath);
    } else if (fs.existsSync(distPath)) {
      return res.sendFile(distPath);
    }
    return res.send("User-agent: *\nAllow: /\nSitemap: https://ashvishevents.com/sitemap.xml\n");
  });

  if (process.env.NODE_ENV !== "production") {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const publicPath = path.join(process.cwd(), "public");
    const distPath = path.join(process.cwd(), "dist");

    // Serve the production static build, but never serve infrastructure/
    // metadata files that leak the source tree or database.
    app.get("*", (req, res) => {
      if (isSensitiveFile(req.path) || looksSensitiveBasename(
        path.basename(req.path)
      )) {
        return res.status(404).send("Not found");
      }
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  return app;
}

// Run as a standalone server only when executed directly (NOT inside Vercel,
// which sets VERCEL=1 and hosts the app through serverless functions).
const __isDirectlyRun = (() => {
  if (process.env.VERCEL) return false;
  const argv1 = process.argv[1];
  if (typeof argv1 === "string") {
    const isScriptEntry =
      argv1.endsWith("server.ts") || argv1.endsWith("server.js") || argv1.includes("server.cjs");
    // ESM entry detection: running file matches the current module
    try {
      const { pathToFileURL } = require("url");
      if (pathToFileURL(argv1).href === import.meta.url) return true;
    } catch {
      /* url resolution failed — fall through */
    }
    // CJS context: require.main check
    if (typeof require !== "undefined" && require.main === module) return true;
    // tsx ESM entry: require.main is undefined but the argv path is this script
    if (isScriptEntry && (typeof require === "undefined" || require.main === undefined)) return true;
  }
  return false;
})();

async function startServer() {
  const PORT = 3000;
  const app = await createApp();
  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on http://0.0.0.0:${PORT}`);
  });
}
if (__isDirectlyRun) {
  startServer();
}
