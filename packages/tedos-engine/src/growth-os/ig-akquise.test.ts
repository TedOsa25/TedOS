// Instagram-Akquise: Chargen, Bewertung, Dubletten, Grenzen, Freigaben, Neustart. Offline.

import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  bewerten, chargeBilden, chargeUebernehmen, dankFreigabe, dankNachricht, faelligeNachrichten, folgenRest,
  gefolgtAusExport, jeCharge, JE_CHARGE, neueCharge, tagesabschluss, tageslimit, temperatur, zurueckGefolgt,
  type Bestand, type Kandidat,
} from "./ig-akquise.js";

/** Passende Reinigungsfirma mit allen Recherchefeldern: Score >= 75. */
const firma = (i: number, extra: Partial<Kandidat> = {}): Kandidat => ({
  handle: `@Firma${i}`, name: `Glanz ${i} Gebäudereinigung GmbH`, ort: "Köln", grund: "Gebäudereinigung, Unterhaltsreinigung",
  kategorie: "Gebäudereinigung", website: `https://glanz${i}.de`, mitarbeiter: 30, aktivitaet: "aktiv", follower: 400, beitraege: 80, ...extra,
});
const kand = (n: number, start = 0) => Array.from({ length: n }, (_, i) => firma(start + i));

describe("Instagram-Akquise", () => {
  test("Charge: höchstens 15 je Block, ohne Doppelte, auch nicht aus früheren Chargen", () => {
    const b: Bestand = { kontakte: {} };
    const c1 = neueCharge(kand(20), b, "2026-12-08", "morgen", 45);
    assert.equal(c1.length, JE_CHARGE);
    assert.equal(c1[0]!.handle, "firma0");
    for (const k of c1) b.kontakte[k.handle] = k;
    const c2 = neueCharge(kand(20), b, "2026-12-08", "mittag", 45);
    assert.deepEqual(c2.map((k) => k.handle), ["firma15", "firma16", "firma17", "firma18", "firma19"]);
  });

  test("Bestehendes Tageslimit 30 hat Vorrang: drei Blöcke zu je 10, nie mehr als 30 am Tag", () => {
    assert.equal(tageslimit({}), 30);
    assert.equal(tageslimit({ IG_FOLGEN_JE_TAG: "200" }), 45);
    assert.equal(tageslimit({ IG_FOLGEN_JE_TAG: "20" }), 20);
    assert.equal(jeCharge(30), 10);
    assert.equal(jeCharge(45), 15);
    const b: Bestand = { kontakte: {} };
    for (const [slot, start] of [["morgen", 0], ["mittag", 100], ["abend", 200]] as const) {
      const e = chargeBilden(kand(20, start), b, "2026-12-08", slot);
      assert.equal(e.charge.length, 10);
      chargeUebernehmen(b, e, `2026-12-08-${slot}`);
    }
    const vierte = chargeBilden(kand(20, 300), { ...b, chargen: [] }, "2026-12-08", "abend");
    assert.match(vierte.abbruch ?? "", /Tageslimit 30/);
  });

  test("Derselbe Block läuft am selben Tag nicht zweimal (Neustart)", () => {
    const b: Bestand = { kontakte: {} };
    const e = chargeBilden(kand(5), b, "2026-12-08", "morgen");
    chargeUebernehmen(b, e, "2026-12-08-morgen");
    const nochmal = chargeBilden(kand(5, 50), JSON.parse(JSON.stringify(b)) as Bestand, "2026-12-08", "morgen");
    assert.match(nochmal.abbruch ?? "", /gibt es schon/);
  });

  test("Tageslimit Folgen", () => {
    const b: Bestand = { kontakte: {} };
    for (const k of neueCharge(kand(10), b, "2026-12-08", "morgen")) b.kontakte[k.handle] = { ...k, status: "gefolgt", gefolgtAm: "2026-12-08T07:00:00Z" };
    assert.equal(folgenRest(b, "2026-12-08"), 20);
    assert.equal(folgenRest(b, "2026-12-09"), 30);
  });

  test("Dubletten: Handle (auch @ und URL), Domain, Firmenname, bereits verfolgt, Ausschlussliste", () => {
    const b: Bestand = { kontakte: {}, ausschluss: { gesperrt_gmbh: "kein Interesse" } };
    b.bereitsGefolgt = gefolgtAusExport({ relationships_following: [{ title: "schon_da", string_list_data: [{ href: "https://www.instagram.com/_u/schon_da" }] }] });
    const e = chargeBilden([
      firma(1),
      firma(2, { handle: "https://www.instagram.com/FIRMA1/" }),
      firma(3, { handle: "andere", website: "https://www.glanz1.de/kontakt" }),
      firma(4, { handle: "noch_eine", name: "Glanz 1 Gebäudereinigung", website: "https://x4.de" }),
      firma(5, { handle: "schon_da" }),
      firma(6, { handle: "gesperrt_gmbh" }),
    ], b, "2026-12-08", "morgen");
    assert.deepEqual(e.charge.map((k) => k.handle), ["firma1"]);
    for (const g of ["Handle bereits bekannt", "Website-Domain bereits bekannt", "Firma bereits bekannt", "folgen wir bereits", "auf der Ausschlussliste"]) assert.equal(e.uebersprungen[g], 1, g);
  });

  test("Bewertung: unter 60 nie in der Charge, 60 bis 74 prüfen, ab 75 priorisiert; Ausschlüsse", () => {
    assert.ok(bewerten(firma(1)).score >= 75);
    const pruefen = bewerten(firma(1, { kategorie: "Sicherheitsdienst", name: "Wache Nord Sicherheitsdienst", grund: "Sicherheitsdienst", aktivitaet: "inaktiv" }));
    assert.ok(pruefen.pruefen, String(pruefen.score));
    const b: Bestand = { kontakte: {} };
    const e = chargeBilden([{ handle: "baeckerei", name: "Bäckerei Krume", grund: "Bäckerei", ort: "Passau" }, firma(1)], b, "2026-12-08", "morgen");
    assert.deepEqual(e.charge.map((k) => k.handle), ["firma1"]);
    assert.equal(e.uebersprungen["unter Mindestscore"], 1);
    assert.equal(bewerten(firma(1, { handle: "lumiform_de", name: "Lumiform" })).ausschluss, "direkter Wettbewerber");
    assert.equal(bewerten(firma(1, { handle: "reinigung_gewinnspiel" })).ausschluss, "Spam- oder Gewinnspielmuster");
    assert.equal(bewerten(firma(1, { privat: true })).ausschluss, "privates oder kein Firmenprofil");
    assert.equal(bewerten(firma(1, { follower: 50000, beitraege: 4 })).ausschluss, "Verdacht auf gekaufte Follower");
  });

  test("Ausgeschlossene kommen nicht wieder", () => {
    const b: Bestand = { kontakte: {} };
    const e = chargeBilden([firma(1, { privat: true }), firma(2)], b, "2026-12-08", "morgen");
    chargeUebernehmen(b, e, "2026-12-08-morgen");
    assert.equal(b.ausschluss?.firma1, "privates oder kein Firmenprofil");
    const e2 = chargeBilden([firma(1, { privat: false })], b, "2026-12-08", "mittag");
    assert.deepEqual(e2.charge, []);
  });

  test("Stopp (Captcha, Login) blockiert neue Chargen", () => {
    const b: Bestand = { kontakte: {}, stopp: { grund: "Captcha", am: "2026-12-08T08:30:00Z" } };
    assert.match(chargeBilden(kand(5), b, "2026-12-08", "morgen").abbruch ?? "", /gestoppt.*Captcha/);
  });

  test("Zurückfolgen ist WARM und erzeugt nur einen Entwurf zur Freigabe; Nachricht macht HOT", () => {
    const b: Bestand = { kontakte: {} };
    for (const k of neueCharge(kand(3), b, "2026-12-08", "abend")) b.kontakte[k.handle] = { ...k, status: "gefolgt" };
    assert.deepEqual(zurueckGefolgt(b, ["@FIRMA1", "fremd"], "2026-12-09T08:00:00Z"), ["firma1"]);
    const k = b.kontakte.firma1!;
    assert.equal(temperatur(k), "WARM");
    assert.equal(temperatur(b.kontakte.firma0!), "COLD");
    const f = dankFreigabe(k);
    assert.equal(f.goalId, "growth:ig-danke:firma1");
    assert.equal(f.risk, "HIGH");
    assert.match(f.title, /nicht gesendet/);
    assert.deepEqual(faelligeNachrichten(b, "2026-12-09").map((x) => x.handle), ["firma1"]);
    k.status = "angeschrieben";
    assert.deepEqual(zurueckGefolgt(b, ["firma1"], "t"), []);
    (k.interaktionen ??= []).push({ art: "nachricht", am: "t" });
    assert.equal(temperatur(k), "HOT");
  });

  test("Nachricht: Free-Angebot wie in der App, Link mit Tracking", () => {
    const t = dankNachricht();
    assert.match(t, /bis zu 3 Mitarbeiter und 5 Objekte/);
    assert.match(t, /heyaudit\.de\/gratis$/);
    assert.ok(t.length < 1000);
  });

  test("Tagesabschluss im Format der Vorgabe", () => {
    const b: Bestand = { kontakte: {} };
    chargeUebernehmen(b, chargeBilden([...kand(3), firma(9, { privat: true })], b, "2026-12-08", "morgen"), "2026-12-08-morgen");
    const t = tagesabschluss(b, "2026-12-08");
    assert.match(t, /^Datum: 2026-12-08\nBlöcke: 1\nRecherchierte Accounts: 4\nNeue Accounts in der Warteschlange: 3\n/);
    assert.match(t, /Ausgeschlossen: 1/);
  });

  test("Keine Profiltexte oder Personendaten im Bestand, kein Sende- oder Klickcode", () => {
    const b: Bestand = { kontakte: {} };
    chargeUebernehmen(b, chargeBilden(kand(2), b, "2026-12-08", "morgen"), "2026-12-08-morgen");
    const roh = JSON.stringify(b);
    assert.ok(!/bio|biografie|telefon|email|geburt/i.test(roh));
    const code = ["ig-akquise.ts", "ig-akquise-run.ts"].map((f) => readFileSync(new URL(f, import.meta.url), "utf8")).join("\n");
    assert.ok(!/fetch\(|playwright|puppeteer|\.click\(|\/messages|friendships/i.test(code));
  });

  test("CLI: Sperre, Freigabe vor dem Folgen, Stopp, Neustart mit Zustand", () => {
    const rt = mkdtempSync(join(tmpdir(), "ig-rt-"));
    const datei = join(rt, "kandidaten.json");
    writeFileSync(datei, JSON.stringify(kand(12)));
    const cli = (...a: string[]) => spawnSync(process.execPath, ["--import", "tsx", new URL("./ig-akquise-run.ts", import.meta.url).pathname, ...a, "--runtime", rt], { encoding: "utf8" });

    // Zweiter Lauf, waehrend ein lebender Prozess die Sperre haelt
    const growth = join(rt, "growth");
    execFileSync("mkdir", ["-p", growth]);
    writeFileSync(join(growth, "ig-akquise.lock"), JSON.stringify({ pid: process.pid, seit: new Date().toISOString() }));
    assert.equal(cli("stand").status, 3);
    writeFileSync(join(growth, "ig-akquise.lock"), JSON.stringify({ pid: 999999, seit: new Date().toISOString() }));

    const c = cli("charge", datei, "morgen");
    assert.equal(c.status, 0, c.stderr);
    assert.match(c.stdout, /10 vorgeschlagen/);
    assert.match(c.stdout, /#1\nAccount: @firma0\nUnternehmen: Glanz 0 Gebäudereinigung GmbH\nKategorie: Gebäudereinigung\nRegion: Köln\nScore: \d+\nWarum relevant: .+\nProfil: https:\/\/www\.instagram\.com\/firma0\/\nStatus: vorgeschlagen/);

    // Ohne Freigabe kein Folgen
    const ohne = cli("gefolgt", "firma0");
    assert.equal(ohne.status, 1);
    assert.match(ohne.stderr, /nicht freigegeben/);

    // Freigabe wie im Freigabe-Server, dann geht es
    const q = join(growth, "approval-queue.json");
    const roh = JSON.parse(readFileSync(q, "utf8"));
    const liste = Array.isArray(roh) ? roh : (roh.entries ?? roh.items ?? Object.values(roh)[0]);
    for (const e of liste) if (e.goalId === `growth:ig-folgen:${JSON.parse(readFileSync(join(growth, "ig-akquise.json"), "utf8")).kontakte.firma0.charge}`) e.status = "approved";
    writeFileSync(q, JSON.stringify(Array.isArray(roh) ? liste : roh));
    assert.equal(cli("gefolgt", "firma0", "firma1").status, 0);

    // Stopp blockiert, weiter hebt auf
    assert.equal(cli("stopp", "Captcha in der IG-Runde").status, 3);
    assert.equal(cli("gefolgt", "firma2").status, 3);
    assert.equal(cli("weiter").status, 0);

    // Neustart: Zustand ist da, gleicher Block nicht noch einmal
    const st = cli("stand");
    assert.match(st.stdout, /gefolgt 2/);
    assert.match(cli("charge", datei, "morgen").stdout, /gibt es schon/);
    assert.match(cli("tagesabschluss").stdout, /Fehler: 1/);
  });
});
