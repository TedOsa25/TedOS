// Instagram-Akquise, halbautomatisch. Rein, kein Netz, keine Uhr.
//
// Ablauf (vom Gruender am 12.11.2026 festgelegt, am 06.12.2026 erweitert):
//   1. Werktags morgens, mittags und abends je eine Charge recherchierter
//      Reinigungs- und Facility-Firmen vorschlagen, bewertet, ohne Dubletten.
//   2. Charge freigeben -> Claude folgt in der laufenden Chrome-Sitzung
//      (IG-Runde), langsam. Ohne Freigabe kein `gefolgt`.
//   3. Wer zurueckfolgt, bekommt die Danke-Nachricht nur nach eigener Freigabe
//      je Kontakt (seit 06.12., vorher ohne Einzelfreigabe).
// Kein Bot: Instagram verbietet automatisches Folgen und Nachrichten. Hier wird
// nur geplant, gezaehlt und doppelt Gemachtes verhindert.

import type { ApprovalInput } from "../approval-queue.js";
import { kampagnenLink } from "./content-plan.js";

/** Obergrenze je Block laut Vorgabe. */
export const JE_CHARGE = 15;
/** Bestehendes Tageslimit seit 12.11. Hat Vorrang; wird nie automatisch erhoeht. */
export const FOLGEN_JE_TAG = 30;
/** Absolute Obergrenze, auch wenn jemand per Umgebung mehr eintraegt. */
export const FOLGEN_HART = 45;
export const NACHRICHTEN_JE_TAG = 20;
export const SLOTS = ["morgen", "mittag", "abend"] as const;
export type Slot = (typeof SLOTS)[number];
/** Zeitfenster Europe/Berlin, nur werktags. */
export const FENSTER: Record<Slot, [string, string]> = { morgen: ["08:00", "10:00"], mittag: ["12:00", "14:00"], abend: ["18:00", "20:00"] };

export const MINDEST_SCORE = 60;
export const PRIO_SCORE = 75;

export interface Kandidat {
  handle: string; // ohne @
  name: string;
  ort?: string;
  grund: string; // warum passend (z. B. "Gebäudereinigung, Bio, letzter Post Nov.")
  // Ab 06.12. von der Recherche mitgeliefert; fehlt etwas, gibt es dafuer 0 Punkte.
  kategorie?: string;
  website?: string;
  mitarbeiter?: number;
  /** Letzter Beitrag: in den letzten 30 Tagen, 31-90 Tage, aelter. */
  aktivitaet?: "aktiv" | "selten" | "inaktiv";
  follower?: number;
  beitraege?: number;
  /** Ob das Profil oeffentlich und ein Firmenprofil ist. */
  privat?: boolean;
  quelle?: string; // z. B. "Hashtag #gebaeudereinigung", "Google", "Verbandsseite"
}

export type Status =
  | "vorgeschlagen" | "gefolgt" | "zurueckgefolgt" | "angeschrieben" | "uebersprungen"
  | "bereits_gefolgt" | "ausgeschlossen" | "fehlgeschlagen";

export interface Interaktion { art: "reaktion" | "kommentar" | "erwaehnung" | "nachricht"; am: string }

export interface Kontakt extends Kandidat {
  status: Status;
  charge: string; // z. B. 2026-11-12-abend
  gefolgtAm?: string;
  zurueckAm?: string;
  angeschriebenAm?: string;
  score?: number;
  pruefen?: boolean; // Score 60 bis 74
  begruendung?: string;
  recherchiertAm?: string;
  ergebnis?: string;
  ausschlussgrund?: string;
  interaktionen?: Interaktion[];
}

export interface Fehler { am: string; wo: string; meldung: string }

export interface Bestand {
  kontakte: Record<string, Kontakt>;
  /** Handle -> Grund. Wer hier steht, wird nie wieder vorgeschlagen. */
  ausschluss?: Record<string, string>;
  /** Aus dem Instagram-Datenexport: diesen Profilen folgt @heyauditapp schon. */
  bereitsGefolgt?: string[];
  /** Gesetzt bei Captcha, Login-Problem oder Sperre. Blockiert Chargen und `gefolgt`. */
  stopp?: { grund: string; am: string } | null;
  fehler?: Fehler[];
  /** Erledigte Chargen, damit ein Neustart keinen Block doppelt anlegt. */
  chargen?: string[];
}

export const normHandle = (h: string) =>
  h.trim().replace(/^https?:\/\/(www\.)?instagram\.com\//i, "").replace(/[/?#].*$/, "").replace(/^@/, "").toLowerCase();

export function domainVon(url?: string): string {
  if (!url) return "";
  try { return new URL(url.includes("://") ? url : `https://${url}`).hostname.replace(/^www\./, "").toLowerCase(); } catch { return ""; }
}

export function firmenSchluessel(name?: string): string {
  return String(name ?? "").toLowerCase()
    .replace(/ä/g, "ae").replace(/ö/g, "oe").replace(/ü/g, "ue").replace(/ß/g, "ss")
    .replace(/\b(gmbh\s*&\s*co\.?\s*kg|gmbh|ug|ag|kg|ohg|gbr|e\.?\s?k\.?|e\.?\s?v\.?|mbh|inh\.?)\b/g, " ")
    .replace(/[^a-z0-9]+/g, " ").trim();
}

/** Tageslimit: Umgebung darf nur senken. Hoeher als das bestehende Limit nur mit ausdruecklichem Wert, nie ueber 45. */
export function tageslimit(env: Record<string, string | undefined> = {}): number {
  const n = Number(env.IG_FOLGEN_JE_TAG);
  if (!Number.isInteger(n) || n <= 0) return FOLGEN_JE_TAG;
  return Math.min(n, FOLGEN_HART);
}

/** Je Block: hoechstens 15, und das Tageslimit gleichmaessig auf die drei Bloecke verteilt. */
export function jeCharge(limit: number): number {
  return Math.max(1, Math.min(JE_CHARGE, Math.floor(limit / SLOTS.length)));
}

// ── Bewertung ───────────────────────────────────────────────────────────
const PRIO1 = /(geb(ä|ae)ude ?reinig|reinigungs?(firma|unternehmen|service|dienst)|unterhaltsreinigung|glasreinigung|facility|geb(ä|ae)udeservice|hausmeister|objektleit|reinigung)/i;
const VERBAND = /(verband|innung|messe|fachmagazin|fachzeitschrift|rationell reinigen|cms berlin)/i;
const PRIO2 = /(sicherheitsdienst|security|wachdienst|geb(ä|ae)udetechnik|haustechnik|technischer service|catering|eventservice|veranstaltungsservice|personaldienst|zeitarbeit|pflegedienst|garten- ?und landschafts)/i;
const MOBIL = /(reinigung|facility|hausmeister|sicherheit|security|catering|event|service|technik|pflege)/i;
const WETTBEWERBER = ["lumiform", "fortytools", "tooltime", "pland", "plancraft", "connecteam", "papershift", "shiftbase", "personio", "clockin", "safetyculture", "planday", "staffomatic", "crewmeister", "ordio"];
const SPAM = /(gewinnspiel|giveaway|verlosung|f4f|follow ?4 ?follow|followback|crypto|krypto|forex|onlyfans|18\+|casino)/i;
const POLITIK = /\b(afd|cdu|csu|spd|fdp|die linke|grüne|gruene|bsw|ortsverband)\b/i;
const ZIELREGIONEN = /(köln|koeln|berlin|hamburg|münchen|muenchen|düsseldorf|duesseldorf|frankfurt|stuttgart|essen|dortmund|bonn|nrw)/i;

export interface Bewertung { score: number; pruefen: boolean; begruendung: string; ausschluss: string | null }

export function ausschlussGrund(k: Kandidat): string | null {
  const text = `${k.handle} ${k.name} ${k.website ?? ""}`.toLowerCase();
  if (k.privat) return "privates oder kein Firmenprofil";
  if (WETTBEWERBER.some((w) => text.includes(w))) return "direkter Wettbewerber";
  if (SPAM.test(`${k.handle} ${k.name} ${k.grund}`)) return "Spam- oder Gewinnspielmuster";
  if (POLITIK.test(`${k.name} ${k.grund}`)) return "politischer Account ohne geschäftlichen Bezug";
  if (k.follower !== undefined && k.beitraege !== undefined && k.follower > 20000 && k.beitraege < 15) return "Verdacht auf gekaufte Follower";
  if (k.beitraege === 0) return "Profil ohne Beiträge";
  return null;
}

/** Score 0 bis 100 nach den Gewichten der Vorgabe vom 05.12.2026. */
export function bewerten(k: Kandidat): Bewertung {
  const text = `${k.kategorie ?? ""} ${k.name} ${k.grund}`;
  const verband = VERBAND.test(text);
  const prio1 = PRIO1.test(text);
  const prio2 = !prio1 && PRIO2.test(text);
  const g: string[] = [];
  let s = 0;

  // Zielgruppe 30
  if (prio1 && !verband) { s += 30; g.push(k.kategorie ?? "Reinigung/Facility"); }
  else if (verband) { s += 26; g.push("Verband, Messe oder Fachmedium"); }
  else if (prio2) { s += 18; g.push(`${k.kategorie ?? "Dienstleister mit mobilen Teams"} (Priorität 2)`); }
  // Geschaeftlicher Bezug 20
  if (k.website) { s += 14; g.push("Firmenwebsite vorhanden"); }
  if (k.name && !/^@/.test(k.name)) s += 6;
  // Aktivitaet 15
  s += k.aktivitaet === "aktiv" ? 15 : k.aktivitaet === "selten" ? 7 : 0;
  if (k.aktivitaet === "aktiv") g.push("im letzten Monat aktiv");
  // Groesse 15 (klein/mittel, Entscheider nah)
  const m = k.mitarbeiter;
  if (verband) s += 8;
  else if (m === undefined) s += 7;
  else if (m >= 5 && m <= 150) { s += 15; g.push(`${m} Mitarbeitende`); }
  else if (m <= 300) s += 8;
  // Mobile Teams / Schichtbetrieb 10
  if (!verband && MOBIL.test(text)) { s += 10; g.push("mobile Teams"); }
  // Region 5
  if (k.ort) s += ZIELREGIONEN.test(k.ort) ? 5 : 3;
  // Community 5
  if (k.follower !== undefined) s += k.follower >= 150 && k.follower <= 20000 ? 5 : k.follower >= 50 ? 3 : 1;

  const ausschluss = ausschlussGrund(k);
  const score = Math.min(100, s);
  return {
    score,
    pruefen: score >= MINDEST_SCORE && score < PRIO_SCORE,
    begruendung: ausschluss ? `Ausgeschlossen: ${ausschluss}` : `${g.slice(0, 4).join(", ")}${k.ort ? ` in ${k.ort}` : ""}.`,
    ausschluss,
  };
}

// ── Chargen ─────────────────────────────────────────────────────────────
function dublette(b: Bestand, k: Kandidat): string | null {
  const h = normHandle(k.handle);
  if (b.ausschluss?.[h]) return "auf der Ausschlussliste";
  if (b.bereitsGefolgt?.includes(h)) return "folgen wir bereits";
  if (b.kontakte[h]) return "Handle bereits bekannt";
  const d = domainVon(k.website);
  const f = firmenSchluessel(k.name);
  for (const x of Object.values(b.kontakte)) {
    if (d && domainVon(x.website) === d) return "Website-Domain bereits bekannt";
    if (f.length >= 4 && firmenSchluessel(x.name) === f) return "Firma bereits bekannt";
  }
  return null;
}

/** Heute vorgeschlagene Konten (Charge-Datum = heute). */
export const heuteVorgeschlagen = (b: Bestand, tag: string) =>
  Object.values(b.kontakte).filter((k) => k.charge.startsWith(tag) && k.status !== "ausgeschlossen").length;

export interface ChargeErgebnis { charge: Kontakt[]; verworfen: Kontakt[]; uebersprungen: Record<string, number>; abbruch: string | null }

/**
 * Neue Charge: nur unbekannte, passende Konten ab Mindestscore, beste zuerst,
 * hoechstens `jeCharge(limit)` und nie ueber das Tageslimit hinaus.
 * Verworfene und ausgeschlossene werden mit Status gemerkt, damit sie nicht
 * wiederkommen; aufgenommen wird nur, was die Charge traegt.
 */
export function neueCharge(kandidaten: Kandidat[], b: Bestand, datum: string, slot: Slot, limit = FOLGEN_JE_TAG, jetzt = `${datum}T00:00:00Z`): Kontakt[] {
  return chargeBilden(kandidaten, b, datum, slot, limit, jetzt).charge;
}

export function chargeBilden(kandidaten: Kandidat[], b: Bestand, datum: string, slot: Slot, limit = FOLGEN_JE_TAG, jetzt = `${datum}T00:00:00Z`): ChargeErgebnis {
  const id = `${datum}-${slot}`;
  const leer = (abbruch: string): ChargeErgebnis => ({ charge: [], verworfen: [], uebersprungen: {}, abbruch });
  if (b.stopp) return leer(`gestoppt seit ${b.stopp.am}: ${b.stopp.grund}`);
  if (b.chargen?.includes(id)) return leer(`Charge ${id} gibt es schon`);
  const frei = Math.min(jeCharge(limit), limit - heuteVorgeschlagen(b, datum));
  if (frei <= 0) return leer(`Tageslimit ${limit} erreicht`);

  const zaehler: Record<string, number> = {};
  const zaehl = (g: string) => { zaehler[g] = (zaehler[g] ?? 0) + 1; };
  const probe: Bestand = { ...b, kontakte: { ...b.kontakte } };
  const passend: Kontakt[] = [];
  const verworfen: Kontakt[] = [];
  for (const roh of kandidaten) {
    const h = normHandle(roh.handle);
    if (!h || !/^[a-z0-9._]{1,30}$/.test(h)) { zaehl("ungültiger Handle"); continue; }
    const k: Kandidat = { ...roh, handle: h };
    const dup = dublette(probe, k);
    if (dup) { zaehl(dup); continue; }
    const bw = bewerten(k);
    const kontakt: Kontakt = { ...k, status: "vorgeschlagen", charge: id, score: bw.score, pruefen: bw.pruefen, begruendung: bw.begruendung, recherchiertAm: jetzt };
    probe.kontakte[h] = kontakt;
    if (bw.ausschluss) { kontakt.status = "ausgeschlossen"; kontakt.ausschlussgrund = bw.ausschluss; verworfen.push(kontakt); zaehl(`ausgeschlossen: ${bw.ausschluss}`); continue; }
    if (bw.score < MINDEST_SCORE) { kontakt.status = "uebersprungen"; kontakt.ergebnis = `Score ${bw.score} unter ${MINDEST_SCORE}`; verworfen.push(kontakt); zaehl("unter Mindestscore"); continue; }
    passend.push(kontakt);
  }
  passend.sort((a, c) => (c.score ?? 0) - (a.score ?? 0));
  const charge = passend.slice(0, frei);
  // Ueberzaehlige bleiben unbekannt und koennen in der naechsten Charge wieder kommen.
  if (passend.length > frei) zaehler["für spätere Charge zurückgestellt"] = passend.length - frei;
  return { charge, verworfen, uebersprungen: zaehler, abbruch: null };
}

/** Charge in den Bestand uebernehmen (inkl. verworfener, damit sie nicht wiederkommen). */
export function chargeUebernehmen(b: Bestand, e: ChargeErgebnis, id: string): void {
  for (const k of [...e.charge, ...e.verworfen]) b.kontakte[k.handle] = k;
  for (const k of e.verworfen) if (k.status === "ausgeschlossen") (b.ausschluss ??= {})[k.handle] = k.ausschlussgrund ?? "ausgeschlossen";
  (b.chargen ??= []).push(id);
}

export function chargeFreigabe(charge: Kontakt[]): ApprovalInput {
  const id = charge[0]?.charge ?? "leer";
  return {
    goalId: `growth:ig-folgen:${id}`,
    title: `Instagram: ${charge.length} Reinigungsfirmen folgen (${id})`,
    description: charge.map((k) => `@${k.handle} (${k.name}${k.ort ? `, ${k.ort}` : ""}, Score ${k.score ?? "?"}${k.pruefen ? ", prüfen" : ""}): ${k.begruendung ?? k.grund}`).join(" · "),
    businessImpact: 3,
    revenueImpact: 3,
    customerValue: 2,
    risk: "MEDIUM",
    priorityScore: 35,
    files: [],
    estimatedEffort: "Liste ansehen, ca. 2 Minuten",
  };
}

/** Liste im Format der Vorgabe. */
export function chargeText(charge: Kontakt[]): string {
  return charge.map((k, i) => [
    `#${i + 1}`,
    `Account: @${k.handle}`,
    `Unternehmen: ${k.name}`,
    `Kategorie: ${k.kategorie ?? "unbekannt"}`,
    `Region: ${k.ort ?? "unbekannt"}`,
    `Score: ${k.score ?? "?"}${k.pruefen ? " (prüfen)" : ""}`,
    `Warum relevant: ${k.begruendung ?? k.grund}`,
    `Profil: https://www.instagram.com/${k.handle}/`,
    `Status: ${k.status}`,
  ].join("\n")).join("\n\n");
}

const anTag = (iso: string | undefined, tag: string) => (iso ?? "").slice(0, 10) === tag;

/** Wie viele duerfen heute noch gefolgt werden? */
export function folgenRest(b: Bestand, tag: string, limit = FOLGEN_JE_TAG): number {
  return Math.max(0, limit - Object.values(b.kontakte).filter((k) => anTag(k.gefolgtAm, tag)).length);
}

/** Zurueckgefolgte, noch nicht angeschriebene Kontakte, im Tageslimit. */
export function faelligeNachrichten(b: Bestand, tag: string): Kontakt[] {
  const heute = Object.values(b.kontakte).filter((k) => anTag(k.angeschriebenAm, tag)).length;
  return Object.values(b.kontakte)
    .filter((k) => k.status === "zurueckgefolgt")
    .slice(0, Math.max(0, NACHRICHTEN_JE_TAG - heute));
}

/** Follower-Liste abgleichen: wem wir folgen und wer jetzt zurueckfolgt. */
export function zurueckGefolgt(b: Bestand, follower: string[], jetzt: string): string[] {
  const f = new Set(follower.map(normHandle));
  const neu: string[] = [];
  for (const k of Object.values(b.kontakte)) {
    if (k.status === "gefolgt" && f.has(k.handle)) {
      k.status = "zurueckgefolgt";
      k.zurueckAm = jetzt;
      neu.push(k.handle);
    }
  }
  return neu;
}

export const DM_LINK = kampagnenLink({ quelle: "instagram", medium: "dm", kampagne: "ig-dm-folgen" });
export const DM_LINK_FREE = `${DM_LINK}&plan=free`;
/** Kurzlink auf der Website (next.config.ts /gratis) -> DM_LINK_FREE, seit 12.11.2026. */
export const DM_KURZLINK = "heyaudit.de/gratis";

/**
 * Die eine Danke-Nachricht. Free laut App (lib/billing/plans.ts, Live 9e7f14d4):
 * 3 Mitarbeiter, 5 Objekte, ohne Angebote und Rechnungen -> darum "Planung und
 * Zeiterfassung" kostenlos, nicht "alles".
 */
export function dankNachricht(): string {
  return [
    "Hey, danke fürs Folgen! 🙌",
    "",
    "Falls ihr noch keine Software für euren Reinigungsalltag habt: HeyAudit ist speziell für Reinigungsfirmen gemacht. Alles an einem Ort:",
    "→ Objekt- und Einsatzplanung",
    "→ Zeiterfassung per App",
    "→ Leistungsnachweise mit Fotos",
    "→ Angebote und E-Rechnung",
    "",
    "Für bis zu 3 Mitarbeiter und 5 Objekte sind Planung und Zeiterfassung dauerhaft kostenlos. Schaut gern rein:",
    DM_KURZLINK,
  ].join("\n");
}

/**
 * Danke-DM nur nach Freigabe je Kontakt. Ein Rueckfolgen ist kein Wunsch nach
 * Kontakt; Ted entscheidet einzeln und passt den Text an.
 */
export function dankFreigabe(k: Kontakt): ApprovalInput {
  return {
    goalId: `growth:ig-danke:${k.handle}`,
    title: `Instagram: Danke-DM an @${k.handle} (${k.name}), Entwurf, nicht gesendet`,
    description: [
      `@${k.handle} folgt seit ${(k.zurueckAm ?? "").slice(0, 10)} zurück. Score ${k.score ?? "?"}. ${k.begruendung ?? k.grund}`,
      "",
      "Entwurf, vor dem Senden auf die Firma anpassen:",
      dankNachricht(),
      "",
      "Gesendet wird nur nach Freigabe, in der IG-Runde, einmal.",
    ].join("\n"),
    businessImpact: 4, revenueImpact: 4, customerValue: 3,
    risk: "HIGH", priorityScore: 20, files: [], estimatedEffort: "2 min",
  };
}

// ── Prioritaet und Tagesabschluss ─────────────────────────────────────────
export type Temperatur = "HOT" | "WARM" | "COLD";

/** HOT nur, wenn jemand selbst schreibt. Zurueckfolgen oder wiederholte Reaktionen: WARM. */
export function temperatur(k: Kontakt): Temperatur {
  const i = k.interaktionen ?? [];
  if (i.some((x) => x.art === "nachricht")) return "HOT";
  if (k.status === "zurueckgefolgt" || k.status === "angeschrieben" || k.zurueckAm || i.length >= 2) return "WARM";
  return "COLD";
}

export function tagesabschluss(b: Bestand, tag: string): string {
  const alle = Object.values(b.kontakte);
  const heute = alle.filter((k) => k.charge.startsWith(tag));
  return [
    `Datum: ${tag}`,
    `Blöcke: ${(b.chargen ?? []).filter((c) => c.startsWith(tag)).length}`,
    `Recherchierte Accounts: ${heute.length}`,
    `Neue Accounts in der Warteschlange: ${heute.filter((k) => k.status !== "ausgeschlossen" && k.status !== "uebersprungen").length}`,
    `Bereits verfolgt: ${alle.filter((k) => ["gefolgt", "zurueckgefolgt", "angeschrieben", "bereits_gefolgt"].includes(k.status)).length}`,
    `Ausgeschlossen: ${heute.filter((k) => k.status === "ausgeschlossen").length}`,
    `Zurückfolgende Accounts: ${alle.filter((k) => k.zurueckAm).length}`,
    `Warme Accounts: ${alle.filter((k) => temperatur(k) === "WARM").length}`,
    `Heiße Accounts: ${alle.filter((k) => temperatur(k) === "HOT").length}`,
    `Fehler: ${(b.fehler ?? []).filter((f) => f.am.startsWith(tag)).length}`,
  ].join("\n");
}

/** Handles aus dem offiziellen Instagram-Datenexport (following.json, altes und neues Format). */
export function gefolgtAusExport(roh: unknown): string[] {
  const liste = Array.isArray(roh) ? roh : ((roh as Record<string, unknown>)?.relationships_following ?? []);
  if (!Array.isArray(liste)) return [];
  const out = new Set<string>();
  for (const e of liste as Record<string, unknown>[]) {
    const d = (e?.string_list_data as Record<string, unknown>[] | undefined)?.[0];
    const h = normHandle(String(d?.value ?? e?.title ?? d?.href ?? "").replace(/instagram\.com\/_u\//, "instagram.com/"));
    if (/^[a-z0-9._]{1,30}$/.test(h)) out.add(h);
  }
  return [...out];
}
