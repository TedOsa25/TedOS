# HeyCarbo – Daily Product Health Report · 16.12.2026 (Lauf 06:06 UTC)

Getestet gegen **Produktion** (heycarbo.com, Supabase `odwbhglzsmmtkrriggkv`) als echter Nutzer mit Headless-Chromium.
Isolierte Test-Tenants: 2 Demo-Tenants über die Edge Function `demo-session` (Org `1d7412b8…`, `b6a4494f…`).
Kein Vortagesbericht vorhanden → dieser Bericht ist die **Baseline**.

## Executive Summary
- **Overall Health Score: 58 / 100**
- **Production Ready: NEIN** – der Kern des Produkts (CO₂-Berechnung beim Import) liefert mit der eigenen Vorlage falsche Werte, die bis in den PDF-Report durchschlagen.

## Module Status
| Modul | Status | Bemerkung |
|---|---|---|
| Auth | PASS | Login-Fehlermeldung korrekt, geschützte Routen → /login, Logout widerruft Session (auth/v1/user 403). Registrierung/Passwort-Reset nur UI-geprüft (kein Test-Postfach) |
| Upload | **FAILED** | Template-Download CSV+XLSX ok, Import speichert 11/11 Zeilen – aber 3 Zeilen mit falschem Faktor (P0), doppelte Standorte (P1) |
| VSME | WARNING | Eingabe → Autosave → Reload ok (Text + Zahl). Nachweise-Query 400, Kundentext „Migration 168 fehlt“ |
| Reports | PASS | Report-Builder, Vorschau, PDF-Export (34 S., 10–11 s) ok; aber 255 Requests / 16 s Ladezeit (P1) |
| Suppliers | PASS | Anlegen, Bearbeiten, Löschen, Anfrage senden – alles persistiert. Anfrage geht ohne Bestätigung raus (P2) |
| Projects | **FAILED** | Anlegen ohne Datum → 400 (P1). Mit Datum: Anlegen/Bearbeiten/Status ok |
| PCF | WARNING | Produkt anlegen ok; neues Produkt hat keinen Weg zur Stückliste (Sackgasse). BOM-CSV-Import nicht getestet |
| Dashboard | PASS | KPIs/Charts laden, 81 Requests, keine Console-Errors |
| Security | PASS | 98 Tabellen anonym: 0 Datensätze (außer 2 globalen Fragebogen-Vorlagen). Als Tenant: 0 fremde organization_id/user_id. Admin-RPC verweigert, Edge Functions prüfen Auth |
| Performance | WARNING | Marketing 0,6–1,7 s; App-Seiten 2–3 s; /dashboard 5–7 s; /reports/new 15,5–16 s |

## Neue Probleme

### P0 – Falsche CO₂-Werte beim Import (Faktor-Matching)
- **Reproduktion:** /upload → „Daten hochladen“ → offizielle `heycarbo-import-vorlage.csv` oder `.xlsx` hochladen → „Daten analysieren“. Reproduziert auf 2 Tenants, beide Formate.
- **Ergebnis (emissions_data):**
  | Zeile | Menge | Faktor genutzt | CO₂e | Korrekt (DB-Faktor) |
  |---|---|---|---|---|
  | Wasserverbrauch | 85 m³ | 1200 (IT-Gerät Server, /Stück) | **102 000 kg** | 0,344 kg/m³ → 29 kg |
  | Pendelverkehr PKW | 12 000 km | 2,65 (Diesel PKW, /Liter) | **31 800 kg** | 0,168–0,182 kg/pkm → ~2 100 kg |
  | Abfallentsorgung | 2,5 t | 0,327 (/kg) | **0,8 kg** | 2 500 kg × 0,327 → 818 kg |
  Damit stammen ~98 % der 136 t aus der Vorlage aus 2 falschen Zeilen. Die Werte erscheinen im PDF-Report.
- **Root Cause** (ausgelieferter Code `assets/factorMatcher-*.js`):
  1. `D()` 3. Durchlauf: `token.includes(keyword)` über die Keyword-Map in Einfügereihenfolge – `"wasserverbrauch".includes("server")` trifft vor `"wasser"`.
  2. `S(text, unit)` ignoriert den Einheiten-Parameter vollständig; Fuzzy-Score 0,5 (nur „pkw“) reicht (`R=.5`) → „Diesel PKW (Liter)“.
  3. Keine Einheitenumrechnung (t → kg) vor `amount × factor`.
  4. `scope3_ghg_category` bleibt bei allen Scope-3-Zeilen `null`.
- **Betroffene Tabellen:** `emissions_data` (factor, co2e, scope3_ghg_category), nachgelagert Reports/Dashboard/ESRS-E1.
- **Fix:** (a) Teilstring-Treffer nur an Wortgrenzen bzw. längstes Keyword zuerst; (b) Kandidaten nach Einheits-Kompatibilität filtern (m³↔m³, km↔pkm/km, Liter↔Liter), sonst `unclassified` + Review statt Raten; (c) Einheitenumrechnung (t/kg, MWh/kWh) vor Multiplikation; (d) Regressionstest: Vorlage importieren → erwartete CO₂e je Zeile; (e) Datenkorrektur bestehender Kunden: `emissions_data` mit `factor=1200 AND unit='m³'`, `factor=2.65 AND unit IN ('km','pkm')`, `unit='t' AND factor<1` suchen und neu berechnen.

### P1 – Projekt anlegen ohne Start-/Enddatum schlägt fehl
- **Repro:** /projects → „Neues Projekt“ → nur Name → „Projekt erstellen“ → „Speichern fehlgeschlagen“.
- **Root Cause:** Payload sendet `"start_date":"","end_date":""` → Postgres `22007 invalid input syntax for type date: ""`.
- **Tabelle:** `projects`. **Fix:** leere Strings im Formular zu `null` mappen (gleiches gilt für Bearbeiten, wenn ein Datum gelöscht wird); Test für Minimal-Projekt.

### P1 – Import erzeugt doppelte Standorte (Race Condition)
- **Repro:** Vorlage importieren → `locations` enthält 4× „Köln“, 3× „Berlin“ (alle innerhalb ~300 ms angelegt). Auf beiden Tenants reproduziert. Sichtbar z. B. in der Standortauswahl „Neues Projekt“.
- **Root Cause:** `ProcessingPage-*.js`, Funktion `ue()`: check-then-insert, Cache `v[name]` wird erst nach dem `await insert` gesetzt; parallele Aufrufe pro Zeile legen denselben Namen mehrfach an. Kein Unique-Constraint.
- **Tabellen:** `locations`, `emissions_data.location_id`. **Fix:** Standortnamen vorab deduplizieren und sequentiell anlegen (oder Promise im Cache speichern); `UNIQUE (organization_id, lower(name))` + `upsert … on conflict`; Cleanup-Migration zum Zusammenführen der Duplikate.

### P1 – Report-Builder: Request-Sturm
- /reports/new feuert **255 REST-Requests** (63× `emissions_data`, 58× `locations`, 17× `actions` …), Ladezeit 15,5–16 s (Desktop und Mobile). Endet nach ~15 s (keine Endlosschleife), Heap 21 MB.
- **Ursache (wahrscheinlich):** jede Abschnitts-Komponente lädt ihre Daten selbst, ohne gemeinsamen Query-Cache. **Fix:** Daten einmal laden (React-Query/SWR mit gemeinsamem Key oder ein Loader auf Seitenebene), Abschnitte erst beim Aufklappen rendern.

### P2
1. **VSME Nachweise kaputt + Entwicklertext für Kunden:** `esg_datapoint_evidence?select=…documents(file_name)` → 400 `column documents_1.file_name does not exist` (Spalte heißt `filename`). UI zeigt „Nachweise sind in dieser Umgebung noch nicht verfügbar (Migration 168 fehlt)“. Fix: `file_name` → `filename` im Select; Kundentext neutral formulieren.
2. **Emissionen-Seite:** `entities?select=id,name,code` → 400 `column entities.code does not exist` (bei jedem Aufruf). Fix: Spalte entfernen oder Migration nachziehen.
3. **„Emissionsdaten anfordern“** schickt per Klick sofort eine E-Mail an den Lieferanten – ohne Vorschau oder Bestätigung.
4. **PCF-Sackgasse:** Neues Produkt → Detailseite zeigt nur „Kein gespeicherter Fußabdruck“ ohne Aktion (kein Stücklisten-Import, kein Weg zur Berechnung). Bei Demo-Produkten sind die Buttons da.
5. **E2E-Testdaten in Produktion sichtbar:** `supplier_published_profiles` enthält „[E2E-PCF] Lieferant Stahl“ (published) – für jeden Tenant sichtbar.
6. **`demo-session` ohne Anmeldung aufrufbar:** legt pro Aufruf einen Auth-User + Org + ~2 000 Datensätze an. Der Button dazu ist in der UI nicht mehr zu sehen (i18n-Key `demo` ist noch da). Ein Rate-Limit wurde nicht geprüft (das hätte Massenanlage bedeutet). Zudem landet ein Demo-User mit `onboarding_completed=false` auf /start statt im Dashboard.
7. **Kein Audit-Log / keine Upload-Zuordnung beim Import:** nach dem Import von 11 Zeilen ist `audit_logs` leer, `uploads` leer, `upload_id=null`. Ein Rückgängig-Machen pro Import oder der Prüfnachweis für CSRD ist so nicht möglich. Produktanlage schreibt dagegen ins Audit-Log.

### P3
- SPA-Soft-404: unbekannte Routen (/en, /de) liefern HTTP 200 + „Seite nicht gefunden“ (SEO). Alle App-Seiten tragen denselben `<title>`.
- Das EN auf der Marketing-Seite wird nicht in die App übernommen (dort gilt die Profilsprache). Die Umstellung in den Einstellungen funktioniert vollständig.
- Icon-Buttons (Bearbeiten/Löschen/Anfordern) haben nur `title`, kein `aria-label`.
- Willkommens-Modal „Erste Bilanz starten“ erscheint auch nach bereits erfolgtem Import, auf jeder Seite bis „Später“.
- Report-Builder: „Schema fehlt“ 4× als Kundentext; Claim „prämierten PDF-Bericht“ ohne Beleg.
- Demo-Produkt: „Rohstoffe (aus Stückliste) 8,20 kg“, gleichzeitig „Stücklistenknoten 0“ / „Stückliste: Nicht begonnen“.
- Nach dem Logout bleibt das Access-Token für PostgREST bis zum Ablauf (≤1 h) gültig (Supabase-Standard).

## Phase-Ergebnisse (kurz)
- **Environment:** Web 200, Supabase REST/Auth erreichbar, 11 Edge Functions antworten (CORS ok), keine 5xx. Vercel/Build-Status, Migrationen, Secrets, Storage: **nicht prüfbar** (keine Zugangsdaten in dieser Umgebung). Die 2 Schema-Drift-400er (entities.code, documents.file_name) zeigen aber, dass Frontend und Migrationen nicht synchron sind.
- **Customer Journey:** Login-Fehler ✓, Onboarding → Import → Dashboard ✓, 28 Module ohne Absturz oder Übersetzungs-Keys ✓, DE/EN ✓, Logout ✓, geschützte Routen ✓. Registrierung und Passwort-Reset **nicht End-to-End getestet** (würde echte Konten anlegen und E-Mails versenden, kein Test-Postfach vorhanden).
- **Mobile (390 px):** kein horizontaler Überlauf auf 10 Kernseiten.
- **Git Review:** keine neuen Commits seit 02.09.2026 in `tedosa25/tedos`. Der HeyCarbo-App-Code liegt nicht in diesem Repo, deshalb die Analyse am ausgelieferten Bundle.
- **Regression (Repo):** `npm test` (39 Suites tedos-engine) grün. `tsc --noEmit`: 1 bestehender Fehler `src/revenue/send-test.ts:105` (nodemailer `host`-Typ).
- **Testdaten:** angelegt nur in den 2 Demo-Tenants (QA-Projekt, QA-Produkt, VSME-Werte, Import). QA-Lieferanten sind gelöscht. Eine Lieferanten-Anfrage ging an `qa-supplier@example.invalid`.

## Quality Score (Baseline, kein Vortag)
| Dimension | Score | Trend |
|---|---|---|
| Stabilität | 75 | – |
| Datenintegrität | 35 | – (P0-Faktoren, Standort-Duplikate) |
| Performance | 55 | – |
| UX | 65 | – |
| Security | 85 | – |
| Testabdeckung | 40 | – (Vorlage-Import offensichtlich ohne E2E-Assertion auf CO₂e) |
| Customer Experience | 55 | – |

## Verbesserungsvorschläge
- **Automatisierung:** Golden-File-Test „Vorlage importieren → erwartete CO₂e je Zeile“ in CI; Schema-Drift-Check (alle `.select()`-Spalten gegen `information_schema`) vor Deploy.
- **Architektur:** Faktorzuordnung serverseitig (Edge Function `classify-emission` existiert schon) mit Einheiten-Ontologie statt Client-Keyword-Map.
- **Performance:** gemeinsamer Query-Cache für den Report-Builder; Dashboard von 81 Requests auf wenige aggregierte RPCs reduzieren.
- **Sicherheit:** `demo-session` mit Rate-Limit/Captcha oder abschalten; E2E-Daten aus der Produktion entfernen.
- **UX:** Import-Vorschau mit Faktor- und Einheiten-Anzeige vor dem Speichern, statt direkt zum Dashboard zu springen.
