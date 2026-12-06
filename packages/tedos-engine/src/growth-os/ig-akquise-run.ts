// Instagram-Akquise verwalten. FOLGT UND SCHREIBT NICHTS SELBST: das macht Claude
// in der Chrome-Sitzung (IG-Runde), dieses Programm fuehrt nur Buch und setzt Grenzen.
//
//   npm run growth:ig-akquise -- charge <kandidaten.json> [morgen|mittag|abend]   # ohne Slot: aktuelles Zeitfenster
//   npm run growth:ig-akquise -- zeigen [charge-id]                       # Warteschlange im Format der Vorgabe
//   npm run growth:ig-akquise -- gefolgt <handle...>                       # nur nach Freigabe der Charge
//   npm run growth:ig-akquise -- bereits|fehlgeschlagen|uebersprungen <handle...>
//   npm run growth:ig-akquise -- ausschliessen <handle> <grund...>
//   npm run growth:ig-akquise -- follower <follower.json>                  # Abgleich, legt Danke-DM-Entwuerfe zur Freigabe vor
//   npm run growth:ig-akquise -- angeschrieben <handle...>                 # nur nach Freigabe der Danke-DM
//   npm run growth:ig-akquise -- interaktion <handle> reaktion|kommentar|erwaehnung|nachricht
//   npm run growth:ig-akquise -- import-gefolgt <following.json>           # Instagram-Datenexport
//   npm run growth:ig-akquise -- stopp <grund...>                          # Captcha, Login-Problem, Sperre
//   npm run growth:ig-akquise -- weiter
//   npm run growth:ig-akquise -- tagesabschluss
//   npm run growth:ig-akquise -- stand
// Optional: --runtime <dir>
//
// IG-Runde: Bei Captcha, Checkpoint, Login-Aufforderung oder "Aktion blockiert"
// sofort `stopp` aufrufen und aufhoeren. Nichts umgehen, nichts wiederholen.
// Exit-Codes: 0 ok, 2 bewusst nichts getan, 3 gestoppt/gesperrt, 1 Fehler.

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { ApprovalQueue } from "../approval-queue.js";
import { JsonFileStorage } from "../storage.js";
import { berlinTag } from "./ausfuehren.js";
import {
  chargeBilden, chargeFreigabe, chargeText, chargeUebernehmen, dankFreigabe, FENSTER, folgenRest, gefolgtAusExport,
  normHandle, SLOTS, tagesabschluss, tageslimit, temperatur, zurueckGefolgt,
  type Bestand, type Interaktion, type Kandidat, type Slot, type Status,
} from "./ig-akquise.js";
import { vorlegen } from "./vorlegen.js";

const WERTE = new Set(["--runtime"]);
const argv = process.argv.slice(2).filter((a, i, all) => !WERTE.has(a) && !WERTE.has(all[i - 1] ?? ""));
const ri = process.argv.indexOf("--runtime");
const growth = join(resolve(ri >= 0 ? process.argv[ri + 1]! : "runtime/heyaudit"), "growth");
mkdirSync(growth, { recursive: true });
const pfad = join(growth, "ig-akquise.json");
const sperre = join(growth, "ig-akquise.lock");
const jetzt = new Date();
const tag = berlinTag(jetzt);
const limit = tageslimit(process.env);

function lebt(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; }
}

/** Zwei Laeufe gleichzeitig (Zeitplan + IG-Runde) wuerden sich den Bestand ueberschreiben. */
function sperreNehmen(): void {
  const inhalt = JSON.stringify({ pid: process.pid, seit: jetzt.toISOString() });
  try { writeFileSync(sperre, inhalt, { flag: "wx" }); return; } catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; }
  let alt: { pid?: number; seit?: string } = {};
  try { alt = JSON.parse(readFileSync(sperre, "utf8")); } catch { /* unlesbar = verwaist */ }
  const alter = alt.seit ? jetzt.getTime() - Date.parse(alt.seit) : Infinity;
  if (typeof alt.pid === "number" && lebt(alt.pid) && alter < 30 * 60_000) {
    console.error(`Ein anderer Lauf arbeitet gerade (PID ${alt.pid} seit ${alt.seit}).`);
    process.exit(3);
  }
  rmSync(sperre, { force: true });
  writeFileSync(sperre, inhalt, { flag: "wx" });
}
sperreNehmen();
process.on("exit", () => {
  try { if ((JSON.parse(readFileSync(sperre, "utf8")) as { pid?: number }).pid === process.pid) rmSync(sperre, { force: true }); } catch { /* weg */ }
});

const b: Bestand = existsSync(pfad) ? JSON.parse(readFileSync(pfad, "utf8")) : { kontakte: {} };
const speichern = () => {
  if ((b.fehler?.length ?? 0) > 300) b.fehler = b.fehler!.slice(-300);
  const tmp = `${pfad}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(b, null, 2) + "\n", "utf8");
  renameSync(tmp, pfad);
};
const queue = () => new ApprovalQueue(new JsonFileStorage(growth));
const freigegeben = (goalId: string) => queue().all().some((e) => e.goalId === goalId && (e.status === "approved" || e.status === "implemented"));

function setze(handles: string[], von: Status[], nach: Status, feld?: "gefolgtAm" | "angeschriebenAm", ergebnis?: string): number {
  let n = 0;
  for (const h of handles.map(normHandle)) {
    const k = b.kontakte[h];
    if (!k) { console.error(`@${h}: unbekannt`); continue; }
    if (!von.includes(k.status)) { console.error(`@${h}: Status ${k.status}, nicht geändert`); continue; }
    k.status = nach;
    if (feld) k[feld] = jetzt.toISOString();
    if (ergebnis) k.ergebnis = ergebnis;
    n++;
  }
  speichern();
  return n;
}

function aktuellerSlot(): Slot | null {
  const p = new Intl.DateTimeFormat("de-DE", { timeZone: "Europe/Berlin", weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(jetzt);
  const t = (x: string) => p.find((q) => q.type === x)?.value ?? "";
  if (/^(Sa|So)/.test(t("weekday"))) return null;
  const uhr = `${t("hour")}:${t("minute")}`;
  return SLOTS.find((s) => uhr >= FENSTER[s][0] && uhr < FENSTER[s][1]) ?? null;
}

function main(): number {
  const [befehl, ...rest] = argv;
  switch (befehl) {
    case "charge": {
      const [datei, slotArg] = rest;
      if (!datei) throw new Error("charge <kandidaten.json> [morgen|mittag|abend]");
      const slot = (slotArg as Slot | undefined) ?? aktuellerSlot();
      if (slotArg && !SLOTS.includes(slotArg as Slot)) throw new Error(`Slot muss ${SLOTS.join("|")} sein`);
      if (!slot) { console.log("Außerhalb der Zeitfenster (werktags 08-10, 12-14, 18-20 Uhr). Nichts vorgeschlagen."); return 2; }
      const kandidaten = JSON.parse(readFileSync(datei, "utf8")) as Kandidat[];
      const e = chargeBilden(kandidaten, b, tag, slot, limit, jetzt.toISOString());
      if (e.abbruch) { console.log(`Keine Charge: ${e.abbruch}`); return b.stopp ? 3 : 2; }
      const id = `${tag}-${slot}`;
      chargeUebernehmen(b, e, id);
      speichern();
      if (e.charge.length) vorlegen(queue(), chargeFreigabe(e.charge));
      console.log(`Charge ${id}: ${e.charge.length} vorgeschlagen, zur Freigabe vorgelegt. Heute noch ${folgenRest(b, tag, limit)} Folgen erlaubt (Limit ${limit}).`);
      for (const [g, n] of Object.entries(e.uebersprungen)) console.log(`  übersprungen: ${g} (${n})`);
      if (e.charge.length) console.log(`\n${chargeText(e.charge)}`);
      return 0;
    }
    case "zeigen": {
      const id = rest[0];
      const offen = Object.values(b.kontakte).filter((k) => k.status === "vorgeschlagen" && (!id || k.charge === id)).sort((a, c) => (c.score ?? 0) - (a.score ?? 0));
      console.log(offen.length ? chargeText(offen) : "Keine offenen Vorschläge.");
      return 0;
    }
    case "gefolgt": {
      if (b.stopp) { console.error(`Gestoppt seit ${b.stopp.am}: ${b.stopp.grund}. Erst prüfen, dann \`weiter\`.`); return 3; }
      const ohne = rest.map(normHandle).filter((h) => b.kontakte[h] && !freigegeben(`growth:ig-folgen:${b.kontakte[h]!.charge}`));
      if (ohne.length) { console.error(`Charge nicht freigegeben, nicht gefolgt: ${ohne.map((h) => "@" + h).join(", ")}`); return 1; }
      if (rest.length > folgenRest(b, tag, limit)) { console.error(`Tageslimit: heute nur noch ${folgenRest(b, tag, limit)} Folgen`); return 1; }
      setze(rest, ["vorgeschlagen"], "gefolgt", "gefolgtAm", "gefolgt");
      return 0;
    }
    case "bereits": setze(rest, ["vorgeschlagen"], "bereits_gefolgt", undefined, "folgte bereits"); return 0;
    case "fehlgeschlagen": {
      setze(rest, ["vorgeschlagen"], "fehlgeschlagen", "gefolgtAm", "fehlgeschlagen");
      for (const h of rest) (b.fehler ??= []).push({ am: jetzt.toISOString(), wo: `@${normHandle(h)}`, meldung: "Folgen fehlgeschlagen" });
      speichern();
      return 0;
    }
    case "uebersprungen": setze(rest, ["vorgeschlagen", "gefolgt", "zurueckgefolgt"], "uebersprungen"); return 0;
    case "ausschliessen": {
      const [h, ...grund] = rest;
      const handle = normHandle(h ?? "");
      if (!handle) throw new Error("ausschliessen <handle> <grund...>");
      (b.ausschluss ??= {})[handle] = grund.join(" ") || "von Hand ausgeschlossen";
      const k = b.kontakte[handle];
      if (k) { k.status = "ausgeschlossen"; k.ausschlussgrund = b.ausschluss[handle]; }
      speichern();
      console.log(`@${handle} ausgeschlossen, wird nicht mehr vorgeschlagen.`);
      return 0;
    }
    case "follower": {
      const neu = zurueckGefolgt(b, JSON.parse(readFileSync(rest[0]!, "utf8")) as string[], jetzt.toISOString());
      speichern();
      const q = queue();
      let vorgelegt = 0;
      for (const h of neu) if (vorlegen(q, dankFreigabe(b.kontakte[h]!))) vorgelegt++;
      console.log(`Neu zurückgefolgt: ${neu.map((h) => "@" + h).join(", ") || "niemand"}. ${vorgelegt} Danke-DM-Entwürfe zur Freigabe vorgelegt, nichts gesendet.`);
      return 0;
    }
    case "angeschrieben": {
      const ohne = rest.map(normHandle).filter((h) => !freigegeben(`growth:ig-danke:${h}`));
      if (ohne.length) { console.error(`Danke-DM nicht freigegeben: ${ohne.map((h) => "@" + h).join(", ")}`); return 1; }
      setze(rest, ["zurueckgefolgt"], "angeschrieben", "angeschriebenAm");
      return 0;
    }
    case "interaktion": {
      const [h, art] = rest;
      const k = b.kontakte[normHandle(h ?? "")];
      if (!k || !["reaktion", "kommentar", "erwaehnung", "nachricht"].includes(art ?? "")) throw new Error("interaktion <handle> reaktion|kommentar|erwaehnung|nachricht");
      (k.interaktionen ??= []).push({ art: art as Interaktion["art"], am: jetzt.toISOString() });
      speichern();
      console.log(`@${k.handle}: ${temperatur(k)}. Nichts wird automatisch gesendet.${art === "nachricht" ? " Antwort mit `npm run sales -- ig-antwort` erfassen, dann entsteht ein Entwurf zur Freigabe." : ""}`);
      return 0;
    }
    case "import-gefolgt": {
      const neu = gefolgtAusExport(JSON.parse(readFileSync(rest[0]!, "utf8")));
      b.bereitsGefolgt = [...new Set([...(b.bereitsGefolgt ?? []), ...neu])];
      for (const h of neu) { const k = b.kontakte[h]; if (k?.status === "vorgeschlagen") { k.status = "bereits_gefolgt"; k.ergebnis = "folgte bereits (Export)"; } }
      speichern();
      console.log(`${neu.length} Profile aus dem Export, ${b.bereitsGefolgt.length} insgesamt als bereits verfolgt.`);
      return 0;
    }
    case "stopp": {
      b.stopp = { grund: rest.join(" ") || "ohne Angabe", am: jetzt.toISOString() };
      (b.fehler ??= []).push({ am: jetzt.toISOString(), wo: "IG-Runde", meldung: `Stopp: ${b.stopp.grund}` });
      speichern();
      console.log("Gestoppt. Keine Chargen und kein Folgen, bis `weiter` aufgerufen wird.");
      return 3;
    }
    case "weiter": b.stopp = null; speichern(); console.log("Stopp aufgehoben."); return 0;
    case "tagesabschluss": console.log(tagesabschluss(b, tag)); return 0;
    default: {
      const n = (s: Status) => Object.values(b.kontakte).filter((k) => k.status === s).length;
      console.log(`Vorgeschlagen ${n("vorgeschlagen")} · gefolgt ${n("gefolgt")} · zurückgefolgt ${n("zurueckgefolgt")} · angeschrieben ${n("angeschrieben")} · übersprungen ${n("uebersprungen")} · ausgeschlossen ${n("ausgeschlossen")} · heute noch ${folgenRest(b, tag, limit)} Folgen (Limit ${limit})${b.stopp ? ` · GESTOPPT: ${b.stopp.grund}` : ""}`);
      return 0;
    }
  }
}

process.exitCode = main();
