// Tests for dist/parsers.js. Run from the project folder:
//
//     node --test tests/
//
// No dependencies. Each binary format is checked against a small file
// built right here, byte by byte, so the expected values are known exactly.
//
// Real recordings are checked too if you put them in tests/samples/, or
// point GPSFLOW_SAMPLES at another folder. tests/samples/ is ignored by
// git: sample sessions are other people's tracks, and the ones used so far
// come from the GPL-licensed Logiqx/gps-wizard repo. Any file listed in
// SAMPLES below that isn't there is skipped.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const P = require("../dist/parsers.js");

// ------------------------------------------------------------ helpers

/** A growable little/big-endian byte writer. */
class Bytes {
  constructor(){ this.a = []; }
  u8(v){ this.a.push(v & 0xFF); return this; }
  u16(v, le = true){ return le ? this.u8(v).u8(v >> 8) : this.u8(v >> 8).u8(v); }
  u32(v, le = true){
    v >>>= 0;
    const b = [v & 0xFF, (v >>> 8) & 0xFF, (v >>> 16) & 0xFF, v >>> 24];
    (le ? b : b.reverse()).forEach(x => this.u8(x));
    return this;
  }
  i16(v, le = true){ return this.u16(v & 0xFFFF, le); }
  i32(v, le = true){ return this.u32(v | 0, le); }
  u64(v){ const lo = v % 2 ** 32, hi = Math.floor(v / 2 ** 32); return this.u32(lo).u32(hi); }
  zeros(n){ for (let i = 0; i < n; i++) this.u8(0); return this; }
  ascii(s){ for (const c of s) this.u8(c.charCodeAt(0)); return this; }
  bytes(arr){ arr.forEach(x => this.u8(x)); return this; }
  get length(){ return this.a.length; }
  buffer(){ return new Uint8Array(this.a).buffer; }
}

/** 8-bit Fletcher, as UBX, OAO and GPY use it. */
function fletcher(bytes){
  let a = 0, b = 0;
  for (const x of bytes){ a = (a + x) & 0xFF; b = (b + a) & 0xFF; }
  return (b << 8) | a;
}

const iso = (d) => d.toISOString();
const near = (actual, expected, tol, msg) =>
  assert.ok(Math.abs(actual - expected) <= tol, `${msg}: ${actual} vs ${expected}`);

// A fix near Portland Harbour, used by every synthetic file.
const LAT = 50.5710160, LON = -2.4620455;
const e7 = (deg) => Math.round(deg * 1e7);

// ------------------------------------------------------------ file names

test("trackFormat recognises every supported extension, any case", () => {
  for (const ext of ["gpx", "sbp", "sbn", "fit", "ubx", "oao", "gpy"]){
    assert.equal(P.trackFormat(`session.${ext}`), ext);
    assert.equal(P.trackFormat(`SESSION.${ext.toUpperCase()}`), ext);
  }
  assert.equal(P.trackFormat("notes.txt"), null);
  assert.equal(P.trackFormat("gpx"), null);
  assert.equal(P.trackFormat(""), null);
  assert.equal(P.supportedExtensions(), ".gpx, .sbp, .sbn, .fit, .ubx, .oao, .gpy");
});

// ------------------------------------------------------------ SBP

test("SBP: packed date, sub-second time, position, speed", () => {
  // Packed datetime: months counted from January 2000 in the top 10 bits.
  const packed = (y, mo, d, h, mi, s) =>
    (((y - 2000) * 12 + mo) * 2 ** 22) + (d << 17) + (h << 12) + (mi << 6) + s;
  const rec = (w, { y, mo, d, h, mi, s, ms, lat, lon, cmps }) => w
    .u8(5).u8(9).u16(s * 1000 + ms).u32(packed(y, mo, d, h, mi, s)).u32(0)
    .i32(e7(lat)).i32(e7(lon)).i32(1234).u16(cmps).u16(0).i16(0).u8(0).u8(0);

  const w = new Bytes().zeros(64);
  rec(w, { y: 2026, mo: 9, d: 19, h: 13, mi: 6, s: 22, ms: 400, lat: LAT, lon: LON, cmps: 1683 });
  rec(w, { y: 2026, mo: 9, d: 19, h: 13, mi: 6, s: 22, ms: 600, lat: LAT + 0.0001, lon: LON, cmps: 1700 });
  // December: the month field is a multiple of 12 and belongs to the year before.
  rec(w, { y: 2025, mo: 12, d: 31, h: 23, mi: 59, s: 59, ms: 0, lat: LAT, lon: LON, cmps: 0 });
  rec(w, { y: 2026, mo: 9, d: 19, h: 13, mi: 7, s: 0, ms: 0, lat: 0, lon: 0, cmps: 0 });   // no fix: dropped

  const pts = P.parseSBP(w.buffer());
  assert.equal(pts.length, 3);
  assert.equal(iso(pts[0].time), "2026-09-19T13:06:22.400Z");
  assert.equal(iso(pts[1].time), "2026-09-19T13:06:22.600Z");
  assert.equal(iso(pts[2].time), "2025-12-31T23:59:59.000Z");
  near(pts[0].lat, LAT, 1e-9, "lat");
  near(pts[0].lon, LON, 1e-9, "lon");
  assert.equal(pts[0].ele, 12.34);
  assert.equal(pts[0].deviceSpeed, 16.83);
});

test("SBP: a file with only the header is rejected", () => {
  assert.throws(() => P.parseSBP(new Bytes().zeros(64).buffer()), /too short/);
});

// ------------------------------------------------------------ SBN

test("SBN: SiRF frames, big-endian fields, byte-swapped length, stray bytes", () => {
  const nav = ({ y, mo, d, h, mi, ms, lat, lon, cmps }) => {
    const p = new Bytes().u8(41).zeros(10)
      .u16(y, false).u8(mo).u8(d).u8(h).u8(mi).u16(ms, false)
      .zeros(4).i32(e7(lat), false).i32(e7(lon), false)
      .zeros(4).i32(-302, false).u8(21).u16(cmps, false);
    while (p.length < 91) p.u8(0);
    return p.a;
  };
  const frame = (w, payload, swapLength = false) => {
    const sum = payload.reduce((s, x) => s + x, 0) & 0x7FFF;
    return w.u8(0xA0).u8(0xA2).u16(payload.length, !swapLength ? false : true)
      .bytes(payload).u16(sum, false).u8(0xB0).u8(0xB3);
  };

  const w = new Bytes();
  frame(w, [0xFD, ...Array.from("K.Har,168605363,2,V1.3", c => c.charCodeAt(0))]);   // header
  frame(w, nav({ y: 2022, mo: 4, d: 11, h: 10, mi: 16, ms: 22000, lat: LAT, lon: LON, cmps: 1683 }));
  w.u8(0x0A);                                                                        // stray byte
  frame(w, nav({ y: 2022, mo: 4, d: 11, h: 10, mi: 16, ms: 23000, lat: LAT, lon: LON + 0.0002, cmps: 1650 }), true);

  const pts = P.parseSBN(w.buffer());
  assert.equal(pts.length, 2);
  assert.equal(iso(pts[0].time), "2022-04-11T10:16:22.000Z");
  assert.equal(iso(pts[1].time), "2022-04-11T10:16:23.000Z");
  near(pts[0].lat, LAT, 1e-9, "lat");
  assert.equal(pts[0].ele, -3.02);
  assert.equal(pts[0].deviceSpeed, 16.83);
  assert.equal(pts[1].deviceSpeed, 16.5);
});

// ------------------------------------------------------------ UBX

test("UBX: NAV-PVT only, checksums verified, resyncs after garbage", () => {
  const msg = (w, cls, id, payload) => {
    const body = [cls, id, payload.length & 0xFF, payload.length >> 8, ...payload];
    const ck = fletcher(body);
    return w.u8(0xB5).u8(0x62).bytes(body).u16(ck);
  };
  const pvt = ({ y, mo, d, h, mi, s, nano, fix, lat, lon, mmps }) => {
    const p = new Bytes().u32(0).u16(y).u8(mo).u8(d).u8(h).u8(mi).u8(s).u8(0x07)
      .u32(0).i32(nano).u8(fix).u8(1).u8(0).u8(12)
      .i32(e7(lon)).i32(e7(lat)).i32(0).i32(3430)
      .zeros(20)                 // hAcc, vAcc, velN, velE, velD
      .i32(mmps);                // gSpeed, at +60
    while (p.length < 92) p.u8(0);
    return p.a;
  };

  const w = new Bytes();
  msg(w, 0x01, 0x07, pvt({ y: 2021, mo: 10, d: 20, h: 7, mi: 27, s: 44, nano: 300e6, fix: 3, lat: LAT, lon: LON, mmps: 18030 }));
  msg(w, 0x01, 0x03, [1, 2, 3, 4]);                                           // other message: skipped
  w.bytes([0xB5, 0x62, 0x01, 0x07, 0x05, 0x00, 9, 9, 9, 9, 9, 0x00, 0x00]);   // bad checksum: skipped
  msg(w, 0x01, 0x07, pvt({ y: 2021, mo: 10, d: 20, h: 7, mi: 27, s: 44, nano: -100e6, fix: 3, lat: LAT, lon: LON, mmps: 17000 }));
  msg(w, 0x01, 0x07, pvt({ y: 2021, mo: 10, d: 20, h: 7, mi: 27, s: 45, nano: 0, fix: 0, lat: LAT, lon: LON, mmps: 0 }));   // no fix

  const pts = P.parseUBX(w.buffer());
  assert.equal(pts.length, 2);
  assert.equal(iso(pts[0].time), "2021-10-20T07:27:44.300Z");
  assert.equal(iso(pts[1].time), "2021-10-20T07:27:43.900Z");   // negative nano borrows from the second
  near(pts[0].lat, LAT, 1e-9, "lat");
  near(pts[0].lon, LON, 1e-9, "lon");
  assert.equal(pts[0].ele, 3.43);
  assert.equal(pts[0].deviceSpeed, 18.03);
});

// ------------------------------------------------------------ OAO

test("OAO: GNSS frames with checksums, padding and other frame types", () => {
  const gnss = (w, { ms, lat, lon, mmps }, corrupt = false) => {
    const payload = new Bytes().i32(e7(lat)).i32(e7(lon)).i32(5500).u32(mmps).u32(0)
      .u64(ms).u8(3).u8(14).u32(0).u32(0).u32(0).u32(0).u16(90).a;
    const ck = fletcher([0xD4, 0x0A, ...payload]) ^ (corrupt ? 1 : 0);
    return w.u16(0x0AD4).u16(ck).bytes(payload);
  };
  const t0 = Date.UTC(2022, 3, 11, 10, 17, 8, 0);

  const w = new Bytes();
  w.u16(0x0AD1).u16(0).zeros(8);                                  // 12-byte frame: skipped
  gnss(w, { ms: t0, lat: LAT, lon: LON, mmps: 17140 });
  w.u16(0x7D5D);                                                  // padding
  gnss(w, { ms: t0 + 100, lat: LAT, lon: LON + 0.00002, mmps: 17000 });
  gnss(w, { ms: t0 + 200, lat: LAT, lon: LON, mmps: 1 }, true);   // bad checksum: dropped

  const pts = P.parseOAO(w.buffer());
  assert.equal(pts.length, 2);
  assert.equal(iso(pts[0].time), "2022-04-11T10:17:08.000Z");
  assert.equal(iso(pts[1].time), "2022-04-11T10:17:08.100Z");
  assert.equal(pts[0].ele, 5.5);
  assert.equal(pts[0].deviceSpeed, 17.14);
});

test("OAO: an unknown frame at the start is an error, not silence", () => {
  assert.throws(() => P.parseOAO(new Bytes().u16(0x1234).zeros(50).buffer()), /doesn't recognise/);
});

// ------------------------------------------------------------ GPY

test("GPY: reference records plus deltas, which are relative to the reference", () => {
  const rec = (w, bytes) => w.bytes(bytes).u16(fletcher(bytes));
  const t0 = Date.UTC(2026, 5, 9, 16, 55, 39, 600);
  const full = new Bytes().u8(0xE0).u8(0).u16(90).u64(t0).u32(17610).u32(120)
    .i32(e7(LAT)).i32(e7(LON)).u32(0).u8(12).u8(3).a;
  const delta = (dt, dSpeed, dLat, dLon) => new Bytes().u8(0xD0).u8(0).u16(90)
    .i16(dt).i16(dSpeed).i16(0).i16(dLat).i16(dLon).i16(0).u8(12).u8(3).a;

  const w = new Bytes();
  rec(w, new Bytes().u8(0xF0).u8(0).u16(10).ascii("GPY1").a);   // header record: skipped
  rec(w, full);
  rec(w, delta(200, -100, 25, -40));
  rec(w, delta(400, 50, 60, -90));    // relative to the E0 record, not the previous delta

  const pts = P.parseGPY(w.buffer());
  assert.equal(pts.length, 3);
  assert.equal(iso(pts[0].time), "2026-06-09T16:55:39.600Z");
  assert.equal(iso(pts[2].time), "2026-06-09T16:55:40.000Z");
  assert.equal(pts[0].deviceSpeed, 17.61);
  assert.equal(pts[1].deviceSpeed, 17.51);
  assert.equal(pts[2].deviceSpeed, 17.66);
  near(pts[2].lat, LAT + 60e-7, 1e-9, "delta lat");
  near(pts[2].lon, LON - 90e-7, 1e-9, "delta lon");
  assert.equal(pts[0].ele, null);
});

// ------------------------------------------------------------ FIT

test("FIT: definitions, record messages, compressed timestamps, invalid values", () => {
  const FIT_EPOCH = Date.UTC(1989, 11, 31) / 1000;
  const semi = (deg) => Math.round(deg * 2 ** 31 / 180);
  const ts0 = Date.UTC(2022, 3, 11, 10, 13, 37) / 1000 - FIT_EPOCH;

  const data = new Bytes();
  // Local 0: record (global 20) with timestamp, lat, lon, enhanced speed, enhanced altitude.
  data.u8(0x40).u8(0).u8(0).u16(20).u8(5)
    .bytes([253, 4, 0x86, 0, 4, 0x85, 1, 4, 0x85, 73, 4, 0x86, 78, 4, 0x86]);
  data.u8(0x00).u32(ts0).i32(semi(LAT)).i32(semi(LON)).u32(16870).u32((10 + 500) * 5);
  // Invalid speed and altitude (all ones) must come through as "missing".
  data.u8(0x00).u32(ts0 + 1).i32(semi(LAT)).i32(semi(LON + 0.0001)).u32(0xFFFFFFFF).u32(0xFFFFFFFF);
  // Local 1: record without its own timestamp, sent with compressed-time headers.
  data.u8(0x41).u8(0).u8(0).u16(20).u8(3).bytes([0, 4, 0x85, 1, 4, 0x85, 6, 2, 0x84]);
  const compressed = (t) => 0x80 | (1 << 5) | (t & 0x1F);
  data.u8(compressed(ts0 + 3)).i32(semi(LAT)).i32(semi(LON)).u16(15000);
  // A message of another type (global 18, session) is ignored but its timestamp still counts.
  data.u8(0x42).u8(0).u8(0).u16(18).u8(1).bytes([253, 4, 0x86]);
  data.u8(0x02).u32(ts0 + 40);
  data.u8(compressed(ts0 + 41)).i32(semi(LAT)).i32(semi(LON)).u16(0xFFFF);
  // No position: not a track point.
  data.u8(0x00).u32(ts0 + 50).i32(0x7FFFFFFF).i32(0x7FFFFFFF).u32(1000).u32(0);

  const file = new Bytes().u8(14).u8(0x20).u16(2132).u32(data.length).ascii(".FIT").u16(0)
    .bytes(data.a).u16(0);   // file CRC (not checked)

  const pts = P.parseFIT(file.buffer());
  assert.equal(pts.length, 4);
  assert.equal(iso(pts[0].time), "2022-04-11T10:13:37.000Z");
  assert.equal(iso(pts[1].time), "2022-04-11T10:13:38.000Z");
  assert.equal(iso(pts[2].time), "2022-04-11T10:13:40.000Z");   // from the compressed header
  assert.equal(iso(pts[3].time), "2022-04-11T10:14:18.000Z");   // after the session message's time
  near(pts[0].lat, LAT, 1e-7, "lat");
  near(pts[0].lon, LON, 1e-7, "lon");
  assert.equal(pts[0].deviceSpeed, 16.87);
  assert.equal(pts[0].ele, 10);
  assert.equal(pts[1].deviceSpeed, undefined);
  assert.equal(pts[1].ele, null);
  assert.equal(pts[2].deviceSpeed, 15);
  assert.equal(pts[3].deviceSpeed, undefined);
});

test("FIT: something that isn't FIT is rejected", () => {
  assert.throws(() => P.parseFIT(new Bytes().u8(14).zeros(20).buffer()), /valid FIT/);
});

// ------------------------------------------------------------ GPX

// GPX goes through the browser's DOMParser, which Node doesn't have.
test("GPX", { skip: typeof DOMParser === "undefined" && "needs DOMParser (browser only)" }, () => {});

// ------------------------------------------------------------ sessions

test("splitSessions: one session per day, a break within a day doesn't split", () => {
  // Times between 10:00 and 13:59 UTC fall on the same local date in any
  // time zone from UTC-10 to UTC+10, so the result doesn't depend on the
  // machine running the test.
  const at = (iso) => ({ lat: LAT, lon: LON, time: new Date(iso) });
  const pts = [
    at("2026-09-04T10:00:00Z"), at("2026-09-04T10:00:01Z"),
    at("2026-09-04T13:00:00Z"), at("2026-09-04T13:00:01Z"),   // 3 h later, same day: same session
    at("2026-09-05T11:00:00Z"), at("2026-09-05T11:00:01Z"),   // next day
    at("2026-09-19T11:00:00Z"), at("2026-09-19T11:00:01Z"),   // two weeks later
    at("2026-09-25T11:00:00Z")                                 // a lone point is too little to keep
  ];
  const parts = P.splitSessions(pts);
  assert.deepEqual(parts.map(p => p.length), [4, 2, 2]);
  assert.equal(iso(parts[2][0].time), "2026-09-19T11:00:00.000Z");
});

test("splitSessions: a file without timestamps stays whole", () => {
  const pts = [{ lat: 1, lon: 1, time: null }, { lat: 2, lon: 2, time: null }];
  assert.deepEqual(P.splitSessions(pts), [pts]);
});

// ------------------------------------------------------------ real recordings

// Values from the Logiqx/gps-wizard sample sessions. Put the files in
// tests/samples/ to run these.
const SAMPLES = [
  { file: "GT31_1Hz_GEORG30MICHA_932000175_20220411_111600.SBN", format: "sbn", points: 4161,
    first: "2022-04-11T10:16:22.000Z", last: "2022-04-11T12:06:32.000Z", maxSpeed: 16.83 },
  { file: "Motion_Mini_10Hz_0470_2022-04-11-1117.oao", format: "oao", points: 47980,
    first: "2022-04-11T10:17:08.000Z", last: "2022-04-11T11:37:05.900Z", maxSpeed: 17.14 },
  { file: "APEX_Pro_Speedsurfing20220411111317.fit", format: "fit", points: 3809,
    first: "2022-04-11T10:13:37.000Z", last: "2022-04-11T11:49:37.000Z", maxSpeed: 16.87 },
  { file: "8998087955_ACTIVITY.fit", format: "fit", points: 2287,
    first: "2022-06-11T12:23:41.000Z", last: "2022-06-11T13:50:09.000Z", maxSpeed: 13.97 },
  { file: "Head_L_7C9EBDFAF5C8_002.ubx", format: "ubx", points: 56055,
    first: "2021-10-20T07:27:44.300Z", last: "2021-10-20T09:01:09.700Z", maxSpeed: 18.03 },
  { file: "M10_LISA_K888_2606091755.gpy", format: "gpy", points: 3395,
    first: "2026-06-09T16:55:39.600Z", last: "2026-06-09T17:06:58.400Z", maxSpeed: 17.61 },
];

const samplesDir = process.env.GPSFLOW_SAMPLES || path.join(__dirname, "samples");
for (const s of SAMPLES){
  const file = path.join(samplesDir, s.file);
  test(`sample: ${s.file}`, { skip: !fs.existsSync(file) && "not in tests/samples/" }, () => {
    const b = fs.readFileSync(file);
    const pts = P.TRACK_FORMATS[s.format].parse(b.buffer.slice(b.byteOffset, b.byteOffset + b.length));
    assert.equal(pts.length, s.points);
    assert.equal(iso(pts[0].time), s.first);
    assert.equal(iso(pts[pts.length - 1].time), s.last);
    let max = 0;
    for (const p of pts) if (p.deviceSpeed > max) max = p.deviceSpeed;
    near(max, s.maxSpeed, 0.005, "top speed");
    for (let i = 1; i < pts.length; i++) assert.ok(pts[i].time >= pts[i - 1].time, `time goes backwards at ${i}`);
  });
}
