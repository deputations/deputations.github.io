// ============================================================================
// Edge Function: extract
// Pulls a source (PDF in Storage, or a URL), sends it to Gemini, and inserts
// the extracted deputation vacancies as DRAFT rows for admin review.
//
// Invoked by admin-ingest.js after an upload:
//   POST /functions/v1/extract   { "ingest_job_id": "<uuid>" }
//   Authorization: Bearer <admin's supabase access token>
//
// Secrets required (supabase secrets set ...):
//   GEMINI_API_KEY        — Google AI Studio key
//   GEMINI_MODEL          — optional, default 'gemini-2.5-flash'
// SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY are injected automatically.
// ============================================================================

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { PDFDocument } from "https://esm.sh/pdf-lib@1.17.1";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const GEMINI_API_KEY = Deno.env.get("GEMINI_API_KEY")!;
const GEMINI_MODEL = Deno.env.get("GEMINI_MODEL") ?? "gemini-2.5-flash";
// Fallback providers (used when Gemini's free 20/day quota is exhausted).
const MISTRAL_KEY = Deno.env.get("MISTRAL_API_KEY") ?? "";
const MISTRAL_MODEL = Deno.env.get("MISTRAL_MODEL") ?? "mistral-large-latest";
const OPENROUTER_KEY = Deno.env.get("OPENROUTER_API_KEY") ?? "";
const OPENROUTER_MODEL = Deno.env.get("OPENROUTER_MODEL") ?? "google/gemma-4-31b-it:free";
// Apps Script web app that stores PDFs in your Google Drive and returns a link.
const APPS_SCRIPT_URL = Deno.env.get("APPS_SCRIPT_URL") ?? "";

// Store a PDF in Google Drive via the Apps Script proxy; returns a public view
// URL, or null on any failure (caller then falls back to Supabase storage).
async function storeToDrive(base64: string, filename: string): Promise<string | null> {
  if (!APPS_SCRIPT_URL) return null;
  try {
    const r = await fetch(APPS_SCRIPT_URL, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "drive_store", file_base64: base64, filename }),
    });
    if (!r.ok) return null;
    const d = await r.json();
    return d?.ok && d.url ? d.url : null;
  } catch { return null; }
}

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, "Content-Type": "application/json" },
  });
}

// ---- the structured shape we ask Gemini to return -------------------------
const VACANCY_ITEM = {
  type: "object",
  properties: {
    is_deputation: { type: "boolean" },
    ministry: { type: "string" },
    department: { type: "string" },
    organisation: { type: "string" },
    post_name: { type: "string" },
    level: { type: "string" },
    location_city: { type: "string" },
    location_state: { type: "string" },
    req_level1: { type: "string" },
    req_level2: { type: "string" },
    min_years_experience: { type: "string" },
    min_years_experience2: { type: "string" },
    eligibility_tiers: {
      type: "array",
      items: {
        type: "object",
        properties: {
          level: { type: "string" },
          min_years: { type: "string" },
        },
      },
    },
    no_of_posts: { type: "string" },
    deputation_period_years: { type: "string" },
    deputation_type: { type: "string" },
    notification_date: { type: "string" },
    last_date_to_apply: { type: "string" },
    official_notification_link: { type: "string" },
    application_form_link: { type: "string" },
    source_website: { type: "string" },
    organisation_type: { type: "string" },
    functional_area: { type: "string" },
    essential_qualification: { type: "string" },
    detailed_eligibility: { type: "string" },
    additional_details: { type: "string" },
    eligible_service: { type: "string" },
    mode_of_application: { type: "string" },
    tags_keywords: { type: "string" },
    source_page: { type: "string" },
    confidence: { type: "string", enum: ["high", "medium", "low"] },
  },
  required: ["post_name", "is_deputation", "confidence"],
};

const RESPONSE_SCHEMA = { type: "array", items: VACANCY_ITEM };

const BASE_RULES = `
Return ONE row per (post × location/bench × pay level). If an advertisement
lists a post available at several benches/cities or several levels, expand it
into multiple rows — never collapse them.
location_city / location_state = the place of posting of THIS post. When the
advertisement names no place of posting for the post, use the city and state
of the office address, or of the address applications are to be sent to
(correspondence address), printed in the advertisement. Only when the
advertisement gives neither, return "" for both (the site then places the post
where the other posts of the notification are, else at New Delhi).
Dates MUST be ISO format yyyy-mm-dd. NEVER return dd-mm-yyyy or
dd/mm/yyyy — even if the source PDF prints the date that way. The database
column is text with no format coercion, so a returned '06-10-2026' will be
misread by the admin date picker as 10 June 2026 instead of 6 October 2026
(a bug that contaminated ~430 rows before migration 0023 fixed them).
Convert DD-MM-YYYY to YYYY-MM-DD at extraction time. notification_date is
when the notification/circular was PUBLISHED (Employment News issue date
or the date printed on the circular). last_date_to_apply is the deadline
for RECEIVING applications. They MUST be ordered: notification_date
strictly precedes last_date_to_apply (typically 30-90 days apart).
If the ad says applications are due "within N days" / "N days from the
date of this notification/advertisement", COMPUTE last_date_to_apply by
adding N days to notification_date and return the computed ISO date.
Rows with notification_date >= last_date_to_apply are auto-swapped
server-side; rows that still fail validation after the swap are
flagged for human review.
"level" and "req_level1" are the Pay Matrix level as a string — digits with an
optional A suffix where the matrix says so (e.g. "12", "13A"). No other text.
"eligibility_tiers" is the list of feeder grades the post is open to. A deputation
post is usually open to officers from one OR MORE pay levels, each with its own
minimum service. Return one entry per feeder grade as {"level","min_years"} where
level is the Pay Matrix level string ("10", or "13A" where the matrix says so)
and min_years is the required years
of regular service AT THAT LEVEL (string, "0" for an analogous-post / no-minimum
tier). Example — a Level-11 post worded "(i) analogous; OR (ii) Level-10 with 3
years; OR (iii) Level-8 with 5 years" becomes:
  [{"level":"11","min_years":"0"},{"level":"10","min_years":"3"},{"level":"8","min_years":"5"}]
Always include the analogous tier (the post's own level, min_years "0") when the
ad says "holding analogous posts". Still ALSO fill req_level1/req_level2 and
min_years_experience/min_years_experience2 with the first two tiers for backward
compatibility. If only one grade is eligible, return a single-entry array.
"source_page" = the PDF page number where this advertisement appears, as a string.
Also capture, when present:
- ministry: the standard Government of India ministry, WITHOUT the "Ministry of" /
  "Department of" prefix (e.g. "Agriculture and Farmers Welfare", "Home Affairs",
  "Personnel, Public Grievances and Pensions").
- organisation_type: EXACTLY one of: "Ministry", "Department",
  "Attached and Subordinate Offices", "Constitutional Bodies", "Statutory Bodies",
  "Autonomous Bodies", "Central Public Sector Enterprises (CPSEs)".
- application_form_link: URL of the application form/proforma, if a link is given.
- source_website: the organisation's website URL, if mentioned.
- functional_area: a short summary of the job description / duties / nature of work
  (a sentence or two), if the ad describes them.
- detailed_eligibility: COPY VERBATIM the complete eligibility / qualification
  conditions block exactly as printed in the source for THIS post (feeder grades &
  pay levels, essential and desirable qualifications, experience, and age limit).
  Do NOT paraphrase, summarise, translate, or reorder; preserve the original wording
  and clause numbering. One block per post row.
  When the source separates these conditions into LABELLED sections (e.g. "Eligibility
  / Essential Criteria", "Desirable Criteria", "Experience", "Age Limit",
  "Qualification"), preserve each label as its own subheading line wrapped in double
  asterisks — e.g. **Essential Criteria** — placed on its own line, immediately
  followed by that section's verbatim text, with a blank line between sections. Use
  the source's OWN label wording; do NOT invent headings. If the source is a single
  unlabelled paragraph, return it as-is without adding any heading. Return "" if the
  ad states no such conditions.
- additional_details: any other important information about THIS post that is not
  captured by the other fields — e.g. special instructions, relaxations, age/fee
  concessions, reservations, number/category of posts breakup, contact details, or
  miscellaneous remarks/notes/conditions printed in the ad. Copy the relevant text;
  preserve wording. Do NOT duplicate eligibility/qualification text already placed in
  detailed_eligibility/essential_qualification. Return "" if there is nothing extra.
If you cannot determine a field, return an empty string "".
Set confidence to "high" only when the post, level, location and a date are all
clearly stated; otherwise "medium" or "low".

Output ONLY a JSON array (no prose, no markdown fences). Each object MUST use
EXACTLY these keys (empty string "" when unknown):
{"is_deputation","ministry","department","organisation","organisation_type","post_name","level","req_level1","req_level2","min_years_experience","min_years_experience2","eligibility_tiers","location_city","location_state","no_of_posts","deputation_period_years","deputation_type","notification_date","last_date_to_apply","official_notification_link","application_form_link","source_website","essential_qualification","detailed_eligibility","additional_details","eligible_service","mode_of_application","functional_area","tags_keywords","source_page","confidence"}
`;

const PROMPTS: Record<string, string> = {
  notification: `You are extracting Government of India DEPUTATION vacancies from a single
official notification / vacancy circular PDF. Extract EVERY post named in the document.
If it is an EXTENSION, CORRIGENDUM, or REMINDER that references an earlier circular,
STILL extract the post(s) it names using whatever details are present (e.g. the
extended last date, the referenced notification date). Treat posts as deputation
(is_deputation=true) unless the document clearly says otherwise. Return [] only if no
post is named anywhere in the document.
${BASE_RULES}`,

  employment_news: `You are extracting Government of India DEPUTATION vacancies from the weekly
"Employment News" newspaper PDF. It contains MANY unrelated advertisements.
INCLUDE a post ONLY if it is open on DEPUTATION or DEPUTATION/ABSORPTION basis
(also "deputation including short-term contract" / "deputation (ISTC)").
EXCLUDE direct recruitment, contract/tenure engagement, walk-in interviews,
apprenticeships, and absorption-only posts. Set is_deputation=false for any
row you are unsure about rather than guessing.
${BASE_RULES}`,

  url: `You are extracting Government of India DEPUTATION vacancies from the text of a
web page describing a recruitment/notification. Extract every advertised post
open on deputation or deputation/absorption basis.
${BASE_RULES}`,
};

// ---- helpers ---------------------------------------------------------------
function toBase64(bytes: Uint8Array): string {
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

function fromBase64(b64: string): Uint8Array {
  const clean = b64.includes(",") ? b64.split(",")[1] : b64; // strip data: prefix
  const bin = atob(clean);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

// Split a PDF into page-range chunks (base64). Used for the big Employment News
// issue so each slice is small enough for the model to read carefully — higher
// recall than one giant pass. Small PDFs return a single chunk.
async function splitPdfToBase64(bytes: Uint8Array, pagesPerChunk: number): Promise<string[]> {
  let src;
  try {
    src = await PDFDocument.load(bytes, { ignoreEncryption: true });
  } catch {
    return [toBase64(bytes)]; // unparseable -> fall back to whole document
  }
  const total = src.getPageCount();
  if (total <= pagesPerChunk) return [toBase64(bytes)];
  const chunks: string[] = [];
  for (let start = 0; start < total; start += pagesPerChunk) {
    const doc = await PDFDocument.create();
    const idxs: number[] = [];
    for (let p = start; p < Math.min(start + pagesPerChunk, total); p++) idxs.push(p);
    const pages = await doc.copyPages(src, idxs);
    pages.forEach((pg) => doc.addPage(pg));
    chunks.push(toBase64(await doc.save()));
  }
  return chunks;
}

// Pay levels: 1–18 plus the exceptional "13A" (between 13 and 14).
//   levelTok  → canonical token string: "13", "13A" (what we STORE)
//   levelRank → comparable number: "13A" → 13.5 (what we SORT/COMPARE by)
// The A suffix needs a word boundary so "13 and above" stays "13".
const LEVEL_RX = /(\d+)([\s-]*A\b)?/;
const levelTok = (v: unknown): string => {
  const m = String(v ?? "").trim().toUpperCase().match(LEVEL_RX);
  return m ? m[1] + (m[2] ? "A" : "") : "";
};
const levelRank = (v: unknown): number | null => {
  const m = String(v ?? "").trim().toUpperCase().match(LEVEL_RX);
  return m ? parseInt(m[1], 10) + (m[2] ? 0.5 : 0) : null;
};

// Normalise the model's eligibility_tiers into a clean [{level, min_years}]
// array — level stored as the TOKEN string ("13A") so nothing is mangled.
// Falls back to the legacy req_level1/2 + min_years fields when the model
// didn't return tiers. One tier per level (lowest min_years wins), sorted by
// rank descending.
function normalizeTiers(it: any): Array<{ level: string; min_years: number }> {
  const toYears = (v: unknown) => {
    const m = String(v ?? "").match(/\d+/);
    return m ? parseInt(m[0], 10) : 0;
  };
  let raw: any[] = Array.isArray(it?.eligibility_tiers) ? it.eligibility_tiers : [];
  let tiers = raw
    .map((t) => ({ level: levelTok(t?.level), min_years: toYears(t?.min_years) }))
    .filter((t) => t.level);
  if (!tiers.length) {
    const l1 = levelTok(it?.req_level1) || levelTok(it?.level);
    if (l1) tiers.push({ level: l1, min_years: toYears(it?.min_years_experience) });
    const l2 = levelTok(it?.req_level2);
    if (l2) tiers.push({ level: l2, min_years: toYears(it?.min_years_experience2) });
  }
  const byLevel = new Map<string, { level: string; min_years: number }>();
  for (const t of tiers) {
    const prev = byLevel.get(t.level);
    if (!prev || t.min_years < prev.min_years) byLevel.set(t.level, t);
  }
  return [...byLevel.values()].sort((a, b) => (levelRank(b.level) ?? 0) - (levelRank(a.level) ?? 0));
}

// ---------------------------------------------------------------------------
// Smart duplicate-merge helpers.
// NOTE: keysOf/smartMerge are mirrored in admin-ingest.js — keep them in sync.
// Content columns that participate in the merge/diff (provenance + metadata
// columns are handled separately). detailed_eligibility rides in raw_extraction.
// ---------------------------------------------------------------------------
const CONTENT_FIELDS = [
  "ministry", "min_code", "department", "organisation", "organisation_type",
  "post_name", "level", "level_text", "location_city", "location_state",
  "req_level1", "req_level2", "min_years_experience", "min_years_experience2",
  "eligibility_tiers", "no_of_posts", "deputation_period_years", "deputation_type",
  "notification_date", "last_date_to_apply", "official_notification_link",
  "application_form_link", "source_website", "functional_area",
  "essential_qualification", "additional_details", "eligible_service", "mode_of_application", "tags_keywords",
];

const normPart = (s: unknown) =>
  String(s ?? "").replace(/[^a-zA-Z0-9]+/g, " ").trim().toLowerCase();
// Keeps the A of "13A" (lowercased) — MUST stay byte-identical to the SQL in
// migrations 0002/0006/0008: lower(regexp_replace(level, '[^0-9Aa]', '', 'g'))
const normLevel = (s: unknown) => String(s ?? "").replace(/[^0-9Aa]/g, "").toLowerCase();

// Replicates the generated dedup_key (0002) and match_key (0006) exactly.
//   matchKey  = org|post|city|level   (= DB match_key)
//   emptyKey  = org|post|city|        (the empty-level row of the same post)
//   prefix    = org|post|city         (level-free grouping, code-only)
// We look up matchKey + emptyKey so a level-bearing re-upload also finds a live
// row whose level is blank; level still discriminates via lvlCompat (below).
function keysOf(row: any): { prefix: string; matchKey: string; emptyKey: string; dedupKey: string } {
  const org = normPart(row.organisation), post = normPart(row.post_name), city = normPart(row.location_city);
  const lvl = normLevel(row.level), date = String(row.notification_date ?? "").toLowerCase();
  const prefix = `${org}|${post}|${city}`;
  return { prefix, matchKey: `${prefix}|${lvl}`, emptyKey: `${prefix}|`, dedupKey: `${prefix}|${lvl}|${date}` };
}
// ---------------------------------------------------------------------------
// Date sanity. The LLM extraction occasionally returns notification_date and
// last_date_to_apply swapped (the day from LD leaks into ND; the month comes
// from the source category) — surfaced on 2026-08-23 when ~50 rows rendered
// future "Notification Dates" on the public dashboard.
//
// Two invariants hold for every live vacancy:
//   1. notification_date <= today (a notification can't be in the future)
//   2. notification_date <  last_date_to_apply (notify strictly precedes close)
//
// If both dates parse to ISO and one of these fails, we try a swap
// (ND/LD might genuinely have been inverted by the LLM). If the swap
// doesn't satisfy both, we clear both and surface a flag so the row
// goes to Review as "needs human eyes" instead of silently shipping.
// ---------------------------------------------------------------------------
function parseIsoDate(s: unknown): Date | null {
  const t = String(s ?? "").trim();
  // Accept strict ISO first ('2026-10-06'). Also accept DD-MM-YYYY and
  // DD/MM/YYYY for legacy DD-first Indian Government notifications (e.g.
  // '06-10-2026' printed on the circular but '2026-10-06' is the intent).
  // Two occurrences of this pattern landed ~430 approved rows in Supabase
  // with day/month swapped before the JSON was repaired by f660495; the
  // validateAndFixDates gate below cannot detect a swap if the parser
  // returns null on these inputs.
  let m: RegExpMatchArray | null;
  if ((m = t.match(/^(\d{4})-(\d{2})-(\d{2})$/))) {
    const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
    return Number.isNaN(d.getTime()) ? null : d;
  }
  if ((m = t.match(/^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2,4})$/))) {
    const day = +m[1], mo = +m[2], yr = m[3].length === 2 ? 2000 + +m[3] : +m[3];
    const d = new Date(Date.UTC(yr, mo - 1, day));
    return Number.isNaN(d.getTime()) ? null : d;
  }
  return null;
}
function toIsoDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}
// Expiry gate: a candidate whose last_date_to_apply is a reliably-parsable date
// strictly in the past is already closed when ingested — it would enter the
// Review queue only to sit there expired (see the 2026-11-30 expired-draft
// cleanup). Only reliably-parsed dates trip it: an empty/ambiguous deadline is
// KEPT and left to a human, and a deadline of TODAY still counts as live.
function isExpiredDeadline(ld: unknown, now: Date = new Date()): boolean {
  const d = parseIsoDate(ld);
  if (!d) return false;
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) < today;
}
function validateAndFixDates(
  it: { notification_date?: string; last_date_to_apply?: string },
  now: Date = new Date(),
): { ok: boolean; reason?: string; flagged?: boolean } {
  const nd = parseIsoDate(it.notification_date);
  const ld = parseIsoDate(it.last_date_to_apply);
  // Either missing — can't validate. Leave alone.
  if (!nd && !ld) return { ok: true };
  if (!nd || !ld) return { ok: true }; // partial data; let Review handle
  const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  // Try the natural order first.
  if (nd <= ld && nd <= today) return { ok: true };
  // Try swap (LLM inverted ND/LD).
  if (ld <= nd && ld <= today) {
    it.notification_date = toIsoDate(ld);
    it.last_date_to_apply = toIsoDate(nd);
    return { ok: true, reason: "swapped" };
  }
  // Try swap when only the "ND > today" invariant fails (close date still ok).
  if (nd > today && ld <= today && ld < nd) {
    it.notification_date = toIsoDate(ld);
    it.last_date_to_apply = toIsoDate(nd);
    return { ok: true, reason: "swapped-future-nd" };
  }
  // Both invariants fail and swap doesn't help. Flag for human review.
  // Don't mutate — let the row reach Review with a low confidence and a clear
  // "date-mismatch" flag the admin can correct from the source PDF.
  return { ok: false, flagged: true };
}

// Levels are compatible when equal, or when either side is blank (unknown).
const lvlCompat = (a: unknown, b: unknown) => {
  const x = normLevel(a), y = normLevel(b); return !x || !y || x === y;
};

const isEmptyVal = (v: unknown) =>
  v === null || v === undefined || (Array.isArray(v) ? v.length === 0 : String(v).trim() === "");
const sameVal = (a: unknown, b: unknown) =>
  (Array.isArray(a) || Array.isArray(b))
    ? JSON.stringify(a ?? null) === JSON.stringify(b ?? null)
    : String(a ?? "").trim() === String(b ?? "").trim();

// Fill blanks + overwrite a field only when the candidate has a non-empty value
// that differs; never blanks out existing data. Returns the patch of changed
// fields (not the whole row) so generated columns are never written.
function smartMerge(existing: any, candidate: any): { patch: any; diff: any; changed: boolean } {
  const patch: any = {}; const diff: any = {};
  for (const f of CONTENT_FIELDS) {
    if (!isEmptyVal(candidate[f]) && !sameVal(candidate[f], existing[f])) {
      patch[f] = candidate[f]; diff[f] = { old: existing[f] ?? "", new: candidate[f] };
    }
  }
  // An official circular (notification) supersedes EN/tip as the row's provenance.
  if (candidate.source_type === "notification") {
    for (const f of ["source_type", "source_category", "source_file_url"]) {
      if (!isEmptyVal(candidate[f]) && !sameVal(candidate[f], existing[f])) {
        patch[f] = candidate[f]; diff[f] = { old: existing[f] ?? "", new: candidate[f] };
      }
    }
    if (candidate.raw_extraction) patch.raw_extraction = candidate.raw_extraction;
  }
  return { patch, diff, changed: Object.keys(diff).length > 0 };
}

function minCodeFromMinistry(ministry: string): string {
  const cleaned = (ministry || "")
    .replace(/ministry of|department of|govt\.? of india|government of india/gi, "")
    .replace(/[^A-Za-z ]/g, " ")
    .trim();
  const words = cleaned.split(/\s+/).filter(Boolean);
  const code = words.map((w) => w[0].toUpperCase()).join("").slice(0, 5);
  return code || "DEP";
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function parseItems(text: string) {
  try {
    return JSON.parse(text);
  } catch {
    const m = text.match(/\[[\s\S]*\]/); // strip ```json fences etc.
    return m ? JSON.parse(m[0]) : [];
  }
}

type Src = { pdfBase64?: string; text?: string };

function postNameOf(it: any): string {
  return String(it?.post_name ?? it?.post ?? it?.postName ?? it?.name ?? it?.Post ?? "").trim();
}

function asArray(out: any): any[] {
  if (Array.isArray(out)) return out;
  if (!out || typeof out !== "object") return [];
  // prefer a well-known key
  for (const k of ["vacancies", "posts", "rows", "items", "data", "results", "extracted"]) {
    if (Array.isArray(out[k])) return out[k];
  }
  // else the first array whose items look like vacancy objects
  const arrays = Object.values(out).filter(Array.isArray) as any[][];
  const withPost = arrays.find((a) => a.some((x) => x && typeof x === "object" && postNameOf(x)));
  return withPost ?? arrays[0] ?? [];
}

// ---- Gemini (native PDF, JSON schema). flash -> flash-lite, retry on overload ----
async function geminiCall(promptText: string, src: Src): Promise<any[]> {
  const parts: unknown[] = [{ text: promptText }];
  if (src.pdfBase64) parts.push({ inlineData: { mimeType: "application/pdf", data: src.pdfBase64 } });
  else if (src.text) parts.push({ text: src.text });
  const body = {
    contents: [{ role: "user", parts }],
    generationConfig: { temperature: 0, responseMimeType: "application/json", responseSchema: RESPONSE_SCHEMA },
  };
  const models = [GEMINI_MODEL, "gemini-2.5-flash-lite"].filter((m, i, a) => m && a.indexOf(m) === i);
  let lastErr = "gemini failed";
  for (const model of models) {
    for (let attempt = 0; attempt < 3; attempt++) {
      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${GEMINI_API_KEY}`,
        { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) },
      );
      if (res.ok) return asArray(parseItems((await res.json())?.candidates?.[0]?.content?.parts?.[0]?.text ?? "[]"));
      lastErr = `Gemini ${res.status} (${model})`;
      if (res.status === 429) break;                  // quota — next model / provider
      if (res.status === 503 || res.status === 500) { await sleep(1200 * (attempt + 1)); continue; }
      break;
    }
  }
  throw new Error(lastErr);
}

// ---- Mistral: OCR the PDF to text (handles searchable AND scanned), then
// extract structured JSON from that text. (document_url chat was unreliable.) ----
async function mistralCall(promptText: string, src: Src): Promise<any[]> {
  if (!MISTRAL_KEY) throw new Error("no mistral key");
  const auth = { "Content-Type": "application/json", Authorization: `Bearer ${MISTRAL_KEY}` };
  let docText = src.text || "";
  if (src.pdfBase64) {
    const ocr = await fetch("https://api.mistral.ai/v1/ocr", {
      method: "POST", headers: auth,
      body: JSON.stringify({ model: "mistral-ocr-latest", document: { type: "document_url", document_url: `data:application/pdf;base64,${src.pdfBase64}` } }),
    });
    if (!ocr.ok) throw new Error(`Mistral OCR ${ocr.status}: ${(await ocr.text()).slice(0, 160)}`);
    const od = await ocr.json();
    docText = (od.pages ?? []).map((p: any) => p.markdown ?? "").join("\n\n");
  }
  if (!docText.trim()) throw new Error("mistral: no text from source");
  const res = await fetch("https://api.mistral.ai/v1/chat/completions", {
    method: "POST", headers: auth,
    body: JSON.stringify({
      model: MISTRAL_MODEL,
      messages: [{ role: "user", content: promptText + "\nReturn ONLY a JSON array.\n\nDOCUMENT:\n" + docText.slice(0, 120_000) }],
      response_format: { type: "json_object" }, temperature: 0,
    }),
  });
  if (!res.ok) throw new Error(`Mistral ${res.status}: ${(await res.text()).slice(0, 160)}`);
  return asArray(parseItems((await res.json())?.choices?.[0]?.message?.content ?? "[]"));
}

// ---- OpenRouter (TEXT only on the free tier — PDFs require a paid balance,
// and Gemini/Mistral already cover PDFs natively). Good for HTML/URL sources. ----
async function openrouterCall(promptText: string, src: Src): Promise<any[]> {
  if (!OPENROUTER_KEY) throw new Error("no openrouter key");
  if (!src.text) throw new Error("openrouter: free tier is text-only (PDF needs balance)");
  const res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json", Authorization: `Bearer ${OPENROUTER_KEY}`,
      "HTTP-Referer": "https://deputations.github.io", "X-Title": "Deputations",
    },
    body: JSON.stringify({
      model: OPENROUTER_MODEL,
      messages: [{ role: "user", content: promptText + "\nReturn ONLY a JSON array.\n\nWEB PAGE CONTENT:\n" + src.text }],
      temperature: 0,
    }),
  });
  if (!res.ok) throw new Error(`OpenRouter ${res.status}: ${(await res.text()).slice(0, 160)}`);
  return asArray(parseItems((await res.json())?.choices?.[0]?.message?.content ?? "[]"));
}

// Provider chain: Gemini -> Mistral -> OpenRouter. Each is tried when the prior
// fails (notably Gemini's 20/day quota). First success wins.
async function aiExtract(promptText: string, src: Src, used?: Set<string>): Promise<any[]> {
  const providers: Array<[string, (p: string, s: Src) => Promise<any[]>]> = [["gemini", geminiCall]];
  if (MISTRAL_KEY) providers.push(["mistral", mistralCall]);
  if (OPENROUTER_KEY) providers.push(["openrouter", openrouterCall]);
  let lastErr = "all providers failed";
  for (const [name, fn] of providers) {
    try { const out = await fn(promptText, src); used?.add(name); return out; }
    catch (e) { lastErr = `${name}: ${e}`; }
  }
  throw new Error(lastErr);
}

// ---- main ------------------------------------------------------------------
Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "POST only" }, 405);

  const admin = createClient(SUPABASE_URL, SERVICE_KEY);

  // --- authenticate caller and require admin ---
  const token = (req.headers.get("Authorization") ?? "").replace("Bearer ", "");
  const { data: userData } = await admin.auth.getUser(token);
  const email = userData?.user?.email ?? "";
  if (!email) return json({ error: "Not authenticated" }, 401);
  const { data: adminRow } = await admin
    .from("admins").select("email").ilike("email", email).maybeSingle();
  if (!adminRow) return json({ error: "Not authorised" }, 403);

  // --- get or create the job ---
  // Two modes:
  //   legacy : { ingest_job_id }                      -> use an existing job row
  //   inline : { source_type, source_label, filename, file_base64 }  (browser sends the PDF)
  //          : { source_type, source_label, source_url }              (URL)
  // Inline mode does the storage upload here (service role) so the browser never
  // needs storage permissions.
  let body: any = {};
  try { body = await req.json(); } catch { /* ignore */ }

  // --- health check: ping each provider (uses ~1 request each). ---
  if (body.healthcheck) {
    // dailyCap=true → a 429 means a real daily quota (Gemini). Otherwise a 429 is
    // usually a transient shared-pool rate-limit, so retry once before reporting.
    const ping = async (fn: () => Promise<Response>, dailyCap: boolean) => {
      try {
        let r = await fn();
        if (!r.ok && r.status === 429 && !dailyCap) { await sleep(1500); r = await fn(); }
        if (r.ok) return "ok";
        if (r.status === 429) return dailyCap ? "quota exhausted (resets daily)" : "busy — rate-limited (transient)";
        return `error ${r.status}`;
      } catch (e) { return "error: " + String(e).slice(0, 60); }
    };
    const gemini = await ping(() => fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${GEMINI_API_KEY}`,
      { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ contents: [{ parts: [{ text: "ping" }] }] }) }), true);
    const mistral = !MISTRAL_KEY ? "not configured" : await ping(() => fetch(
      "https://api.mistral.ai/v1/chat/completions",
      { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${MISTRAL_KEY}` }, body: JSON.stringify({ model: "mistral-small-latest", messages: [{ role: "user", content: "ping" }], max_tokens: 1 }) }), false);
    const openrouter = !OPENROUTER_KEY ? "not configured" : await ping(() => fetch(
      "https://openrouter.ai/api/v1/chat/completions",
      { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${OPENROUTER_KEY}` }, body: JSON.stringify({ model: OPENROUTER_MODEL, messages: [{ role: "user", content: "ping" }], max_tokens: 1 }) }), false);
    return json({ ok: true, gemini, mistral, openrouter });
  }

  // --- store-only mode: just save a PDF to storage (used by the paste flow so
  // the EN issue can be shown side-by-side in review). No Gemini call. ---
  if (body.store_only) {
    if (!body.file_base64) return json({ error: "file_base64 required" }, 400);
    let sfu = await storeToDrive(String(body.file_base64), String(body.filename || "source.pdf"));
    if (!sfu) {
      const bytes = fromBase64(String(body.file_base64));
      const safe = String(body.filename || "source.pdf").replace(/[^a-z0-9._-]/gi, "_");
      const path = `${Date.now()}_${safe}`;
      const up = await admin.storage.from("sources").upload(path, bytes, { contentType: "application/pdf" });
      if (up.error) return json({ error: "upload failed: " + up.error.message }, 500);
      sfu = path;
    }
    return json({ ok: true, path: sfu });
  }

  let job: any;
  let inlineBytes: Uint8Array | null = null;

  if (body.ingest_job_id) {
    const { data, error } = await admin.from("ingest_jobs").select("*").eq("id", body.ingest_job_id).single();
    if (error || !data) return json({ error: "Job not found" }, 404);
    job = data;
  } else {
    const source_type = String(body.source_type || "notification");
    const { data, error } = await admin.from("ingest_jobs").insert({
      source_type,
      source_label: body.source_label || "",
      source_url: body.source_url || null,
      created_by: email,
      status: "processing",
    }).select().single();
    if (error || !data) return json({ error: `could not create job: ${error?.message}` }, 500);
    job = data;

    if (body.file_base64) {
      inlineBytes = fromBase64(String(body.file_base64));
      const fname = String(body.filename || "source.pdf");
      let sfu = await storeToDrive(String(body.file_base64), fname); // Drive (5TB, public link)
      if (!sfu) {                                                    // fall back to Supabase storage
        const path = `${Date.now()}_${fname.replace(/[^a-z0-9._-]/gi, "_")}`;
        const upErr = (await admin.storage.from("sources").upload(path, inlineBytes, { contentType: "application/pdf" })).error;
        if (!upErr) sfu = path;
      }
      if (sfu) {
        await admin.from("ingest_jobs").update({ source_file_url: sfu }).eq("id", job.id);
        job.source_file_url = sfu;
      }
    }
  }

  await admin.from("ingest_jobs").update({ status: "processing" }).eq("id", job.id);

  try {
    const prompt = PROMPTS[job.source_type] ?? PROMPTS.notification;
    let pdfBytes: Uint8Array | null = null;
    let htmlText = "";   // used only for the non-PDF (HTML) URL case

    if (inlineBytes) {
      pdfBytes = inlineBytes;
    } else if (job.source_file_url) {
      // PDF stored in the 'sources' bucket; source_file_url holds the object path
      const { data: blob, error: dlErr } = await admin.storage
        .from("sources").download(job.source_file_url);
      if (dlErr || !blob) throw new Error(`download failed: ${dlErr?.message}`);
      pdfBytes = new Uint8Array(await blob.arrayBuffer());
    } else if (job.source_url) {
      const r = await fetch(job.source_url, {
        redirect: "follow",
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
          "Accept": "text/html,application/xhtml+xml,application/pdf,*/*",
        },
      });
      const ct = r.headers.get("content-type") ?? "";
      if (ct.includes("pdf") || job.source_url.toLowerCase().endsWith(".pdf")) {
        pdfBytes = new Uint8Array(await r.arrayBuffer());
        // keep a copy so review can show the PDF side-by-side and link to it
        try {
          let fname = (job.source_url.split("/").pop() || "source.pdf").split("?")[0]
            .replace(/[^a-z0-9._-]/gi, "_").slice(0, 80);
          if (!fname.toLowerCase().endsWith(".pdf")) fname += ".pdf";
          let sfu = await storeToDrive(toBase64(pdfBytes), fname);
          if (!sfu) {
            const path = `${Date.now()}_${fname}`;
            const up = await admin.storage.from("sources").upload(path, pdfBytes, { contentType: "application/pdf" });
            if (!up.error) sfu = path;
          }
          if (sfu) {
            await admin.from("ingest_jobs").update({ source_file_url: sfu }).eq("id", job.id);
            job.source_file_url = sfu;
          }
        } catch { /* keep going even if storage copy fails */ }
      } else {
        const html = await r.text();
        htmlText = html.replace(/<script[\s\S]*?<\/script>/gi, " ")
          .replace(/<style[\s\S]*?<\/style>/gi, " ")
          .replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").slice(0, 200_000);
      }
    } else {
      throw new Error("Job has neither source_file_url nor source_url");
    }

    // Gather raw model items. Employment News (big, noisy) is split into page
    // chunks extracted in parallel for higher recall; everything else is one pass.
    const used = new Set<string>();
    let items: any[] = [];
    if (pdfBytes && job.source_type === "employment_news") {
      const chunks = await splitPdfToBase64(pdfBytes, 8);
      const perChunk = await Promise.all(
        chunks.map((b64) => aiExtract(prompt, { pdfBase64: b64 }, used).catch(() => [])),
      );
      items = perChunk.flat();
    } else if (pdfBytes) {
      items = await aiExtract(prompt, { pdfBase64: toBase64(pdfBytes) }, used);
    } else {
      items = await aiExtract(prompt, { text: htmlText }, used);
    }

    // de-duplicate (chunk boundaries / repeated ads) by post+org+location+level
    const seen = new Set<string>();
    const kept = items.filter((it) => {
      if (!it) return false;
      const pn = postNameOf(it);
      if (!pn) return false;
      it.post_name = pn; // normalise alternate keys (post / name / …) to post_name
      // Only Employment News needs the deputation filter (it's a mixed newspaper).
      // Single notifications / circulars / URLs: keep every advertised post.
      // Employment News is mixed. Only an explicit affirmative answer may
      // create a deputation draft; missing or ambiguous values are excluded.
      if (job.source_type === "employment_news" && it.is_deputation !== true) return false;
      const key = [it.post_name, it.organisation, it.location_city, it.level, it.notification_date]
        .map((x: unknown) => String(x ?? "").toLowerCase().trim()).join("|");
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });

    const year = new Date().getFullYear();
    const rows = kept.map((it, i) => {
      const min_code = minCodeFromMinistry(it.ministry || "");
      const level = levelTok(it.level || it.req_level1 || "");   // keeps "13A"
      const seq = String(i + 1).padStart(3, "0");
      // See helper above (lines ~324–375): the LLM occasionally inverts the
      // two dates. Mutate `it` in place so the cleaned values land in the row,
      // then propagate any "flagged" verdict onto confidence so the row sorts
      // to the top of Review instead of silently shipping a future ND.
      const dateCheck = validateAndFixDates(it);
      const dateConfidence: string = dateCheck.flagged
        ? "low"
        : dateCheck.ok
          ? (it.confidence || "medium")
          : "low";
      return {
        vacancy_id: `${min_code}-${year}-L${level || "X"}-${seq}`,
        ministry: it.ministry || "",
        min_code,
        department: it.department || "",
        organisation: it.organisation || "",
        post_name: it.post_name || "",
        level: level,
        level_text: level ? `Level-${level}` : "",
        location_city: it.location_city || "",
        location_state: it.location_state || "",
        req_level1: levelTok(it.req_level1 || level || ""),
        req_level2: levelTok(it.req_level2 || ""),
        min_years_experience: it.min_years_experience || "",
        min_years_experience2: it.min_years_experience2 || "",
        eligibility_tiers: normalizeTiers(it),
        no_of_posts: (it.no_of_posts || "").toString(),
        deputation_period_years: (it.deputation_period_years || "").toString(),
        deputation_type: it.deputation_type || "",
        notification_date: it.notification_date || "",
        last_date_to_apply: it.last_date_to_apply || "",
        official_notification_link: it.official_notification_link || job.source_url ||
          (/^https?:\/\//i.test(job.source_file_url || "") ? job.source_file_url : "") || "",
        application_form_link: it.application_form_link || "",
        source_website: it.source_website || "",
        organisation_type: it.organisation_type || "",
        functional_area: it.functional_area || "",
        essential_qualification: it.essential_qualification || "",
        eligible_service: it.eligible_service || "",
        mode_of_application: it.mode_of_application || "",
        tags_keywords: it.tags_keywords || "",
        status: "draft",
        confidence: dateConfidence,
        source_type: job.source_type,
        source_category: job.source_label || "",
        source_file_url: job.source_file_url || job.source_url || "",
        ingest_job_id: job.id,
        raw_extraction: it,
      };
    });

    // ---- Expiry gate ------------------------------------------------------
    // validateAndFixDates() above already ran its swap fixes on `kept`, so a
    // parseable last_date strictly in the past is a genuinely closed cycle
    // (typically an old notice a monitor picked up late). Drop it instead of
    // queueing it as a doomed draft. Rows with a missing/unparseable deadline
    // pass through untouched for human review.
    let expiredDropped = 0;
    const liveRows = rows.filter((r) => {
      if (isExpiredDeadline(r.last_date_to_apply)) {
        expiredDropped += 1;
        return false;
      }
      return true;
    });
    // Exact key match -> auto-merge (update draft in place, or queue an update
    // for an approved/live row). Loose match (same org|post|city|level, other
    // date) -> a possible-duplicate suggestion. No match -> insert as draft.
    // Built from the expiry-gated liveRows (defined above), not the raw `rows`,
    // so closed cycles stay out of the dedupe/merge set too.
    const keyed = liveRows.map((r) => ({ r, ...keysOf(r) }));
    const lookupKeys = [...new Set(keyed.flatMap((k) => [k.matchKey, k.emptyKey]).filter(Boolean))];

    const selCols = ["id", "status", "dedup_key", "match_key", "source_type",
      "source_category", "source_file_url", ...CONTENT_FIELDS].join(",");
    const existing: any[] = [];
    for (let i = 0; i < lookupKeys.length; i += 100) {
      // rejected rows must NOT be merge targets (they'd silently absorb
      // re-imports while staying invisible) — mirrored in admin-ingest.js
      const { data, error } = await admin.from("vacancies")
        .select(selCols).neq("status", "rejected").in("match_key", lookupKeys.slice(i, i + 100));
      if (error) throw new Error(`match lookup failed: ${error.message}`);
      if (data) existing.push(...data);
    }
    // Group by level-free prefix so an empty-level live row and a level-bearing
    // re-upload of the same post land together; lvlCompat keeps real levels apart.
    const byPrefix = new Map<string, any[]>();
    for (const e of existing) {
      const p = keysOf(e).prefix;
      const a = byPrefix.get(p); if (a) a.push(e); else byPrefix.set(p, [e]);
    }
    // Same vacancy & cycle: equal notification dates (a blank date is a wildcard).
    const dnorm = (s: unknown) => String(s ?? "").trim().toLowerCase();
    const sameCycle = (a: unknown, b: unknown) => {
      const x = dnorm(a), y = dnorm(b); return !x || !y || x === y;
    };

    const toInsert: any[] = [];
    const draftPatches: Array<{ id: string; patch: any }> = [];
    const updateRows: any[] = [];
    let unchanged = 0;

    for (const { r, prefix } of keyed) {
      const pool = (byPrefix.get(prefix) ?? []).filter((e) => lvlCompat(e.level, r.level));
      const same = pool.filter((e) => sameCycle(e.notification_date, r.notification_date));
      // Prefer the live (approved) row so a re-upload enriches what's public,
      // never a stale draft duplicate.
      const target = same.find((e) => e.status === "approved") ?? same.find((e) => e.status !== "approved");
      if (target) {
        const { patch, diff, changed } = smartMerge(target, r);
        if (!changed) { unchanged++; continue; }
        if (target.status === "approved") {
          updateRows.push({
            target_id: target.id, kind: "update", proposed: patch, diff,
            source_type: r.source_type, source_category: r.source_category,
            source_file_url: r.source_file_url, confidence: r.confidence, ingest_job_id: r.ingest_job_id,
          });
        } else {
          draftPatches.push({ id: target.id, patch });
        }
        continue;
      }
      const other = pool.filter((e) => !sameCycle(e.notification_date, r.notification_date));
      if (other.length) {
        const dupTarget = other.find((e) => e.status === "approved") ?? other[0];
        const { diff } = smartMerge(dupTarget, r);
        updateRows.push({
          target_id: dupTarget.id, kind: "duplicate", proposed: r, diff,
          source_type: r.source_type, source_category: r.source_category,
          source_file_url: r.source_file_url, confidence: r.confidence, ingest_job_id: r.ingest_job_id,
        });
        continue;
      }
      toInsert.push(r);
    }

    let inserted = 0;
    if (toInsert.length) {
      const { data, error } = await admin.from("vacancies")
        .upsert(toInsert, { onConflict: "dedup_key", ignoreDuplicates: true })
        .select("id");
      if (error) throw new Error(`insert failed: ${error.message}`);
      inserted = data?.length ?? 0;
    }
    let draftUpdated = 0;
    for (const { id, patch } of draftPatches) {
      const { error } = await admin.from("vacancies").update(patch).eq("id", id);
      if (error) throw new Error(`draft update failed: ${error.message}`);
      draftUpdated++;
    }
    let updatesQueued = 0, duplicatesFlagged = 0;
    if (updateRows.length) {
      const { error } = await admin.from("vacancy_updates").insert(updateRows);
      if (error) throw new Error(`updates insert failed: ${error.message}`);
      updatesQueued = updateRows.filter((u) => u.kind === "update").length;
      duplicatesFlagged = updateRows.filter((u) => u.kind === "duplicate").length;
    }

    await admin.from("ingest_jobs")
      .update({ status: "done", rows_extracted: inserted, error: null })
      .eq("id", job.id);

    return json({
      ok: true,
      rows_extracted: inserted,
      draft_updated: draftUpdated,
      updates_queued: updatesQueued,
      duplicates_flagged: duplicatesFlagged,
      unchanged,
      candidates: items.length,
      // >0 means this source had closed cycles; the caller can say so instead
      // of reporting a silent "0 rows" for a notice that produced candidates.
      expired_dropped: expiredDropped,
      ingest_job_id: job.id,
      providers: [...used],
    });
  } catch (err) {
    await admin.from("ingest_jobs")
      .update({ status: "error", error: String(err) }).eq("id", job.id);
    return json({ error: String(err) }, 500);
  }
});
