/**
 * risk-engine.js — CANONICAL RISK ENGINE
 * ============================================================================
 * Single source of truth for THI / zone / risk-score calculation across the
 * whole Hemita Farm-Tech product line: paid BroilerOS tenants AND DWP-99
 * trial/lead usage both call this SAME code path.
 *
 * PROVENANCE: v2.0.0 recovers the CLINICAL 5-category risk model from
 * DWP-99 v3.0's `calcRisks()` (Heat Stress, SMS/SDS, Ascites/PHS, Wet
 * Litter, Mortality Forecast) — v1.0.0 of this file had ported v3.5.0's
 * `cRisk()` instead, which turned out to be a simplified/regressed version
 * that dropped 3 of those 5 named categories to generic proxies while still
 * showing the original 5 names on-screen. v3.0's reference-table-relative
 * WIR/FIR (actual vs age-appropriate target, not raw water:feed ratio) and
 * BW-deviation logic are recovered too — see calcRisksClinical() below for
 * the full history and the two deliberate adaptations made. `cTHI()`/
 * `gTZ()`/`clsTHI()` (age-dependent zones) are UNCHANGED from v3.5.0 —
 * that part was a genuine improvement over v3.0's fixed thresholds and is
 * kept.
 *
 * RULE GOING FORWARD (mirrors the rule DWP-99 already enforces around its
 * DataStore): no other file in either BroilerOS or DWP-99 should reimplement
 * THI/zone/risk math. If the formula needs to change, it changes HERE, and
 * both the DWP-99 frontend (offline fallback copy) and BroilerOS backend
 * (this file) get bumped together — see VERSION below.
 *
 * ---------------------------------------------------------------------------
 * INTEGRATION (BroilerOS backend index.js — confirmed against your actual
 * file, not a generic guess):
 *
 * Your file defines `pool`, `auth`, `requireSuperAdmin` around lines 40-363,
 * BEFORE the first route (`app.get('/', ...)` at line 368). Add these two
 * lines right after `requireClientAdmin` is defined (~line 363) and before
 * that first route:
 *
 *   const { createRiskRouter } = require('./risk-engine');
 *   app.use('/api', createRiskRouter({ pool, auth, requireSuperAdmin }));
 *
 * Do NOT wrap this app.use() call in `auth` itself (e.g. don't write
 * `app.use('/api', auth, createRiskRouter(...))`) — that would force auth on
 * EVERY route this router defines, including the public DWP-99 trial
 * endpoint below, which must stay unauthenticated. Each route inside this
 * file applies its own middleware individually instead, exactly like the
 * rest of your index.js does (e.g. `app.post('/api/water/predict', auth,
 * ...)`), not like a blanket `app.use(prefix, middleware, router)`.
 *
 * This adds three endpoints:
 *   POST /api/risk/calculate        — auth required (any logged-in tenant
 *                                      user). Stateless calculation, no
 *                                      floorId, so no ownership check needed.
 *   POST /api/dwp99/trial/telemetry — public, no auth (DWP-99 field installs
 *                                      have no JWT). Rate-limited instead,
 *                                      same pattern as your enumerationLimiter.
 *                                      Writes into the isolated dwp99_trial
 *                                      schema (see neon-dwp99-trial-schema.sql)
 *                                      — never the tenant tables.
 *   GET  /api/dwp99/trial/leads     — auth + requireSuperAdmin, same gate as
 *                                      your existing /api/admin/clients.
 * ---------------------------------------------------------------------------
 */

'use strict';

const VERSION = '2.17.0'; // v2.17.0: signup menyimpan source; POST /dwp99/trial/event (kunjungan/unduhan anonim) + /dwp99/trial/stats (env DWP99_STATS_KEY). See neon-migration-018. v2.16.0: cursor farm-latest (mode lama & paged) memakai kolom received_at (waktu SERVER saat baris diterima; neon-migration-017) bukan recorded_at (waktu CLIENT). Dulu laporan yg tertahan di antrian offline lalu terkirim belakangan membawa recorded_at lama; bila gadget lain sudah memajukan `since` melewati waktu itu, baris tsb TIDAK PERNAH terambil. serverTime kini dari jam DB (now()) supaya satu jam dgn received_at; overlap 10 dtk menutup race transaksi insert yg mulai sebelum tapi commit sesudah request (client sudah idempoten via client_record_id). Bila migrasi 017 BELUM dijalankan, server otomatis fallback ke recorded_at (perilaku v2.15.0) + warning di log — urutan deploy tidak lagi rapuh. v2.15.0 (P1): (a) limiter per farm+device (dulu per-IP: semua gadget di WiFi farm berbagi 60 req/15 mnt) + plafon IP 600/15 mnt sbg pengaman; (b) farm-latest MODE BERPAGINASI opt-in (body.paged=true): urut ASC + keyset cursor (recorded_at, id) presisi mikrodetik, dedupe versi edit per client_record_id, mode siklus (cycleId / bootstrap=true -> seluruh siklus aktif, bukan jendela 30 hari), field paging{hasMore,next}. Mode lama (tanpa paged) TIDAK berubah perilaku kecuali menambah flag truncated — ia memotong DESC LIMIT 500 dan client lama memajukan `since`, jadi baris lebih lama hilang permanen; client >= v4.17.0 memakai mode paged. v2.14.0 (P0 keamanan, SEMUA default log-only — blokir hanya bila env DWP99_ENFORCE_AUTH=true): (a) telemetry/teknis kini memeriksa Farm Sync Key (keyHash) bila body membawa farmCode — dulu tak ada pemeriksaan sama sekali; (b) farm-register tak lagi bisa menimpa key_hash farm yg sudah terdaftar tanpa oldKeyHash yg cocok (dulu: siapa pun yg tahu farm_code bisa ambil alih); (c) farm-config-push: allowlist field per role (body.role) — field di luar hak role DIABAIKAN atomik di SQL, bukan ditolak; (d) farm-reset-push & cycle-archive-push/delete: Manager saja; (e) gerbang versi: env DWP99_MIN_CLIENT_VERSION diset -> client lebih lama/tanpa versi dapat 426 pada tulis-config (baca farm-latest TIDAK diblok); (f) semua pembandingan key memakai timing-safe compare. Client belum wajib berubah utk deploy ini; utk enforce, client harus kirim keyHash (telemetry/teknis), role, clientVersion. v2.13.0: telemetry/teknis/farm-latest kini membawa field Laporan WA Harian manual yang sebelumnya tak punya kolom — trial_records: temp_min/temp_max (suhu aktual kandang), density (ekor/m2), obat_pagi/obat_sore (dulu hanya lokal); tek_records: heat_offset, min_vent, fan_modes[], fan_on_s, fan_off_s, cool_temp (setelan controller SKOV). Semua opsional/backward-compatible (client lama mengirim null). See neon-migration-016-laporan-lengkap.sql. v2.12.0: farm-config-push — doc_info & pakan_config (data milik SIKLUS) kini ikut dijaga: ditolak bila pengirim tablet basi (cycle_started_at lebih lama/NULL DAN cycle_id berbeda dgn server), sehingga reset siklus (log pakan/DOC dikosongkan Manager) tidak 'hidup lagi' dari tablet lama. Klien lama yg sudah mengadopsi cycle_id baru tetap diterima (cycle_id sama). v2.11.0: (a) trial_records/tek_records now store cycle_id (client v4.13.4 sends cycleId) and farm-latest returns it, so a device can tell which cycle a row belongs to; (b) farm-latest now ALSO returns the fields it silently omitted before — teknis panen_entries/panen_total/history, telemetry thi/thi_zone/history/Pagi-Malam/Jantan-Betina — without them a Manager device never received Panen Bertahap from the Supervisor's device and cloud-merged records had thi=null; (c) farm-config-push guards cycle_id/chick_in/chick_in_by_barn with cycle_started_at (a stale tablet can no longer overwrite a newer Cycle ID); farm-latest returns cycle_started_at; (d) NEW cloud archive of cycle KPI snapshots: POST /dwp99/trial/cycle-archive-push | -list | -delete (dwp99_trial.cycle_archive, soft delete). See neon-migration-015-cycle-archive.sql; v2.10.0: farm-config-push & farm-latest now also carry doc_info[] (Tipe DOC/Nama Hatchery/Lokasi Hatchery per kandang) & pakan_config[] (Manajemen Pakan: Pakan Datang + log Mutasi Masuk/Keluar per kandang) — Supervisor isi/ubah, Manager lihat saja (Panel Supervisor/Teknis v4.9.0). See neon-migration-014-doc-pakan.sql; v2.9.0: /dwp99/trial/telemetry now accepts Mortalitas/Culling/Afkir Pagi+Malam breakdown, Berat Jantan/Betina, Kondisi Ayam (Operator-only, replaces Laporan WA Harian for that role) — client v4.5.0. /dwp99/trial/teknis now accepts panenEntries[]/panenTotal (Panen Bertahap moved here from Telemetri, Supervisor-only, multi-entry/day). See neon-migration-013-telemetri-v450-fields.sql; v2.8.0: farm-config-push & farm-latest now also carry kandang_config[] (Arah/Dimensi/Kontroler per kandang + Cell Deck/Cooling Pad & Blower/Fan per lantai — Manager UI "Konfigurasi Farm" v4.4.0) — lihat neon-migration-012-kandang-config.sql. Bukan data pribadi, boleh via cloud+export (beda dgn df/loc); v2.7.0: farm-config-push & farm-latest now also carry chick_in_by_barn[] (per kandang, Manager UI "Periode Farm" v4.3.0 — chick_in kolom lama tetap disinkronkan = chickInByBarn[0] utk backward-compat) — lihat neon-migration-011-chickin-per-barn.sql; v2.6.0: farm-config-push & farm-latest now carry per-barn floors[] (menggantikan floor_count tunggal, floor_count tetap disinkronkan = MAX(floors) utk backward-compat), material (Struktur Kandang), df{managerName,phone,email} & loc{province..postalCode} (Data Farm/Lokasi Farm, Manager UI v4.2.0) — lihat neon-migration-010-farm-profile.sql. df/loc CLOUD-SYNC SAJA per keputusan HEMITA, tidak pernah muncul di endpoint manapun selain farm-config-push/farm-latest (bukan di export/QR, itu murni client-side); v2.5.0: added POST /dwp99/trial/farm-reset-push + resetEvents in farm-latest response — two-tier cycle deletion (single-cycle vs full-wipe-with-PIN-reverify), synced to all gadgets; full_wipe also stamps farm_config.archived_at as a passive marker only (HEMITA's explicit decision — not yet wired to any behavior); v2.4.0: added POST /dwp99/trial/farm-config-push + farmConfig in farm-latest response — chick-in date/barn structure changed by Manager after initial setup now reaches other gadgets automatically (was previously QR/file-export-only, a gap found right after v2.3.0 went live); v2.3.0 (Opsi A): farm-register/farm-latest reworked from Manager-PIN-hash gating (broke with >1 Manager device — see migration-007) to a shared Farm Sync Key hash, open to ALL roles; farm-latest now returns bounded HISTORY per unit (not just latest) with client_record_id+unit_key so client can merge into its own operational record store, not just a read-only summary card; v2.2.0: added POST /dwp99/trial/farm-register + POST /dwp99/trial/farm-latest — cross-device READ sync gated by Manager PIN hash (see neon-migration-006-farm-access.sql); v2.1.0: added POST /dwp99/trial/signup for landing-page pre-install signup (see dwp99_trial.landing_signups); v2.0.0: clinical 5-category model recovered from DWP-99 v3.0 — see below

// ----------------------------------------------------------------------------
// TEMPERATURE-HUMIDITY ZONES (age-dependent)
// Source: DWP-99 v3.5.0 `TZ` constant, KEPT — this age-dependent approach
// (Lara & Rostagno 2013 / Aviagen 2022) is physiologically correct (DOC
// needs heat, finisher needs cool) and already live in production, so v2.0.0
// does NOT revert to v3.0's fixed non-age-dependent thresholds (72/79/84/88).
// Only the risk-SCORING layer below changes, not the zone/THI layer.
// ----------------------------------------------------------------------------
const TZ = [
  { phase: 'Starter Awal',   min: 0,  max: 7,  comfort: 92, alert: 95, suhu: '30–33°C' },
  { phase: 'Starter Akhir',  min: 8,  max: 14, comfort: 89, alert: 93, suhu: '28–30°C' },
  { phase: 'Grower Awal',    min: 15, max: 21, comfort: 86, alert: 90, suhu: '26–28°C' },
  { phase: 'Grower Akhir',   min: 22, max: 28, comfort: 84, alert: 88, suhu: '24–26°C' },
  { phase: 'Finisher Awal',  min: 29, max: 35, comfort: 81, alert: 85, suhu: '22–24°C' },
  { phase: 'Finisher Akhir', min: 36, max: 60, comfort: 79, alert: 83, suhu: '≤22°C' },
];

/** Temperature-Humidity Index. Unchanged from v3.5.0's `cTHI()`. */
function cTHI(t, rh) {
  const tf = 1.8 * t + 32;
  return +(tf - (0.55 - 0.0055 * rh) * (tf - 58)).toFixed(1);
}

/** Age-appropriate comfort/alert zone. Unchanged from v3.5.0's `gTZ()`. */
function gTZ(age) {
  return TZ.find((z) => age >= z.min && age <= z.max) || TZ[TZ.length - 1];
}

/** THI classification within a zone. Unchanged from v3.5.0's `clsTHI()`. */
function clsTHI(thi, z) {
  if (thi <= z.comfort) return 'comfort';
  if (thi <= z.alert) return 'alert';
  return 'danger';
}

// ============================================================================
// DEFAULT REFERENCE TABLES — recovered from DWP-99 v3.0
// Source: CP Pokphand Indonesia SOP + Cobb500 2022 + Ross308 2022
// Water: Cobb500 thermoneutral mL/bird/day × 1.22 (koreksi tropis +22%)
// Feed:  standar CP Pokphand Indonesia g/bird/day
// BW:    target CP Pokphand gram (mixed sex)
// These are the DEFAULTS. A DWP-99 device may run with its own Manager-edited
// local override (see DWP99-RiskEngine-v3_6_0.html's getRef()/saveRef()) —
// this backend does NOT yet know about per-tenant overrides (no storage for
// that exists here), so BroilerOS tenants always score against these
// defaults for now. Flagged as a known gap, not silently glossed over: if a
// tenant's real farm runs a different breed standard, their BroilerOS risk
// score and their own DWP-99 device's locally-overridden score can diverge
// until per-tenant reference storage is built.
// ============================================================================
const DEF_WATER = {1:27,2:33,3:42,4:54,5:66,6:78,7:92,8:108,9:124,10:140,11:157,12:178,13:200,14:219,15:240,16:261,17:280,18:302,19:325,20:342,21:363,22:384,23:404,24:427,25:448,26:469,27:490,28:507,29:528,30:546,31:561,32:577,33:593,34:607,35:621,36:636,37:650,38:661,39:671,40:679,41:686,42:692};
const DEF_FEED = {1:15,2:17,3:20,4:24,5:28,6:32,7:37,8:43,9:49,10:55,11:62,12:70,13:78,14:85,15:93,16:102,17:111,18:120,19:130,20:140,21:150,22:160,23:171,24:182,25:193,26:204,27:215,28:224,29:234,30:244,31:253,32:263,33:271,34:279,35:286,36:293,37:300,38:305,39:310,40:314,41:317,42:320};
const DEF_BW = {1:50,2:68,3:89,4:115,5:143,6:175,7:205,8:243,9:285,10:328,11:375,12:424,13:476,14:525,15:580,16:638,17:698,18:760,19:824,20:890,21:960,22:1030,23:1105,24:1178,25:1252,26:1330,27:1408,28:1488,29:1568,30:1648,31:1728,32:1808,33:1882,34:1956,35:2025,36:2096,37:2163,38:2226,39:2284,40:2338,41:2387,42:2430};

function getRef() { return { water: DEF_WATER, feed: DEF_FEED, bw: DEF_BW }; }

/** Population-level daily targets from the reference table. Identical to DWP-99 v3.0 `getTargets()`. */
function getTargets(age, pop, ref) {
  const a = Math.min(Math.max(age, 1), 42);
  const wRef = ref.water[a] || 692;
  const fRef = ref.feed[a] || 320;
  return {
    wTarget: Math.round((wRef * pop) / 1000), // Liter, total populasi
    fTarget: Math.round((fRef * pop) / 1000), // Kg, total populasi
  };
}

function riskColor(v) { return v <= 25 ? 'safe' : v <= 50 ? 'warn' : v <= 75 ? 'warn' : 'danger'; }

/**
 * CLINICAL 5-CATEGORY RISK MODEL — recovered verbatim (formula-for-formula)
 * from DWP-99 v3.0 `calcRisks()`, which computed real named clinical
 * categories (Heat Stress, SMS/SDS, Ascites/PHS, Wet Litter, Mortality
 * Forecast) rather than v3.5.0's generic proxies (which is what v1.0.0 of
 * this file mistakenly ported as "canonical" — v3.0 turned out to be the
 * more physiologically rigorous version; see chat history for the full
 * comparison). Two deliberate adaptations from the original v3.0 source:
 *
 * 1. Heat Stress's THI sub-score now uses the age-dependent zone (z.comfort/
 *    z.alert) instead of v3.0's fixed thresholds (72/79/84/88) — v3.0's
 *    thresholds were calibrated for its OWN (different) THI formula, and
 *    plugging v3.5's age-dependent THI into those fixed numbers would be
 *    miscalibrated. The zone-relative shape (0–25 in comfort tapering in,
 *    25–60 in alert, 60–90 beyond) mirrors v3.0's proportions.
 * 2. wir/fir here mean ACTUAL-vs-TARGET compliance ratios (from the
 *    reference table), NOT the water:feed internal ratio v1.0.0 of this
 *    file used under the same names — see evaluate() below.
 *
 * @returns {{heatRisk,smsRisk,ascitesRisk,litterRisk,mortForecast,bwDev}}
 */
function calcRisksClinical({ age, thi, z, rh, wir, fir, mortRate, bw, ref }) {
  // ── Heat Stress Risk ─────────────────────────────────────────────
  const thiScore = thi <= z.comfort
    ? Math.max(0, 25 - ((z.comfort - thi) / Math.max(1, z.comfort - (z.comfort - 15))) * 25)
    : thi <= z.alert
      ? 25 + ((thi - z.comfort) / Math.max(1, z.alert - z.comfort)) * 35
      : Math.min(100, 60 + ((thi - z.alert) / 5) * 30);
  const wirScore = wir < 1.1 ? 0 : wir > 1.45 ? 100 : ((wir - 1.1) / 0.35) * 100;
  const firScore = fir >= 0.95 ? 0 : fir < 0.80 ? 100 : ((0.95 - fir) / 0.15) * 100;
  const mScore = mortRate < 0.05 ? 0 : mortRate > 0.5 ? 100 : (mortRate / 0.5) * 100;
  const heatRisk = Math.min(100, thiScore * 0.45 + wirScore * 0.30 + firScore * 0.15 + mScore * 0.10);

  // ── SMS / SDS Risk (Sudden Death Syndrome) ───────────────────────
  // Peak D20-D35, dipicu BW overshoot + pertumbuhan cepat + FIR tinggi
  const bwRef = ref.bw[Math.min(age, 42)] || 2430;
  const bwDev = bwRef > 0 ? ((bw - bwRef) / bwRef) * 100 : 0;
  const ageSMS = age < 18 || age > 40 ? 0 : age <= 35 ? (age - 18) / 17 : 1 - (age - 35) / 5;
  const bwScore = bwDev < 3 ? 8 : bwDev < 6 ? 45 : bwDev < 10 ? 78 : 100;
  const firSMS = fir > 1.08 ? 90 : fir > 1.02 ? 35 : 5;
  const smsRisk = Math.min(100, ageSMS * 45 + bwScore * 0.35 + firSMS * 0.12 + mScore * 0.08);

  // ── Ascites / Pulmonary Hypertension Risk ────────────────────────
  // Pertumbuhan cepat D14-D30, diperparah suhu malam dingin (paradoks)
  const ageAsc = age >= 12 && age <= 32 ? 1 : 0;
  const growthScore = bwDev > 6 ? 75 : bwDev > 3 ? 40 : 12;
  const coldFactor = thi < 70 ? 30 : thi < 72 ? 15 : 0;
  const ascitesRisk = Math.min(100, ageAsc * (growthScore * 0.55 + coldFactor + mScore * 0.15));

  // ── Wet Litter Risk ───────────────────────────────────────────────
  // RH tinggi + WIR (actual/target) tinggi = litter basah, lebih parah di finisher
  const rhScore = rh < 68 ? 0 : rh > 85 ? 100 : ((rh - 68) / 17) * 100;
  const wirLit = wir < 1.12 ? 0 : wir > 1.45 ? 100 : ((wir - 1.12) / 0.33) * 100;
  const ageLit = Math.min(age / 42, 1) * 15;
  const litterRisk = Math.min(100, rhScore * 0.38 + wirLit * 0.42 + ageLit + mScore * 0.10);

  // ── Composite Mortality Forecast ─────────────────────────────────
  const mortForecast = Math.min(100, heatRisk * 0.35 + smsRisk * 0.28 + ascitesRisk * 0.18 + litterRisk * 0.19);

  return { heatRisk, smsRisk, ascitesRisk, litterRisk, mortForecast, bwDev };
}

/** Risk level label from the composite Mortality Forecast score. */
function riskLevel(s) {
  if (s < 25) return { label: 'RENDAH' };
  if (s < 50) return { label: 'SEDANG' };
  if (s < 75) return { label: 'TINGGI' };
  return { label: 'KRITIS' };
}

/**
 * One-call convenience wrapper: raw sensor inputs in, full breakdown out.
 * This is what both HTTP handlers below call.
 *
 * v2.0.0 CHANGE: `bodyWeight` (gram, actual sample) is now REQUIRED for a
 * meaningful SMS/Ascites score — pass 0/omit and those two categories fall
 * back to their age-window-only baseline (no BW-deviation signal), still
 * safe but less informative. `wir`/`fir` in the response now mean
 * actual-vs-target compliance ratios, not the old water:feed internal ratio.
 */
function evaluate({ ageDays, population, temperature, humidity, mortality, waterLiters, feedKg, bodyWeight }) {
  const age = Number(ageDays) || 0;
  const pop = Number(population) || 0;
  const temp = Number(temperature);
  const hum = Number(humidity);
  const mort = Number(mortality) || 0;
  const feed = Number(feedKg) || 0;
  const water = Number(waterLiters) || 0;
  const bw = Number(bodyWeight) || 0;

  const ref = getRef();
  const thi = cTHI(temp, hum);
  const z = gTZ(age);
  const cls = clsTHI(thi, z);
  const { wTarget, fTarget } = getTargets(age, pop, ref);
  const wir = wTarget > 0 ? +(water / wTarget).toFixed(3) : 1;
  const fir = fTarget > 0 ? +(feed / fTarget).toFixed(3) : 1;
  const mortRate = pop > 0 ? (mort / pop) * 100 : 0;

  const rk = calcRisksClinical({ age, thi, z, rh: hum, wir, fir, mortRate, bw, ref });
  const risk = Math.round(rk.mortForecast);

  return {
    engineVersion: VERSION,
    thi,
    thiZone: cls,
    phase: z.phase,
    wir,
    fir,
    wTarget,
    fTarget,
    bwTarget: ref.bw[Math.min(age, 42)] || null,
    bwDev: +rk.bwDev.toFixed(1),
    risk,
    riskLevel: riskLevel(risk).label,
    breakdown: [
      { name: 'Heat Stress',    v: Math.round(rk.heatRisk),    max: 100, severity: riskColor(rk.heatRisk) },
      { name: 'SMS/SDS',        v: Math.round(rk.smsRisk),     max: 100, severity: riskColor(rk.smsRisk) },
      { name: 'Ascites/PHS',    v: Math.round(rk.ascitesRisk), max: 100, severity: riskColor(rk.ascitesRisk) },
      { name: 'Wet Litter',     v: Math.round(rk.litterRisk),  max: 100, severity: riskColor(rk.litterRisk) },
      { name: 'Mort. Forecast', v: Math.round(rk.mortForecast),max: 100, severity: riskColor(rk.mortForecast) },
    ],
  };
}

// ----------------------------------------------------------------------------
// EXPRESS ROUTER
// ----------------------------------------------------------------------------
// v2.13.0: koersi aman utk field numerik opsional dari client — string kosong/NaN -> NULL (bukan 0, supaya
// 'tidak diisi' tak tampil sbg suhu 0 C / density 0).
const numOrNull = (v) => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v))) ? null : Number(v);
const intOrNull = (v) => { const n = numOrNull(v); return n === null ? null : Math.round(n); };

// ----------------------------------------------------------------------------
// v2.14.0 — P0 KEAMANAN: helper murni (tanpa DB) supaya bisa diuji unit.
// ----------------------------------------------------------------------------
const crypto = require('crypto');

/** Perbandingan string timing-safe (hash hex panjang tetap). Non-string/kosong -> false. */
function safeEq(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const ha = crypto.createHash('sha256').update(a).digest();
  const hb = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ha, hb) && a.length === b.length;
}

/** '4.15.0' / 'v4.15' -> [4,15,0]. Tidak valid -> [0,0,0]. */
function parseVer(v) {
  const p = String(v == null ? '' : v).trim().replace(/^v/i, '').split('.').slice(0, 3)
    .map((x) => parseInt(x, 10));
  while (p.length < 3) p.push(0);
  return p.map((n) => (Number.isFinite(n) && n >= 0 ? n : 0));
}
/** <0 bila a<b, 0 bila sama, >0 bila a>b. */
function verCmp(a, b) {
  const pa = parseVer(a), pb = parseVer(b);
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
  return 0;
}

const VALID_ROLES = ['operator', 'supervisor', 'manager'];
const normRole = (r) => { const x = String(r == null ? '' : r).trim().toLowerCase(); return VALID_ROLES.includes(x) ? x : ''; };

/**
 * KEPEMILIKAN FIELD farm-config-push per role. Server tidak punya konsep login, jadi role datang dari body
 * (dikirim client) — ini PEMBATAS pencegah timpa tak sengaja/dari client usang, BUKAN bukti identitas
 * (itu baru fase 2: role token). Field di luar hak role DIABAIKAN (nilai server dipertahankan), bukan ditolak.
 *
 * ASUMSI yg perlu diverifikasi terhadap client v4.15.x:
 *  - 'chickin' & 'logistics' dibuka utk Manager+Supervisor: Supervisor mengisi kartu Chick-in & Data DOC / Pakan
 *    (Teknis), Manager mereset log pakan/DOC saat Tutup Siklus, dan keduanya mem-push SELURUH config tiap simpan.
 *  - Setelan Pelebaran Area (Supervisor) ikut di kandang_config ATAU doc_info — kalau di kandang_config,
 *    pindahkan 'structure' -> ['manager','supervisor'] atau pisahkan kolomnya.
 */
const CONFIG_GROUP_ROLES = {
  cycle:     ['manager'],               // cycle_id, cycle_started_at
  structure: ['manager'],               // barn_count, floor_count, barn_names, floors, material, kandang_config
  profile:   ['manager'],               // df{} + loc{}
  chickin:   ['manager', 'supervisor'], // chick_in, chick_in_by_barn, pop_per_floor
  logistics: ['manager', 'supervisor'], // doc_info, pakan_config
};
const hasVal = (v) => v !== undefined && v !== null && v !== '' && !(Array.isArray(v) && v.length === 0);
/** Grup mana yang benar-benar dibawa body ini (utk log yg tidak berisik). */
function groupsCarried(b) {
  const g = [];
  if (hasVal(b.cycleId) || hasVal(b.cycleStartedAt)) g.push('cycle');
  if (['barnCount', 'floorCount', 'barnNames', 'floors', 'material', 'kandangConfig'].some((k) => hasVal(b[k]))) g.push('structure');
  if (hasVal(b.df) || hasVal(b.loc)) g.push('profile');
  if (['chickIn', 'chickInByBarn', 'popPerFloor'].some((k) => hasVal(b[k]))) g.push('chickin');
  if (hasVal(b.docInfo) || hasVal(b.pakanConfig)) g.push('logistics');
  return g;
}
/**
 * @returns {{role:string, allow:Object<string,boolean>, dropped:string[]}}
 *  enforce=false -> allow selalu true semua (perilaku lama); dropped = apa yg AKAN diabaikan bila enforce.
 */
function configPlan(role, enforce, b) {
  const allow = {}; const wouldDrop = [];
  const carried = groupsCarried(b || {});
  for (const grp of Object.keys(CONFIG_GROUP_ROLES)) {
    const ok = !!role && CONFIG_GROUP_ROLES[grp].includes(role);
    allow[grp] = enforce ? ok : true;
    if (!ok && carried.includes(grp)) wouldDrop.push(grp);
  }
  return { role, allow, dropped: wouldDrop };
}


function createRiskRouter({ pool, auth, requireSuperAdmin }) {
  if (typeof auth !== 'function' || typeof requireSuperAdmin !== 'function') {
    throw new Error(
      'createRiskRouter requires { pool, auth, requireSuperAdmin } — pass your ' +
      'existing auth and requireSuperAdmin middleware from index.js, not new ones.'
    );
  }

  const express = require('express');
  const rateLimitPkg = require('express-rate-limit');
  const rateLimit = rateLimitPkg.rateLimit || rateLimitPkg; // supports both v6/v7 (default export) and v8 (named export)
  const ipKeyGenerator = rateLimitPkg.ipKeyGenerator; // v8+ only; undefined on older installs, handled below
  const router = express.Router();

  // ==========================================================================
  // v2.14.0 — P0: auth Farm Sync Key terpusat, mode log-only/enforce, gerbang versi & role.
  // DWP99_ENFORCE_AUTH dibaca TIAP request (ubah di Render -> restart otomatis; tak perlu deploy kode).
  // ==========================================================================
  const ENFORCE = () => String(process.env.DWP99_ENFORCE_AUTH || '').toLowerCase() === 'true';
  const _warnAt = new Map();
  /** console.warn dibatasi 1x / 10 menit per kunci supaya log Render tidak banjir (telemetry rutin). */
  function warnThrottled(key, msg) {
    const now = Date.now();
    if (now - (_warnAt.get(key) || 0) < 10 * 60 * 1000) return;
    _warnAt.set(key, now);
    if (_warnAt.size > 2000) _warnAt.clear();
    console.warn(`[dwp99/auth ${ENFORCE() ? 'ENFORCE' : 'log-only'}] ${msg}`);
  }

  /** Tidak di-cache sengaja: volume kecil, dan cache bikin rotasi key terlihat basi. */
  async function verifyFarmKey(farmCode, keyHash) {
    if (!farmCode || !keyHash) return { ok: false, status: 400, error: 'missing_fields' };
    const access = await pool.query(`SELECT key_hash FROM dwp99_trial.farm_access WHERE farm_code = $1`, [farmCode]);
    if (!access.rows.length) return { ok: false, status: 404, error: 'farm_not_registered' };
    if (!safeEq(access.rows[0].key_hash, keyHash)) return { ok: false, status: 403, error: 'key_mismatch' };
    return { ok: true };
  }

  /**
   * telemetry/teknis: bila body membawa farmCode, keyHash WAJIB cocok (saat enforce).
   * Tanpa farmCode = device trial mandiri (lead-gen) -> tetap diterima; ia tak bisa menulis ke farm manapun
   * karena farm-latest memfilter via leads.farm_code.
   * @returns {null | {status:number,error:string}} null = lanjut
   */
  async function checkIngestAuth(b, route) {
    if (!b.farmCode) return null;
    const r = await verifyFarmKey(b.farmCode, b.keyHash);
    if (r.ok) return null;
    const reason = !b.keyHash ? 'keyHash_tidak_dikirim' : r.error;
    warnThrottled(`${route}|${b.farmCode}|${reason}`, `${route} farm=${b.farmCode} device=${b.deviceId} alasan=${reason}`);
    if (!ENFORCE()) return null;
    return { status: r.status === 400 ? 401 : r.status, error: r.status === 400 ? 'key_required' : r.error };
  }

  const clientVersionOf = (req, b) => String((b && b.clientVersion) || req.headers['x-dwp99-client-version'] || '').trim();
  /** Aktif HANYA bila env DWP99_MIN_CLIENT_VERSION diset (pilihan sadar pemilik). Hanya utk TULIS config, bukan baca. */
  function versionGate(req, b, route) {
    const min = process.env.DWP99_MIN_CLIENT_VERSION;
    if (!min) return null;
    const v = clientVersionOf(req, b);
    if (v && verCmp(v, min) >= 0) return null;
    warnThrottled(`${route}|ver|${b.farmCode}|${v || '-'}`, `${route} farm=${b.farmCode} versi=${v || '(tidak dikirim)'} < min ${min}`);
    return { status: 426, error: 'client_update_required', minVersion: min, yourVersion: v || null };
  }
  /** Aksi destruktif/penting: Manager saja (saat enforce). Role dari body = pembatas, bukan bukti identitas. */
  function roleGate(b, allowed, route) {
    const role = normRole(b.role);
    if (role && allowed.includes(role)) return null;
    warnThrottled(`${route}|role|${b.farmCode}|${role || '-'}`, `${route} farm=${b.farmCode} role=${role || '(tidak dikirim)'} tidak diizinkan (butuh ${allowed.join('/')})`);
    return ENFORCE() ? { status: 403, error: 'role_not_allowed' } : null;
  }

  // Same shape as index.js's enumerationLimiter — this endpoint is public
  // (DWP-99 trial devices have no JWT/login), so it needs its own throttle
  // instead of `auth` to stop abuse.
  //
  // NOTE: index.js's own enumerationLimiter uses `req.headers['cf-connecting-ip']
  // || req.ip` as its keyGenerator. If your installed express-rate-limit is
  // v7+, that exact pattern throws/warns ERR_ERL_KEY_GEN_IPV6 (an IPv6 address
  // can be written multiple equivalent ways, so using it raw as a key lets
  // someone bypass the limit by varying the representation) — worth checking
  // that on enumerationLimiter too, not just here. This route uses the
  // library's own ipKeyGenerator() to normalize when available.
  // v2.15.0: kuota per farm+device (bukan per-IP). WiFi farm = satu IP publik (NAT) utk semua gadget, jadi limiter
  // per-IP membuat gadget saling berebut kuota -> 429 diam-diam yg tampak sbg "sync tidak jalan". deviceId bisa
  // dipalsukan, maka PLAFON per-IP (longgar, 600/15 mnt) tetap dipasang sebagai pengaman brute-force keyHash/spam.
  const ipKey = (req) => req.headers['cf-connecting-ip'] || (ipKeyGenerator ? ipKeyGenerator(req.ip) : req.ip);
  const devKey = (req) => {
    const x = req.body || {};
    return (typeof x.farmCode === 'string' && typeof x.deviceId === 'string' && x.farmCode && x.deviceId &&
            x.farmCode.length <= 64 && x.deviceId.length <= 128) ? `d:${x.farmCode}|${x.deviceId}` : null;
  };
  const LIMIT_MSG = { error: 'Terlalu banyak permintaan. Coba lagi dalam 15 menit.' };
  const trialIpCeiling = rateLimit({ windowMs: 15 * 60 * 1000, max: 600, keyGenerator: ipKey, message: LIMIT_MSG });
  const mkDeviceLimiter = (maxDevice, maxAnon) => rateLimit({
    windowMs: 15 * 60 * 1000,
    max: (req) => (devKey(req) ? maxDevice : maxAnon), // tanpa farmCode+deviceId (trial mandiri) tetap per-IP & ketat
    keyGenerator: (req) => devKey(req) || `i:${ipKey(req)}`,
    message: LIMIT_MSG,
  });
  // Array middleware: Express meratakan otomatis di router.post(path, [a, b], handler).
  const trialTelemetryLimiter = [trialIpCeiling, mkDeviceLimiter(120, 60)];

  const signupLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 20, // satu orang wajar submit sekali; ini jaga-jaga dari spam/bot, bukan batas normal
    keyGenerator: (req) => req.headers['cf-connecting-ip'] || (ipKeyGenerator ? ipKeyGenerator(req.ip) : req.ip),
    message: { error: 'Terlalu banyak permintaan. Coba lagi dalam 15 menit.' },
  });

  /**
   * POST /api/risk/calculate
   * Paid-tenant use. `auth` is index.js's own middleware — any logged-in
   * user (Operator/Supervisor/Manager) may call this; it's a stateless
   * calculation with no floorId, so no verifyFloorOwnership check applies
   * (nothing tenant-specific is read or written).
   */
  router.post('/risk/calculate', auth, (req, res) => {
    try {
      const result = evaluate(req.body || {});
      res.json(result);
    } catch (e) {
      res.status(400).json({ error: 'invalid_input', message: e.message });
    }
  });

  /**
   * POST /api/dwp99/trial/telemetry
   * DWP-99 trial/lead ingestion. Deliberately NOT behind `auth` — DWP-99
   * field installs are not BroilerOS tenant users and have no JWT to send.
   * Protected instead by trialTelemetryLimiter, same spirit as index.js's
   * enumerationLimiter on other public endpoints (/api/clients/resolve etc.)
   *
   * v3.6.0 fase 2: menerima culling/afkir/panenBertahap, farmCode, dan
   * history (audit trail) juga — lihat neon-migration-003-teknis-audit.sql.
   * Semuanya opsional/backward-compatible: device versi lama yang belum
   * mengirim field ini tetap diterima normal (COALESCE ke 0/NULL).
   */
  router.post('/dwp99/trial/telemetry', trialTelemetryLimiter, async (req, res) => {
    const b = req.body || {};
    if (!b.deviceId) {
      return res.status(400).json({ error: 'missing_device_id' });
    }
    try {
      const denied = await checkIngestAuth(b, 'telemetry');
      if (denied) return res.status(denied.status).json({ error: denied.error });
      const result = evaluate(b);

      const client = await pool.connect();
      try {
        await client.query('BEGIN');

        // Ensure a lead row exists for this device (idempotent).
        const leadRes = await client.query(
          `INSERT INTO dwp99_trial.leads (device_id, display_name, phone_number, farm_label, farm_code, first_seen_at, last_seen_at)
           VALUES ($1, $2, $3, $4, $5, now(), now())
           ON CONFLICT (device_id)
           DO UPDATE SET last_seen_at = now(),
                         display_name = COALESCE(EXCLUDED.display_name, dwp99_trial.leads.display_name),
                         phone_number = COALESCE(EXCLUDED.phone_number, dwp99_trial.leads.phone_number),
                         farm_code = COALESCE(EXCLUDED.farm_code, dwp99_trial.leads.farm_code)
           RETURNING id`,
          [b.deviceId, b.displayName || null, b.phoneNumber || null, b.farmLabel || null, b.farmCode || null]
        );
        const leadId = leadRes.rows[0].id;

        // v2.3.0: clientRecordId + unitKey are optional/backward-compatible —
        // devices still on pre-Opsi-A builds simply send null for both, and
        // farm-latest's DISTINCT ON fallback (see below) still works for them.
        // v2.9.0: field baru client v4.5.0 — Mortalitas/Culling/Afkir Pagi+
        // Malam (mortality/culling/afkir lama TETAP = total, tidak berubah
        // artinya), Berat Jantan/Betina, Kondisi Ayam (khusus Operator,
        // menggantikan Laporan WA Harian utk role itu) — lihat
        // neon-migration-013-telemetri-v450-fields.sql.
        await client.query(
          `INSERT INTO dwp99_trial.trial_records
             (lead_id, unit_label, age_days, population, temperature, humidity, mortality, wind_speed,
              water_liters, feed_kg, body_weight, culling, afkir, panen_bertahap, history, thi, thi_zone,
              risk_score, risk_level, risk_breakdown, engine_version, recorded_at, client_record_id, unit_key,
              mortality_pagi, mortality_malam, culling_pagi, culling_malam, afkir_pagi, afkir_malam,
              body_weight_jantan, body_weight_betina,
              sebaran_ayam, sebaran_ayam_lain, kondisi_ayam, kondisi_ayam_panting, kondisi_ayam_sakit,
              kondisi_ayam_lain, catatan_operator, cycle_id,
              temp_min, temp_max, density, obat_pagi, obat_sore)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21, COALESCE($22, now()),$23,$24,
                   $25,$26,$27,$28,$29,$30,$31,$32,$33,$34,$35,$36,$37,$38,$39,$40,
                   $41,$42,$43,$44,$45)`,
          [
            leadId, b.unitLabel || null, b.ageDays || 0, b.population || 0, b.temperature, b.humidity,
            b.mortality || 0, b.windSpeed ?? 2, b.waterLiters || 0, b.feedKg || 0, b.bodyWeight || null,
            b.culling || 0, b.afkir || 0, b.panenBertahap || 0, b.history ? JSON.stringify(b.history) : null,
            result.thi, result.thiZone, result.risk, result.riskLevel,
            JSON.stringify(result.breakdown), result.engineVersion, b.recordedAt || null,
            b.clientRecordId || null, b.unitKey || null,
            b.mortalityPagi ?? null, b.mortalityMalam ?? null, b.cullingPagi ?? null, b.cullingMalam ?? null,
            b.afkirPagi ?? null, b.afkirMalam ?? null,
            b.bodyWeightJantan ?? null, b.bodyWeightBetina ?? null,
            b.sebaranAyam || null, b.sebaranAyamLain || null, b.kondisiAyam || null, b.kondisiAyamPanting ?? null,
            b.kondisiAyamSakit || null, b.kondisiAyamLain || null, b.catatanOperator || null,
            b.cycleId || null, // v2.11.0
            numOrNull(b.tempMin), numOrNull(b.tempMax), numOrNull(b.density), // v2.13.0
            b.obatPagi || null, b.obatSore || null,
          ]
        );

        await client.query('COMMIT');
        console.log(`[dwp99/trial/telemetry] OK: unit=${b.unitLabel} age=${b.ageDays} farm=${b.farmCode} leadId=${leadId}`);
        res.json({ ok: true, leadId, ...result });
      } catch (e) {
        await client.query('ROLLBACK');
        throw e;
      } finally {
        client.release();
      }
    } catch (e) {
      // FIX: sebelumnya error asli (mis. tabel/kolom belum ada, koneksi pool
      // gagal, constraint violation) TIDAK PERNAH masuk log server — hanya
      // dikirim ke client sebagai JSON, yang tidak ditampilkan detail di
      // DWP-99 (cuma jadi status "Belum Sinkron"/merah). Ini sebab log Render
      // tetap kosong walau pengiriman data tetap gagal. Sekarang error asli
      // dicatat supaya kegagalan berikutnya benar-benar terlihat di log.
      console.error('[dwp99/trial/telemetry] gagal:', e.message, e.stack);
      res.status(500).json({ error: 'server_error', message: e.message });
    }
  });

  /**
   * POST /api/dwp99/trial/teknis
   * Kategori data baru (v3.6.0 fase 2) — pengaturan Teknis harian
   * (ventilasi/suhu/cooling) dari layar Supervisor DWP-99. Sama seperti
   * /dwp99/trial/telemetry: publik + rate-limited, bukan behind `auth`,
   * karena device trial tidak punya JWT. Tidak menyentuh evaluate() —
   * data ini murni disimpan, tidak dipakai untuk skor risiko backend.
   */
  router.post('/dwp99/trial/teknis', trialTelemetryLimiter, async (req, res) => {
    const b = req.body || {};
    if (!b.deviceId) {
      return res.status(400).json({ error: 'missing_device_id' });
    }
    try {
      const denied = await checkIngestAuth(b, 'teknis');
      if (denied) return res.status(denied.status).json({ error: denied.error });
      const client = await pool.connect();
      try {
        await client.query('BEGIN');

        const leadRes = await client.query(
          `INSERT INTO dwp99_trial.leads (device_id, display_name, phone_number, farm_label, farm_code, first_seen_at, last_seen_at)
           VALUES ($1, $2, $3, $4, $5, now(), now())
           ON CONFLICT (device_id)
           DO UPDATE SET last_seen_at = now(),
                         display_name = COALESCE(EXCLUDED.display_name, dwp99_trial.leads.display_name),
                         phone_number = COALESCE(EXCLUDED.phone_number, dwp99_trial.leads.phone_number),
                         farm_code = COALESCE(EXCLUDED.farm_code, dwp99_trial.leads.farm_code)
           RETURNING id`,
          [b.deviceId, b.displayName || null, b.phoneNumber || null, b.farmLabel || null, b.farmCode || null]
        );
        const leadId = leadRes.rows[0].id;

        // v2.9.0: panenEntries/panenTotal — Panen Bertahap pindah ke Teknis
        // (client v4.5.0, Supervisor-only, bisa >1 entri/hari) — lihat
        // neon-migration-013-telemetri-v450-fields.sql.
        await client.query(
          `INSERT INTO dwp99_trial.tek_records
             (lead_id, unit_label, age_days, fan_active, fan_total, set_temp, wind_target,
              cooling_pad, inlet, heater, water_pump, notes, history, recorded_at, client_record_id, unit_key,
              panen_entries, panen_total, cycle_id,
              heat_offset, min_vent, fan_modes, fan_on_s, fan_off_s, cool_temp)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13, COALESCE($14, now()),$15,$16,$17,$18,$19,
                   $20,$21,$22,$23,$24,$25)`,
          [
            leadId, b.unitLabel || null, b.ageDays || 0, b.fanActive ?? null, b.fanTotal ?? null,
            b.setTemp ?? null, b.windTarget ?? null, b.coolingPad || null, b.inlet || null,
            b.heater || null, b.waterPump || null, b.notes || null,
            b.history ? JSON.stringify(b.history) : null, b.recordedAt || null,
            b.clientRecordId || null, b.unitKey || null,
            b.panenEntries ? JSON.stringify(b.panenEntries) : null, b.panenTotal ?? null,
            b.cycleId || null, // v2.11.0
            numOrNull(b.heatOffset), numOrNull(b.minVent), // v2.13.0
            Array.isArray(b.fanModes) ? JSON.stringify(b.fanModes) : null,
            intOrNull(b.fanOnS), intOrNull(b.fanOffS), numOrNull(b.coolTemp),
          ]
        );

        await client.query('COMMIT');
        console.log(`[dwp99/trial/teknis] OK: unit=${b.unitLabel} age=${b.ageDays} farm=${b.farmCode} leadId=${leadId}`);
        res.json({ ok: true, leadId });
      } catch (e) {
        await client.query('ROLLBACK');
        throw e;
      } finally {
        client.release();
      }
    } catch (e) {
      console.error('[dwp99/trial/teknis] gagal:', e.message, e.stack);
      res.status(500).json({ error: 'server_error', message: e.message });
    }
  });

  /**
   * GET /api/dwp99/trial/leads
   * Powers the "Prospek DWP-99" panel in BroilerOS's Global Monitor. Reads
   * from the dwp99_trial.lead_readiness view (see
   * neon-dwp99-trial-schema.sql) — ungraduated leads only, ranked by report
   * volume. Gated to Super Admin, same as /api/admin/clients.
   */
  router.get('/dwp99/trial/leads', auth, requireSuperAdmin, async (req, res) => {
    try {
      // NOTE: lead_readiness is a VIEW defined in neon-dwp99-trial-schema.sql
      // (migration 001), which this file doesn't have visibility into — so
      // farm_code is deliberately NOT added to the view query below (that
      // would break if the view doesn't already pass that column through).
      // Instead it's fetched from `leads` directly (schema known, added by
      // migration 003) and merged here. If you'd rather have the view itself
      // expose farm_code, that's a small edit to lead_readiness's CREATE VIEW
      // statement — outside what this file can safely change blind.
      const result = await pool.query(
        `SELECT id, device_id, display_name, phone_number, farm_label,
                first_seen_at, last_seen_at, total_reports, high_risk_reports,
                distinct_units_reported, last_report_at, high_risk_pct
         FROM dwp99_trial.lead_readiness
         ORDER BY total_reports DESC
         LIMIT 200`
      );
      const ids = result.rows.map(r => r.id);
      let codeById = {};
      if (ids.length) {
        const codes = await pool.query(
          `SELECT id, farm_code FROM dwp99_trial.leads WHERE id = ANY($1)`,
          [ids]
        );
        codeById = Object.fromEntries(codes.rows.map(r => [r.id, r.farm_code]));
      }
      result.rows = result.rows.map(r => ({ ...r, farm_code: codeById[r.id] || null }));
      res.json({ leads: result.rows });
    } catch (e) {
      console.error('[dwp99/trial/leads] gagal:', e.message, e.stack);
      res.status(500).json({ error: 'server_error', message: e.message });
    }
  });

  /**
   * POST /api/dwp99/trial/signup
   * Landing page pre-install signup (dwp99-landing.html). Deliberately NOT
   * behind `auth` — sama seperti /dwp99/trial/telemetry, ini bukan tenant
   * user berautentikasi. Beda dari /dwp99/trial/telemetry: belum ada
   * deviceId di titik ini (orang belum install), jadi disimpan terpisah di
   * dwp99_trial.landing_signups (lihat neon-migration-005-landing-signups.sql),
   * dikorelasikan manual ke dwp99_trial.leads lewat nomor whatsapp kalau
   * perlu nanti.
   */
  // v2.17.0: asal pendaftar (?src=tiktok dst) + pencatatan kunjungan/unduhan + rekap. Butuh neon-migration-018.
  const cleanSrc = (v) => String(v || '').toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 24) || null;

  router.post('/dwp99/trial/signup', signupLimiter, async (req, res) => {
    const b = req.body || {};
    if (!b.whatsapp || String(b.whatsapp).replace(/\D/g, '').length < 9) {
      return res.status(400).json({ error: 'invalid_whatsapp' });
    }
    const base = [b.name || null, b.whatsapp, b.ownershipStatus || null];
    try {
      try {
        await pool.query(
          `INSERT INTO dwp99_trial.landing_signups (name, whatsapp, ownership_status, source)
           VALUES ($1, $2, $3, $4)`,
          [...base, cleanSrc(b.source)]
        );
      } catch (e) {
        if (e.code !== '42703') throw e; // kolom source belum ada (migrasi 018 belum dijalankan) -> pendaftar tetap tersimpan
        await pool.query(
          `INSERT INTO dwp99_trial.landing_signups (name, whatsapp, ownership_status)
           VALUES ($1, $2, $3)`,
          base
        );
      }
      res.json({ ok: true });
    } catch (e) {
      console.error('[dwp99/trial/signup] gagal:', e.message, e.stack);
      res.status(500).json({ error: 'server_error', message: e.message });
    }
  });

  /** Event anonim dari landing/halaman unduh. Tidak menyimpan IP maupun user-agent. */
  const SITE_EVENTS = ['view', 'open_app', 'download'];
  const SITE_PAGES = ['landing', 'download'];
  const eventLimiter = rateLimit({
    windowMs: 15 * 60 * 1000, max: 120, keyGenerator: ipKey, message: LIMIT_MSG,
  });
  router.post('/dwp99/trial/event', eventLimiter, async (req, res) => {
    const b = req.body || {};
    if (!SITE_EVENTS.includes(b.event) || !SITE_PAGES.includes(b.page)) {
      return res.status(400).json({ error: 'invalid_event' });
    }
    const vid = String(b.visitorId || '').replace(/[^a-zA-Z0-9-]/g, '').slice(0, 40) || null;
    try {
      await pool.query(
        `INSERT INTO dwp99_trial.site_events (event, page, source, visitor_id) VALUES ($1, $2, $3, $4)`,
        [b.event, b.page, cleanSrc(b.source), vid]
      );
      res.json({ ok: true });
    } catch (e) {
      console.error('[dwp99/trial/event] gagal:', e.message);
      res.status(500).json({ error: 'server_error' });
    }
  });

  /**
   * Rekap untuk pemilik. Dilindungi env DWP99_STATS_KEY (min. 16 karakter); env kosong = fitur mati.
   * POST + key di body: key tidak masuk URL/log, dan tidak perlu header CORS tambahan.
   */
  const statsLimiter = rateLimit({
    windowMs: 15 * 60 * 1000, max: 30, keyGenerator: ipKey, message: LIMIT_MSG,
  });
  router.post('/dwp99/trial/stats', statsLimiter, async (req, res) => {
    const secret = String(process.env.DWP99_STATS_KEY || '');
    if (secret.length < 16) return res.status(503).json({ error: 'stats_disabled' });
    const b = req.body || {};
    const sha = (v) => require('crypto').createHash('sha256').update(String(v)).digest();
    if (!require('crypto').timingSafeEqual(sha(b.key || ''), sha(secret))) {
      return res.status(401).json({ error: 'wrong_key' });
    }
    const days = Math.min(365, Math.max(1, parseInt(b.days, 10) || 30));
    const since = `created_at >= now() - ($1::int * interval '1 day')`;
    const warnings = [];
    const q = async (label, sql, params = []) => {
      try { return (await pool.query(sql, params)).rows; }
      catch (e) {
        console.error(`[dwp99/trial/stats] ${label}:`, e.message);
        warnings.push(label);
        return [];
      }
    };
    const totals = await q('totals',
      `SELECT page, event, count(*)::int AS total, count(DISTINCT visitor_id)::int AS uniq
         FROM dwp99_trial.site_events WHERE ${since} GROUP BY page, event ORDER BY page, event`, [days]);
    const bySource = await q('bySource',
      `SELECT COALESCE(source, '(langsung)') AS source,
              count(DISTINCT visitor_id) FILTER (WHERE event = 'view')::int AS visitors,
              count(DISTINCT visitor_id) FILTER (WHERE event = 'download')::int AS downloaders,
              count(DISTINCT visitor_id) FILTER (WHERE event = 'open_app')::int AS openers
         FROM dwp99_trial.site_events WHERE ${since} GROUP BY 1 ORDER BY 2 DESC, 3 DESC LIMIT 50`, [days]);
    const daily = await q('daily',
      `SELECT to_char(created_at AT TIME ZONE 'Asia/Jakarta', 'YYYY-MM-DD') AS day,
              count(*) FILTER (WHERE event = 'view')::int AS views,
              count(*) FILTER (WHERE event = 'download')::int AS downloads,
              count(*) FILTER (WHERE event = 'open_app')::int AS opens
         FROM dwp99_trial.site_events WHERE ${since} GROUP BY 1 ORDER BY 1 DESC`, [days]);
    const signups = await q('signups',
      `SELECT name, whatsapp, ownership_status, source, created_at
         FROM dwp99_trial.landing_signups ORDER BY created_at DESC NULLS LAST LIMIT 500`);
    const signupTotal = await q('signupTotal', `SELECT count(*)::int AS n FROM dwp99_trial.landing_signups`);
    const devices = await q('devices',
      `SELECT display_name, phone_number, farm_label, first_seen_at, last_seen_at
         FROM dwp99_trial.leads ORDER BY last_seen_at DESC NULLS LAST LIMIT 500`);
    const deviceTotal = await q('deviceTotal', `SELECT count(*)::int AS n FROM dwp99_trial.leads`);
    res.set('Cache-Control', 'no-store');
    res.json({
      days, enforceAuth: ENFORCE(), version: VERSION,
      totals, bySource, daily, signups, devices,
      signupTotal: signupTotal[0] ? signupTotal[0].n : null,
      deviceTotal: deviceTotal[0] ? deviceTotal[0].n : null,
      warnings,
    });
  });

  /**
   * POST /api/dwp99/trial/farm-register
   * v2.3.0 (Opsi A) — REWORK TOTAL dari model v2.2.0. Sebelumnya kunci akses
   * baca adalah hash+salt PIN MANAGER LOKAL device ini — bug nyata: tiap
   * device Manager independen menghasilkan salt sendiri saat set-PIN
   * pertama kali (bukan nilai yang didistribusikan/disepakati), jadi
   * device Manager mana pun yang register PALING TERAKHIR menimpa baris
   * satu-satunya utk farm itu di server, device Manager lain otomatis gagal
   * auth (403 pin_mismatch) di kunjungan berikutnya tanpa sebab yang
   * kelihatan. Root cause pasti dari keluhan "sync belum jalan lagi"
   * berulang meski sudah berkali-kali "diperbaiki". Lihat
   * neon-migration-007-farm-sync-v2.sql untuk detail lengkap.
   *
   * MODEL BARU: kunci akses adalah hash dari Farm Sync Key — satu secret
   * acak 128-bit yang dibuat SEKALI oleh device Manager pertama (saat
   * genFarmCode()) lalu didistribusikan APA ADANYA (bukan cuma hash-nya)
   * ke SEMUA device lewat payload Farm Config (jalur QR/file yang sudah
   * ada & dipercaya, dipakai Operator/Supervisor/Manager sama-sama saat
   * setup). Karena nilainya identik di semua device (bukan diturunkan
   * sendiri-sendiri seperti PIN), tidak ada lagi kondisi balapan/timpa —
   * dan karena SEMUA role menerima Farm Config yang sama, akses baca kini
   * otomatis terbuka utk Operator/Supervisor/Manager sekaligus (syarat
   * utama Opsi A: sync dua arah utk semua role, bukan cuma kartu ringkasan
   * Manager). role dicatat murni utk keperluan log/analitik, TIDAK
   * memengaruhi otorisasi — siapa pun yang tahu Farm Sync Key (didapat
   * lewat Farm Config, bukan diketik manual) dianggap device sah farm ini.
   */
  router.post('/dwp99/trial/farm-register', trialTelemetryLimiter, async (req, res) => {
    const b = req.body || {};
    if (!b.farmCode || !b.keyHash) {
      return res.status(400).json({ error: 'missing_fields' });
    }
    try {
      // v2.14.0: dulu SIAPA PUN yg tahu farm_code bisa menimpa key_hash farm lain (ambil alih). Sekarang, bila baris
      // sudah ada: hanya boleh bila keyHash sama (device lain mendaftar ulang key yg sama = normal) ATAU oldKeyHash
      // cocok (rotasi sah). Saat enforce dijaga ATOMIK di SQL (WHERE pada DO UPDATE); log-only: perilaku lama + warning.
      if (ENFORCE()) {
        const r = await pool.query(
          `INSERT INTO dwp99_trial.farm_access (farm_code, key_hash, registered_by, updated_at)
           VALUES ($1, $2, $3, now())
           ON CONFLICT (farm_code)
           DO UPDATE SET key_hash = EXCLUDED.key_hash,
                         registered_by = EXCLUDED.registered_by, updated_at = now()
           WHERE dwp99_trial.farm_access.key_hash = EXCLUDED.key_hash
              OR dwp99_trial.farm_access.key_hash = $4::text`,
          [b.farmCode, b.keyHash, b.deviceId || null, b.oldKeyHash ? String(b.oldKeyHash) : null]
        );
        if (r.rowCount === 0) {
          warnThrottled(`farm-register|takeover|${b.farmCode}`, `farm-register DITOLAK farm=${b.farmCode} device=${b.deviceId}: keyHash beda & oldKeyHash tidak cocok`);
          return res.status(403).json({ error: 'key_mismatch', hint: 'rotasi key wajib menyertakan oldKeyHash' });
        }
      } else {
        const cur = await pool.query(`SELECT key_hash FROM dwp99_trial.farm_access WHERE farm_code = $1`, [b.farmCode]);
        if (cur.rows.length && !safeEq(cur.rows[0].key_hash, b.keyHash) && !(b.oldKeyHash && safeEq(cur.rows[0].key_hash, String(b.oldKeyHash)))) {
          warnThrottled(`farm-register|takeover|${b.farmCode}`, `farm-register akan DITOLAK saat enforce: farm=${b.farmCode} device=${b.deviceId} mencoba mengganti key tanpa oldKeyHash`);
        }
        await pool.query(
          `INSERT INTO dwp99_trial.farm_access (farm_code, key_hash, registered_by, updated_at)
           VALUES ($1, $2, $3, now())
           ON CONFLICT (farm_code)
           DO UPDATE SET key_hash = EXCLUDED.key_hash,
                         registered_by = EXCLUDED.registered_by, updated_at = now()`,
          [b.farmCode, b.keyHash, b.deviceId || null]
        );
      }
      res.json({ ok: true });
    } catch (e) {
      console.error('[dwp99/trial/farm-register] gagal:', e.message, e.stack);
      res.status(500).json({ error: 'server_error', message: e.message });
    }
  });

  /**
   * POST /api/dwp99/trial/farm-latest
   * v2.3.0 (Opsi A) — REWORK TOTAL. Dua perubahan dari v2.2.0:
   *
   * (1) Auth: keyHash terhadap Farm Sync Key bersama (lihat farm-register
   *     di atas), bukan lagi hash PIN Manager — terbuka utk semua role.
   *
   * (2) Payload: v2.2.0 hanya mengembalikan SATU baris TERBARU per unit
   *     (DISTINCT ON), cukup utk kartu ringkasan read-only tapi TIDAK
   *     cukup utk merge sungguhan ke penyimpanan record operasional client
   *     (APP.recs/APP.tekR di HTML) — itu sebab v2.2.0 secara arsitektur
   *     tidak pernah benar-benar "sync", cuma dashboard cloud terpisah.
   *     Sekarang mengembalikan HISTORI record (dibatasi `since` cursor +
   *     LIMIT) lengkap dengan client_record_id + unit_key, supaya device
   *     penerima bisa dedup akurat lewat client_record_id (utamanya) atau
   *     fallback unit_key+age_days+recorded_at (record lama pra-Opsi-A yang
   *     belum punya client_record_id) sebelum menambahkannya ke record
   *     store lokalnya sendiri — bukan cuma ditampilkan.
   *
   *     `since` opsional (ISO timestamp) — device mengirim waktu sync
   *     terakhirnya sendiri supaya payload tidak menarik ulang seluruh
   *     histori farm tiap panggilan (dipanggil berkala, tiap beberapa
   *     menit, oleh SETIAP device/role yang app-nya terbuka).
   */
  // v2.15.0: per farm+device. Client poll tiap 120 dtk = ~8 req/15 mnt; 120 memberi ruang utk paginasi (bootstrap beberapa halaman).
  const farmLatestLimiter = [trialIpCeiling, mkDeviceLimiter(120, 60)];
  /**
   * POST /api/dwp99/trial/farm-config-push
   * v2.4.0 — Menutup celah ditemukan setelah v2.3.0 aktif: tanggal chick-in
   * (dan struktur kandang/lantai) yang diset/diubah Manager SETELAH setup
   * awal tidak pernah sampai ke gadget lain, karena cloud-sync v2.3.0 cuma
   * membawa RECORD OPERASIONAL (Telemetri/Teknis), bukan KONFIGURASI farm.
   * Dipanggil fire-and-forget oleh device Manager tiap saveFarm()/saveBS()
   * (lihat pushFarmConfig() di client) — auth pakai Farm Sync Key yang sama
   * dengan farm-register/farm-latest, satu baris TERBARU per farm (UPSERT).
   * v2.6.0 — tambah floors[] (per-kandang, floor_count lama tetap
   * disinkron = MAX(floors) utk backward-compat), material, df{}/loc{}
   * (Data Farm/Lokasi Farm, client v4.2.0, saveDataLokasiFarm()) —
   * lihat neon-migration-010-farm-profile.sql.
   */
  router.post('/dwp99/trial/farm-config-push', trialTelemetryLimiter, async (req, res) => {
    const b = req.body || {};
    if (!b.farmCode || !b.keyHash) {
      return res.status(400).json({ error: 'missing_fields' });
    }
    try {
      const kv = await verifyFarmKey(b.farmCode, b.keyHash);
      if (!kv.ok) return res.status(kv.status).json({ error: kv.error });
      const vg = versionGate(req, b, 'farm-config-push');
      if (vg) return res.status(vg.status).json({ error: vg.error, minVersion: vg.minVersion, yourVersion: vg.yourVersion });
      const role = normRole(b.role);
      if (ENFORCE() && !role) {
        warnThrottled(`farm-config-push|norole|${b.farmCode}`, `farm-config-push farm=${b.farmCode} ditolak: role tidak dikirim`);
        return res.status(403).json({ error: 'role_required' });
      }
      const plan = configPlan(role, ENFORCE(), b);
      if (plan.dropped.length) {
        warnThrottled(`farm-config-push|drop|${b.farmCode}|${role || '-'}|${plan.dropped.join(',')}`,
          `farm-config-push farm=${b.farmCode} device=${b.deviceId} role=${role || '(tidak dikirim)'} membawa field milik role lain: [${plan.dropped.join(', ')}] -> ${ENFORCE() ? 'DIABAIKAN' : 'akan diabaikan saat enforce'}`);
      }
      const A = plan.allow; // {cycle,structure,profile,chickin,logistics} boolean

      const df = b.df || {};
      const loc = b.loc || {};
      await pool.query(
        `INSERT INTO dwp99_trial.farm_config
           (farm_code, chick_in, chick_in_by_barn, cycle_id, pop_per_floor, barn_count, floor_count, barn_names,
            floors, material, kandang_config, doc_info, pakan_config, manager_name, manager_phone, manager_email,
            province, city, district, village, dusun, rt_rw, street, postal_code,
            updated_by, cycle_started_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26, now())
         ON CONFLICT (farm_code) DO UPDATE SET
           -- v2.11.0 GUARD: kelompok siklus hanya diubah bila cycle_started_at kiriman >= yang tersimpan
           -- (atau yang tersimpan masih NULL). v2.14.0: SETIAP kolom juga dijaga flag role ($27..$31, lihat
           -- CONFIG_GROUP_ROLES) — field di luar hak role dipertahankan nilai servernya (atomik, satu statement).
           chick_in = CASE WHEN $30::boolean AND (dwp99_trial.farm_config.cycle_started_at IS NULL OR EXCLUDED.cycle_started_at >= dwp99_trial.farm_config.cycle_started_at) THEN EXCLUDED.chick_in ELSE dwp99_trial.farm_config.chick_in END,
           cycle_id = CASE WHEN $27::boolean AND (dwp99_trial.farm_config.cycle_started_at IS NULL OR EXCLUDED.cycle_started_at >= dwp99_trial.farm_config.cycle_started_at) THEN COALESCE(EXCLUDED.cycle_id, dwp99_trial.farm_config.cycle_id) ELSE dwp99_trial.farm_config.cycle_id END,
           cycle_started_at = CASE WHEN $27::boolean AND (dwp99_trial.farm_config.cycle_started_at IS NULL OR EXCLUDED.cycle_started_at >= dwp99_trial.farm_config.cycle_started_at) THEN COALESCE(EXCLUDED.cycle_started_at, dwp99_trial.farm_config.cycle_started_at) ELSE dwp99_trial.farm_config.cycle_started_at END,
           pop_per_floor = CASE WHEN $30::boolean THEN EXCLUDED.pop_per_floor ELSE dwp99_trial.farm_config.pop_per_floor END,
           barn_count = CASE WHEN $28::boolean THEN EXCLUDED.barn_count ELSE dwp99_trial.farm_config.barn_count END,
           floor_count = CASE WHEN $28::boolean THEN EXCLUDED.floor_count ELSE dwp99_trial.farm_config.floor_count END,
           barn_names = CASE WHEN $28::boolean THEN EXCLUDED.barn_names ELSE dwp99_trial.farm_config.barn_names END,
           chick_in_by_barn = CASE WHEN $30::boolean AND (dwp99_trial.farm_config.cycle_started_at IS NULL OR EXCLUDED.cycle_started_at >= dwp99_trial.farm_config.cycle_started_at) THEN COALESCE(EXCLUDED.chick_in_by_barn, dwp99_trial.farm_config.chick_in_by_barn) ELSE dwp99_trial.farm_config.chick_in_by_barn END,
           floors = CASE WHEN $28::boolean THEN COALESCE(EXCLUDED.floors, dwp99_trial.farm_config.floors) ELSE dwp99_trial.farm_config.floors END,
           material = CASE WHEN $28::boolean THEN COALESCE(EXCLUDED.material, dwp99_trial.farm_config.material) ELSE dwp99_trial.farm_config.material END,
           kandang_config = CASE WHEN $28::boolean THEN COALESCE(EXCLUDED.kandang_config, dwp99_trial.farm_config.kandang_config) ELSE dwp99_trial.farm_config.kandang_config END,
           doc_info = CASE WHEN $31::boolean AND ((dwp99_trial.farm_config.cycle_started_at IS NULL OR EXCLUDED.cycle_started_at >= dwp99_trial.farm_config.cycle_started_at) OR (EXCLUDED.cycle_id IS NOT NULL AND EXCLUDED.cycle_id = dwp99_trial.farm_config.cycle_id)) THEN COALESCE(EXCLUDED.doc_info, dwp99_trial.farm_config.doc_info) ELSE dwp99_trial.farm_config.doc_info END,
           pakan_config = CASE WHEN $31::boolean AND ((dwp99_trial.farm_config.cycle_started_at IS NULL OR EXCLUDED.cycle_started_at >= dwp99_trial.farm_config.cycle_started_at) OR (EXCLUDED.cycle_id IS NOT NULL AND EXCLUDED.cycle_id = dwp99_trial.farm_config.cycle_id)) THEN COALESCE(EXCLUDED.pakan_config, dwp99_trial.farm_config.pakan_config) ELSE dwp99_trial.farm_config.pakan_config END,
           manager_name = CASE WHEN $29::boolean THEN COALESCE(EXCLUDED.manager_name, dwp99_trial.farm_config.manager_name) ELSE dwp99_trial.farm_config.manager_name END,
           manager_phone = CASE WHEN $29::boolean THEN COALESCE(EXCLUDED.manager_phone, dwp99_trial.farm_config.manager_phone) ELSE dwp99_trial.farm_config.manager_phone END,
           manager_email = CASE WHEN $29::boolean THEN COALESCE(EXCLUDED.manager_email, dwp99_trial.farm_config.manager_email) ELSE dwp99_trial.farm_config.manager_email END,
           province = CASE WHEN $29::boolean THEN COALESCE(EXCLUDED.province, dwp99_trial.farm_config.province) ELSE dwp99_trial.farm_config.province END,
           city = CASE WHEN $29::boolean THEN COALESCE(EXCLUDED.city, dwp99_trial.farm_config.city) ELSE dwp99_trial.farm_config.city END,
           district = CASE WHEN $29::boolean THEN COALESCE(EXCLUDED.district, dwp99_trial.farm_config.district) ELSE dwp99_trial.farm_config.district END,
           village = CASE WHEN $29::boolean THEN COALESCE(EXCLUDED.village, dwp99_trial.farm_config.village) ELSE dwp99_trial.farm_config.village END,
           dusun = CASE WHEN $29::boolean THEN COALESCE(EXCLUDED.dusun, dwp99_trial.farm_config.dusun) ELSE dwp99_trial.farm_config.dusun END,
           rt_rw = CASE WHEN $29::boolean THEN COALESCE(EXCLUDED.rt_rw, dwp99_trial.farm_config.rt_rw) ELSE dwp99_trial.farm_config.rt_rw END,
           street = CASE WHEN $29::boolean THEN COALESCE(EXCLUDED.street, dwp99_trial.farm_config.street) ELSE dwp99_trial.farm_config.street END,
           postal_code = CASE WHEN $29::boolean THEN COALESCE(EXCLUDED.postal_code, dwp99_trial.farm_config.postal_code) ELSE dwp99_trial.farm_config.postal_code END,
           updated_by = EXCLUDED.updated_by, updated_at = now()`,
        [b.farmCode, b.chickIn || null, b.chickInByBarn ? JSON.stringify(b.chickInByBarn) : null,
         b.cycleId || null, b.popPerFloor || null,
         b.barnCount || null, b.floorCount || null, b.barnNames ? JSON.stringify(b.barnNames) : null,
         b.floors ? JSON.stringify(b.floors) : null, b.material || null,
         b.kandangConfig ? JSON.stringify(b.kandangConfig) : null,
         b.docInfo ? JSON.stringify(b.docInfo) : null,
         b.pakanConfig ? JSON.stringify(b.pakanConfig) : null,
         df.managerName || null, df.phone || null, df.email || null,
         loc.province || null, loc.city || null, loc.district || null, loc.village || null,
         loc.dusun || null, loc.rtRw || null, loc.street || null, loc.postalCode || null,
         b.deviceId || null, b.cycleStartedAt || null,
         A.cycle, A.structure, A.profile, A.chickin, A.logistics]
      );
      res.json({ ok: true });
    } catch (e) {
      console.error('[dwp99/trial/farm-config-push] gagal:', e.message, e.stack);
      res.status(500).json({ error: 'server_error', message: e.message });
    }
  });

  /**
   * POST /api/dwp99/trial/farm-reset-push
   * v2.5.0 — Dua tingkat hapus siklus (keputusan HEMITA setelah ditemukan
   * clrData() sebelumnya SELALU menghapus SEMUA siklus tanpa filter cycleId,
   * dan tidak pernah tersinkron ke gadget lain sama sekali):
   *   - eventType 'cycle_clear' + cycleId: histori siklus LAIN tetap ada
   *   - eventType 'full_wipe' (cycleId null): wipe total, HANYA setelah
   *     Manager verifikasi ulang PIN-nya sendiri di client (bukan SPW —
   *     lihat catatan di client, SPW cuma fallback login lama, bukan
   *     gerbang aksi destruktif)
   * Device pemicu sudah hapus lokal duluan (tidak menunggu roundtrip ini);
   * endpoint ini murni mencatat event supaya gadget LAIN ikut menghapus
   * lewat farm-latest. full_wipe juga mencatat farm_config.archived_at —
   * PENANDA PASIF SAJA per keputusan HEMITA, belum mengubah perilaku
   * apapun di app/API ini.
   */
  router.post('/dwp99/trial/farm-reset-push', trialTelemetryLimiter, async (req, res) => {
    const b = req.body || {};
    if (!b.farmCode || !b.keyHash || !['cycle_clear', 'full_wipe'].includes(b.eventType)) {
      return res.status(400).json({ error: 'missing_fields' });
    }
    try {
      const kv = await verifyFarmKey(b.farmCode, b.keyHash);
      if (!kv.ok) return res.status(kv.status).json({ error: kv.error });
      const vg = versionGate(req, b, 'farm-reset-push');
      if (vg) return res.status(vg.status).json({ error: vg.error, minVersion: vg.minVersion, yourVersion: vg.yourVersion });
      const rg = roleGate(b, ['manager'], 'farm-reset-push');
      if (rg) return res.status(rg.status).json({ error: rg.error });

      await pool.query(
        `INSERT INTO dwp99_trial.farm_reset_events (farm_code, event_type, cycle_id, device_id)
         VALUES ($1,$2,$3,$4)`,
        [b.farmCode, b.eventType, b.eventType === 'cycle_clear' ? (b.cycleId || null) : null, b.deviceId || null]
      );
      if (b.eventType === 'full_wipe') {
        await pool.query(
          `INSERT INTO dwp99_trial.farm_config (farm_code, archived_at)
           VALUES ($1, now())
           ON CONFLICT (farm_code) DO UPDATE SET archived_at = now()`,
          [b.farmCode]
        );
      }
      res.json({ ok: true });
    } catch (e) {
      console.error('[dwp99/trial/farm-reset-push] gagal:', e.message, e.stack);
      res.status(500).json({ error: 'server_error', message: e.message });
    }
  });



  // v2.16.0 — kolom cursor sync. received_at ada setelah neon-migration-017; sebelum itu fallback recorded_at (v2.15.0).
  // Hasil 'received_at' di-cache permanen; hasil fallback hanya 60 dtk supaya migrasi yg dijalankan belakangan langsung terpakai tanpa restart.
  let _rc = null, _rcAt = 0;
  async function recvCol() {
    if (_rc === 'received_at') return _rc;
    if (_rc && Date.now() - _rcAt < 60 * 1000) return _rc;
    const r = await pool.query(
      `SELECT count(*)::int AS n FROM information_schema.columns
       WHERE table_schema = 'dwp99_trial' AND table_name IN ('trial_records','tek_records') AND column_name = 'received_at'`);
    _rc = r.rows[0].n === 2 ? 'received_at' : 'recorded_at'; _rcAt = Date.now();
    if (_rc !== 'received_at') warnThrottled('farm-latest|no-received_at', 'kolom received_at BELUM ada (neon-migration-017) -> cursor sync fallback ke recorded_at (waktu client): laporan offline yg telat bisa terlewat');
    return _rc;
  }

  // v2.15.0 — daftar kolom farm-latest dipakai bersama mode lama & berpaginasi (satu sumber kebenaran).
  const TEL_COLS = `tr.id, tr.client_record_id, tr.unit_label, tr.unit_key, tr.age_days, tr.population,
                tr.temperature, tr.humidity, tr.mortality, tr.wind_speed, tr.water_liters, tr.feed_kg,
                tr.body_weight, tr.culling, tr.afkir, tr.panen_bertahap, tr.risk_score, tr.risk_level,
                tr.cycle_id, tr.thi, tr.thi_zone, tr.history,
                tr.mortality_pagi, tr.mortality_malam, tr.culling_pagi, tr.culling_malam, tr.afkir_pagi, tr.afkir_malam,
                tr.body_weight_jantan, tr.body_weight_betina,
                tr.temp_min, tr.temp_max, tr.density, tr.obat_pagi, tr.obat_sore,
                tr.recorded_at, l.device_id, l.display_name`;
  const TEK_COLS = `tk.id, tk.client_record_id, tk.unit_label, tk.unit_key, tk.age_days, tk.fan_active,
                tk.fan_total, tk.set_temp, tk.wind_target, tk.cooling_pad, tk.inlet, tk.heater,
                tk.water_pump, tk.notes, tk.cycle_id, tk.panen_entries, tk.panen_total, tk.history,
                tk.heat_offset, tk.min_vent, tk.fan_modes, tk.fan_on_s, tk.fan_off_s, tk.cool_temp,
                tk.recorded_at, l.device_id, l.display_name`;
  /**
   * $1 farm, $2 since(null=tanpa batas), $3 excludeDevice, $4 cycleId(null=non-siklus), $5 cycleStart(utk baris legacy tanpa cycle_id),
   * $6/$7 cursor (received_at teks µs, id), $8 limit+1.
   * Dedupe: hanya versi TERBARU tiap client_record_id (edit append-only); baris legacy tanpa client_record_id dianggap unik.
   * cur_t = recorded_at sbg teks dgn mikrodetik: Date JS hanya ms -> cursor via Date bisa melompati/mengulang baris ber-timestamp berdekatan.
   */
  const pagedSql = (tbl, a, cols, rc) => `
    SELECT * FROM (
      SELECT DISTINCT ON (COALESCE(${a}.client_record_id, 'id:' || ${a}.id::text))
             ${cols},
             ${a}.${rc} AS rcv,
             to_char(${a}.${rc} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cur_t
      FROM dwp99_trial.${tbl} ${a}
      JOIN dwp99_trial.leads l ON l.id = ${a}.lead_id
      WHERE l.farm_code = $1
        AND ($2::timestamptz IS NULL OR ${a}.${rc} > $2::timestamptz - interval '10 seconds')
        AND ($3::text IS NULL OR l.device_id IS DISTINCT FROM $3)
        AND ($4::text IS NULL OR ${a}.cycle_id = $4::text
             OR (${a}.cycle_id IS NULL AND $5::timestamptz IS NOT NULL AND ${a}.recorded_at >= $5::timestamptz))
      ORDER BY COALESCE(${a}.client_record_id, 'id:' || ${a}.id::text), ${a}.recorded_at DESC, ${a}.id DESC
    ) x
    WHERE ($6::timestamptz IS NULL OR (x.rcv, x.id) > ($6::timestamptz, $7::bigint))
    ORDER BY x.rcv ASC, x.id ASC
    LIMIT $8`;

  router.post('/dwp99/trial/farm-latest', farmLatestLimiter, async (req, res) => {
    const b = req.body || {};
    if (!b.farmCode || !b.keyHash) {
      return res.status(400).json({ error: 'missing_fields' });
    }
    try {
      const kv = await verifyFarmKey(b.farmCode, b.keyHash);
      if (!kv.ok) return res.status(kv.status).json({ error: kv.error });

      const rc = await recvCol();
      // v2.16.0: jam DB (bukan jam app server Render) — satu sumber waktu dgn received_at; tak terpengaruh clock skew Render<->Neon.
      const reqStart = (await pool.query('SELECT now() AS t')).rows[0].t; // v2.15.0: serverTime = AWAL request (bukan akhir) -> baris yg masuk selama paginasi tak terlewat di sync berikutnya
      const paged = b.paged === true;
      if (b.since && Number.isNaN(Date.parse(b.since))) return res.status(400).json({ error: 'bad_since' });
      const excludeDevice = b.deviceId || null; // opsional: device tidak perlu menarik balik data yang dikirimnya sendiri

      const farmConfig = await pool.query(
        `SELECT chick_in, chick_in_by_barn, cycle_id, pop_per_floor, barn_count, floor_count, barn_names, updated_at,
                floors, material, kandang_config, doc_info, pakan_config, cycle_started_at,
                json_build_object('managerName', manager_name, 'phone', manager_phone, 'email', manager_email) AS df,
                json_build_object('province', province, 'city', city, 'district', district, 'village', village,
                                   'dusun', dusun, 'rtRw', rt_rw, 'street', street, 'postalCode', postal_code) AS loc
         FROM dwp99_trial.farm_config WHERE farm_code = $1`,
        [b.farmCode]
      );
      const cfgRow = farmConfig.rows[0] || null;

      // MODE SIKLUS (hanya bersama paged): cycleId eksplisit, atau bootstrap=true -> siklus AKTIF di server.
      // Tanpa `since` => seluruh siklus (bukan jendela 30 hari). Baris tanpa cycle_id (legacy) ikut hanya bila
      // cycle_started_at siklus itu diketahui & recorded_at >= itu (sama dgn cutoff client).
      let cid = (typeof b.cycleId === 'string' && b.cycleId && b.cycleId.length <= 64) ? b.cycleId : null;
      if (paged && !cid && b.bootstrap === true && cfgRow && cfgRow.cycle_id) cid = cfgRow.cycle_id;
      const cycleMode = paged && !!cid;
      const cycleStart = (cycleMode && cfgRow && cfgRow.cycle_id === cid && cfgRow.cycle_started_at) ? cfgRow.cycle_started_at : null;
      const day30 = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
      // since cursor: kalau tidak dikirim (device baru pertama kali sync), default 30 hari ke belakang (mode lama);
      // mode siklus tanpa since = tanpa batas bawah.
      const since = b.since ? new Date(b.since) : (cycleMode ? null : day30);
      const resetSince = b.since ? new Date(b.since) : day30; // event reset TIDAK diputar ulang dari awal siklus

      let telemetry, teknis, paging = null;
      if (!paged) {
        // ---- MODE LAMA (client < v4.17.0). Perilaku sama; +1 baris utk mendeteksi pemotongan -> flag truncated.
        const t1 = await pool.query(
          `SELECT ${TEL_COLS}
           FROM dwp99_trial.trial_records tr
           JOIN dwp99_trial.leads l ON l.id = tr.lead_id
           WHERE l.farm_code = $1 AND tr.${rc} > $2::timestamptz - interval '10 seconds'
             AND ($3::text IS NULL OR l.device_id IS DISTINCT FROM $3)
           ORDER BY tr.recorded_at DESC
           LIMIT 501`,
          [b.farmCode, since, excludeDevice]
        );
        const t2 = await pool.query(
          `SELECT ${TEK_COLS}
           FROM dwp99_trial.tek_records tk
           JOIN dwp99_trial.leads l ON l.id = tk.lead_id
           WHERE l.farm_code = $1 AND tk.${rc} > $2::timestamptz - interval '10 seconds'
             AND ($3::text IS NULL OR l.device_id IS DISTINCT FROM $3)
           ORDER BY tk.recorded_at DESC
           LIMIT 501`,
          [b.farmCode, since, excludeDevice]
        );
        const truncated = t1.rows.length > 500 || t2.rows.length > 500;
        if (truncated) warnThrottled(`farm-latest|trunc|${b.farmCode}`, `farm-latest farm=${b.farmCode} device=${b.deviceId} TERPOTONG 500 baris (client lama tanpa paginasi -> baris lama hilang). Update client >= v4.17.0`);
        telemetry = { rows: t1.rows.slice(0, 500) };
        teknis = { rows: t2.rows.slice(0, 500) };
        telemetry.truncated = truncated;
      } else {
        // ---- MODE BERPAGINASI: ASC + keyset (recorded_at, id); dedupe edit per client_record_id; cursor presisi µs.
        const lim = Math.min(Math.max(parseInt(b.limit, 10) || 500, 50), 1000);
        const parseCur = (c) => {
          if (c == null) return { t: null, id: null };
          if (typeof c !== 'object' || typeof c.t !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/.test(c.t) || !Number.isInteger(c.id)) return null;
          return { t: c.t, id: c.id };
        };
        const cTel = parseCur(b.curTel), cTek = parseCur(b.curTek);
        if (!cTel || !cTek) return res.status(400).json({ error: 'bad_cursor' });
        const run = async (tbl, a, cols, cur) => {
          const r = await pool.query(pagedSql(tbl, a, cols, rc), [b.farmCode, since, excludeDevice, cycleMode ? cid : null, cycleStart, cur.t, cur.id, lim + 1]);
          const hasMore = r.rows.length > lim;
          const rows = r.rows.slice(0, lim);
          const lastRow = rows[rows.length - 1];
          const next = lastRow ? { t: lastRow.cur_t, id: Number(lastRow.id) } : cur;
          rows.forEach((x) => { x.received_at = x.rcv; delete x.rcv; delete x.cur_t; });
          return { rows, hasMore, next: next.t ? next : null };
        };
        const [pt, pk] = await Promise.all([run('trial_records', 'tr', TEL_COLS, cTel), run('tek_records', 'tk', TEK_COLS, cTek)]);
        telemetry = pt; teknis = pk;
        paging = { limit: lim, mode: cycleMode ? 'cycle' : 'window', cycleId: cycleMode ? cid : null,
                   telemetry: { hasMore: pt.hasMore, next: pt.next }, teknis: { hasMore: pk.hasMore, next: pk.next } };
      }
      const skipMeta = paged && b.skipMeta === true; // halaman ke-2 dst: tak perlu kirim ulang config/reset
      const resetEvents = skipMeta ? { rows: [] } : await pool.query(
        `SELECT event_type, cycle_id, created_at FROM dwp99_trial.farm_reset_events
         WHERE farm_code = $1 AND created_at > $2
         ORDER BY created_at ASC`, // ASC: kalau ada full_wipe DAN cycle_clear dlm satu window, client menerapkan urut waktu
        [b.farmCode, resetSince]
      );
      res.json({
        telemetry: telemetry.rows, teknis: teknis.rows,
        ...(telemetry.truncated !== undefined ? { truncated: telemetry.truncated } : {}),
        farmConfig: skipMeta ? null : cfgRow,
        resetEvents: resetEvents.rows, // v2.5.0: lihat farm-reset-push di atas
        ...(paging ? { paging } : {}),
        serverTime: reqStart.toISOString(),
      });
    } catch (e) {
      console.error('[dwp99/trial/farm-latest] gagal:', e.message, e.stack);
      res.status(500).json({ error: 'server_error', message: e.message });
    }
  });

  // ==========================================================================
  // v2.11.0 — ARSIP SIKLUS DI CLOUD (dwp99_trial.cycle_archive)
  // Snapshot KPI per farm/siklus/kandang, ditulis Manager saat Tutup Siklus
  // (client v4.13.4+). Akses = Farm Sync Key yang sama dgn farm-latest.
  // Server TIDAK tahu role (sama seperti endpoint lain) — pembatasan
  // "Manager saja" ada di UI client; kunci Farm Sync Key = device sah farm.
  // ==========================================================================
  const MAX_SNAPSHOT_BYTES = 64 * 1024;
  const MAX_SNAPSHOTS_PER_PUSH = 20;
  async function authFarm(b, opts = {}) {
    const kv = await verifyFarmKey(b.farmCode, b.keyHash);
    if (!kv.ok) return { status: kv.status, error: kv.error };
    if (opts.write) { // push/delete arsip: gerbang versi + Manager saja (v2.14.0)
      const vg = versionGate(opts.req, b, opts.route);
      if (vg) return { status: vg.status, error: vg.error };
      const rg = roleGate(b, ['manager'], opts.route);
      if (rg) return { status: rg.status, error: rg.error };
    }
    return null;
  }
  function validSnapshot(s) {
    if (!s || typeof s !== 'object') return 'not_object';
    if (typeof s.cycleId !== 'string' || !s.cycleId || s.cycleId.length > 64) return 'bad_cycleId';
    if (typeof s.barnName !== 'string' || !s.barnName || s.barnName.length > 64) return 'bad_barnName';
    if (!Array.isArray(s.weekly) || s.weekly.length > 12) return 'bad_weekly';
    if (s.closedAt != null && Number.isNaN(Date.parse(s.closedAt))) return 'bad_closedAt';
    if (Buffer.byteLength(JSON.stringify(s), 'utf8') > MAX_SNAPSHOT_BYTES) return 'too_large';
    return null;
  }

  /** POST /api/dwp99/trial/cycle-archive-push  { farmCode, keyHash, deviceId, snapshots:[...] } */
  router.post('/dwp99/trial/cycle-archive-push', trialTelemetryLimiter, async (req, res) => {
    const b = req.body || {};
    try {
      const denied = await authFarm(b, { write: true, req, route: 'cycle-archive-push' });
      if (denied) return res.status(denied.status).json({ error: denied.error });
      if (!Array.isArray(b.snapshots) || !b.snapshots.length || b.snapshots.length > MAX_SNAPSHOTS_PER_PUSH) {
        return res.status(400).json({ error: 'bad_snapshots' });
      }
      for (const s of b.snapshots) {
        const bad = validSnapshot(s);
        if (bad) return res.status(400).json({ error: 'invalid_snapshot', detail: bad });
      }
      const saved = [];
      for (const s of b.snapshots) {
        const r = await pool.query(
          `INSERT INTO dwp99_trial.cycle_archive (farm_code, cycle_id, barn_name, snapshot, closed_at, updated_by)
           VALUES ($1,$2,$3,$4,$5,$6)
           ON CONFLICT (farm_code, cycle_id, barn_name) DO UPDATE SET
             snapshot   = CASE WHEN EXCLUDED.closed_at IS NULL OR dwp99_trial.cycle_archive.closed_at IS NULL
                                    OR EXCLUDED.closed_at >= dwp99_trial.cycle_archive.closed_at
                               THEN EXCLUDED.snapshot ELSE dwp99_trial.cycle_archive.snapshot END,
             closed_at  = CASE WHEN EXCLUDED.closed_at IS NULL OR dwp99_trial.cycle_archive.closed_at IS NULL
                                    OR EXCLUDED.closed_at >= dwp99_trial.cycle_archive.closed_at
                               THEN EXCLUDED.closed_at ELSE dwp99_trial.cycle_archive.closed_at END,
             -- snapshot IDENTIK yg sudah dihapus tidak "hidup lagi" hanya karena tablet lain push ulang;
             -- ditutup ulang (closed_at beda) = sengaja, jadi dipulihkan.
             deleted_at = CASE WHEN dwp99_trial.cycle_archive.deleted_at IS NOT NULL
                                    AND EXCLUDED.closed_at IS NOT DISTINCT FROM dwp99_trial.cycle_archive.closed_at
                               THEN dwp99_trial.cycle_archive.deleted_at ELSE NULL END,
             updated_by = EXCLUDED.updated_by, updated_at = now()
           RETURNING cycle_id, barn_name, (deleted_at IS NOT NULL) AS deleted`,
          [b.farmCode, s.cycleId, s.barnName, JSON.stringify(s), s.closedAt || null, b.deviceId || null]
        );
        saved.push(r.rows[0]);
      }
      res.json({ ok: true, saved });
    } catch (e) {
      console.error('[dwp99/trial/cycle-archive-push] gagal:', e.message, e.stack);
      res.status(500).json({ error: 'server_error', message: e.message });
    }
  });

  /** POST /api/dwp99/trial/cycle-archive-list  { farmCode, keyHash } -> { snapshots:[...] } */
  router.post('/dwp99/trial/cycle-archive-list', farmLatestLimiter, async (req, res) => {
    const b = req.body || {};
    try {
      const denied = await authFarm(b);
      if (denied) return res.status(denied.status).json({ error: denied.error });
      const r = await pool.query(
        `SELECT snapshot, closed_at, updated_at FROM dwp99_trial.cycle_archive
          WHERE farm_code = $1 AND deleted_at IS NULL
          ORDER BY closed_at NULLS LAST, id LIMIT 500`,
        [b.farmCode]
      );
      res.json({ snapshots: r.rows.map((x) => x.snapshot), serverTime: new Date().toISOString() });
    } catch (e) {
      console.error('[dwp99/trial/cycle-archive-list] gagal:', e.message, e.stack);
      res.status(500).json({ error: 'server_error', message: e.message });
    }
  });

  /** POST /api/dwp99/trial/cycle-archive-delete  { farmCode, keyHash, items:[{cycleId,barnName}] } — soft delete */
  router.post('/dwp99/trial/cycle-archive-delete', trialTelemetryLimiter, async (req, res) => {
    const b = req.body || {};
    try {
      const denied = await authFarm(b, { write: true, req, route: 'cycle-archive-delete' });
      if (denied) return res.status(denied.status).json({ error: denied.error });
      if (!Array.isArray(b.items) || !b.items.length || b.items.length > 50) return res.status(400).json({ error: 'bad_items' });
      let n = 0;
      for (const it of b.items) {
        if (!it || typeof it.cycleId !== 'string' || typeof it.barnName !== 'string') continue;
        const r = await pool.query(
          `UPDATE dwp99_trial.cycle_archive SET deleted_at = now(), updated_by = $4, updated_at = now()
            WHERE farm_code = $1 AND cycle_id = $2 AND barn_name = $3 AND deleted_at IS NULL`,
          [b.farmCode, it.cycleId, it.barnName, b.deviceId || null]
        );
        n += r.rowCount;
      }
      res.json({ ok: true, deleted: n });
    } catch (e) {
      console.error('[dwp99/trial/cycle-archive-delete] gagal:', e.message, e.stack);
      res.status(500).json({ error: 'server_error', message: e.message });
    }
  });

  return router;
}

module.exports = {
  VERSION,
  TZ,
  cTHI,
  gTZ,
  clsTHI,
  getRef,
  getTargets,
  calcRisksClinical,
  riskLevel,
  evaluate,
  createRiskRouter,
  // v2.14.0 (diekspor utk uji unit)
  _p0: { safeEq, parseVer, verCmp, normRole, configPlan, groupsCarried, CONFIG_GROUP_ROLES },
};
