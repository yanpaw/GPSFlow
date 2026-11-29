/*
  GPSFlow - track file readers.

  Turns the bytes of a track file into plain points,
      { lat, lon, time: Date|null, ele: number|null, deviceSpeed?: m/s }
  and splits a file that holds several days on the water into sessions.
  Everything here is pure: no DOM beyond DOMParser for GPX, and no app
  state, which is what lets tests/parsers.test.js run it under Node.

  In the page it is a plain script that sets window.GPSFlowParsers; under
  Node it is a CommonJS module. No build step either way.
*/
(function(root){
  "use strict";

  // ============================================================
  // GPX PARSING
  // ============================================================

  /** Parse GPX text into bare track points.
   *
   *  Deliberately tolerant: falls back to <rtept> if there are no <trkpt>,
   *  and drops points with unparseable coordinates rather than throwing.
   *  Devices vary a lot here - some write <speed> per point (used when
   *  present, see below), some omit <ele>, some omit <time> entirely.
   *
   *  @param {string} xmlText raw file contents
   *  @returns {Array<{lat,lon,time,ele,deviceSpeed}>}
   *  @throws if the XML is malformed or contains no usable points
   */
  function parseGPX(xmlText){
    const doc = new DOMParser().parseFromString(xmlText, "application/xml");
    if (doc.querySelector("parsererror")) throw new Error("This file doesn't look like valid GPX/XML.");
    let pts = Array.from(doc.getElementsByTagName("trkpt"));
    if (pts.length === 0) pts = Array.from(doc.getElementsByTagName("rtept"));
    if (pts.length === 0) throw new Error("No track points found in this file.");
    return pts.map(pt => {
      const lat = parseFloat(pt.getAttribute("lat"));
      const lon = parseFloat(pt.getAttribute("lon"));
      const timeEl = pt.getElementsByTagName("time")[0];
      const eleEl = pt.getElementsByTagName("ele")[0];

      // Many speed-oriented trackers write a <speed> element: the receiver's
      // own Doppler measurement, in metres per second. Where it exists it
      // beats differencing positions, which measures the straight line
      // between fixes and inherits the error in both of them. On a real
      // session the two disagree by about 0.6 km/h at peak, with position
      // maths reading low. Files without it fall back to derived speed.
      const speedEl = pt.getElementsByTagName("speed")[0];
      const devSpeed = speedEl ? parseFloat(speedEl.textContent) : NaN;

      return {
        lat, lon,
        deviceSpeed: Number.isFinite(devSpeed) && devSpeed >= 0 ? devSpeed : undefined,
        time: timeEl ? new Date(timeEl.textContent) : null,
        ele: eleEl ? parseFloat(eleEl.textContent) : null
      };
    }).filter(p => Number.isFinite(p.lat) && Number.isFinite(p.lon));
  }

  /** Parse a Locosys .sbp log (GT-11, GT-31, GW-52, GW-60).
   *
   *  Layout per the SiRF Binary (Packed) documentation at
   *  logiqx.github.io/gps-wizard/formats/sbp.html - "Geodetic Navigation
   *  Data, Message ID 41", 32 bytes per record, all little-endian:
   *
   *      +0   uint8   HDOP, resolution 0.2
   *      +1   uint8   number of satellites in fix
   *      +2   uint16  UTC milliseconds
   *      +4   uint32  UTC packed datetime (see below)
   *      +8   uint32  satellite ID list
   *      +12  int32   latitude,  1e-7 degrees
   *      +16  int32   longitude, 1e-7 degrees
   *      +20  int32   altitude above MSL, cm
   *      +24  uint16  speed over ground, cm/s
   *      +26  uint16  course over ground, 0.01 degrees
   *      +28  int16   climb rate, cm/s
   *      +30  uint8   speed dilution of precision, 0.01 m/s
   *      +31  uint8   vertical SDOP, 0.01 m/s
   *
   *  The file is preceded by a 64-byte header carrying a SiRF frame with an
   *  ASCII device string, e.g. "BHaacke,168600967,2,V1.2A0314B,2.0h,00".
   *
   *  PACKED DATETIME. A full UTC timestamp squeezed into 32 bits:
   *
   *      bits  0-5    seconds
   *      bits  6-11   minutes
   *      bits 12-16   hours
   *      bits 17-21   day of month
   *      bits 22-31   months since January 2000
   *
   *  The month field counts months rather than storing year and month
   *  separately, so December leaves a remainder of zero and belongs to the
   *  previous year - handled below.
   *
   *  SPEED. The device's own Doppler measurement is used rather than
   *  differencing positions: at 5 Hz, position noise produces spikes of 50+
   *  knots where the receiver correctly reports single figures.
   *
   *  @param {ArrayBuffer} buffer raw file bytes
   *  @returns {Array<{lat,lon,ele,time,deviceSpeed}>}
   */
  function parseSBP(buffer){
    const dv = new DataView(buffer);
    const HEADER_BYTES = 0x40, REC = 32;
    if (dv.byteLength < HEADER_BYTES + REC){
      throw new Error("This .sbp file is too short to contain any track data.");
    }

    const pts = [];
    for (let off = HEADER_BYTES; off + REC <= dv.byteLength; off += REC){
      const lat = dv.getInt32(off + 12, true) / 1e7;
      const lon = dv.getInt32(off + 16, true) / 1e7;
      if (!isUsableFix(lat, lon)) continue;

      const packed = dv.getUint32(off + 4, true);
      const sec   =  packed        & 0x3F;
      const mins  = (packed >>> 6) & 0x3F;
      const hour  = (packed >>> 12) & 0x1F;
      const day   = (packed >>> 17) & 0x1F;
      const months = packed >>> 22;
      let year  = 2000 + Math.floor(months / 12);
      let month = months % 12;
      if (month === 0){ month = 12; year -= 1; }

      // Sub-second precision comes from the millisecond field; its whole
      // seconds duplicate what the packed value already gives.
      const subMs = dv.getUint16(off + 2, true) % 1000;

      const t = Date.UTC(year, month - 1, day, hour, mins, sec, subMs);
      if (!Number.isFinite(t)) continue;

      pts.push({
        lat, lon,
        ele: dv.getInt32(off + 20, true) / 100,
        time: new Date(t),
        deviceSpeed: dv.getUint16(off + 24, true) / 100
      });
    }

    return requirePoints(pts, "sbp");
  }

  // ------------------------------------------------------------
  // Shared helpers for the binary formats below. The layouts all follow
  // Logiqx's GPS Wizard readers: logiqx.github.io/gps-wizard
  // ------------------------------------------------------------

  /** False for records without a usable fix, so they can't drag the track
   *  off to null island or off the edge of the world. */
  function isUsableFix(lat, lon){
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return false;
    if (lat < -90 || lat > 90 || lon < -180 || lon > 180) return false;
    return !(lat === 0 && lon === 0);
  }

  function requirePoints(pts, ext){
    if (pts.length < 2) throw new Error(`No usable track points found in this .${ext} file.`);
    return pts;
  }

  /** 8-bit Fletcher checksum, as used by UBX, OAO and GPY: returned as
   *  (B << 8) | A to match how the files store it little-endian. `a` and `b`
   *  carry on from bytes already summed, for checksums over a split range. */
  function fletcher(bytes, from, to, a = 0, b = 0){
    for (let i = from; i < to; i++){
      a = (a + bytes[i]) & 0xFF;
      b = (b + a) & 0xFF;
    }
    return (b << 8) | a;
  }

  /** Parse a Locosys .sbn log (GT-11, GT-31) - the unpacked sibling of .sbp.
   *
   *  The file is a stream of standard SiRF binary frames:
   *
   *      A0 A2 | length u16 | payload | checksum u16 | B0 B3
   *
   *  The first frame is a Locosys header with the device string; the ones
   *  we want are message ID 41, "Geodetic Navigation Data", 91 bytes of
   *  standard SiRF plus up to 6 Locosys extras. All fields are BIG-endian,
   *  unlike .sbp. The length is sometimes written little-endian, which reads
   *  as a value over 255 and is corrected by shifting it back down.
   *
   *  Payload offsets used:
   *      +11  u16  UTC year          +23  i32  latitude,  1e-7 degrees
   *      +13  u8   month             +27  i32  longitude, 1e-7 degrees
   *      +14  u8   day               +35  i32  altitude above MSL, cm
   *      +15  u8   hour              +40  u16  speed over ground, cm/s
   *      +16  u8   minute
   *      +17  u16  UTC milliseconds (whole seconds included)
   *
   *  @param {ArrayBuffer} buffer raw file bytes
   */
  function parseSBN(buffer){
    const dv = new DataView(buffer);
    const bytes = new Uint8Array(buffer);
    const n = bytes.length;
    const pts = [];

    let off = 0;
    while (off + 8 <= n){
      // Resynchronise on the start token. Some GT-11 files end with a stray
      // newline, and a damaged frame shouldn't lose the rest of the session.
      if (bytes[off] !== 0xA0 || bytes[off + 1] !== 0xA2){ off++; continue; }

      let len = dv.getUint16(off + 2, false);
      if (len > 255) len >>= 8;
      const body = off + 4, end = body + len;
      if (end + 4 > n) break;
      if (bytes[end + 2] !== 0xB0 || bytes[end + 3] !== 0xB3){ off++; continue; }

      if (bytes[body] === 41 && len >= 91){
        const lat = dv.getInt32(body + 23, false) / 1e7;
        const lon = dv.getInt32(body + 27, false) / 1e7;
        const year = dv.getUint16(body + 11, false);
        const ms = dv.getUint16(body + 17, false);
        const t = Date.UTC(year, bytes[body + 13] - 1, bytes[body + 14],
                           bytes[body + 15], bytes[body + 16], 0, ms);
        if (isUsableFix(lat, lon) && year > 0 && Number.isFinite(t)){
          pts.push({
            lat, lon,
            ele: dv.getInt32(body + 35, false) / 100,
            time: new Date(t),
            deviceSpeed: dv.getUint16(body + 40, false) / 100
          });
        }
      }
      off = end + 4;
    }
    return requirePoints(pts, "sbn");
  }

  /** Parse a u-blox .ubx log (ESP-GPS and other u-blox based loggers).
   *
   *  A stream of UBX frames:
   *
   *      B5 62 | class u8 | id u8 | length u16 LE | payload | CK_A CK_B
   *
   *  Only NAV-PVT (class 0x01, id 0x07, 92+ byte payload) is read; loggers
   *  interleave other messages, which are skipped. Checksums are verified so
   *  a corrupt stretch resynchronises on the next real frame rather than
   *  being misread as data.
   *
   *  NAV-PVT offsets (little-endian):
   *      +4   u16  year     +16  i32  nano (can be negative)
   *      +6   u8   month    +20  u8   fixType, 0 = no fix
   *      +7   u8   day      +24  i32  longitude, 1e-7 degrees
   *      +8   u8   hour     +28  i32  latitude,  1e-7 degrees
   *      +9   u8   minute   +36  i32  height above MSL, mm
   *      +10  u8   second   +60  i32  ground speed, mm/s
   *
   *  @param {ArrayBuffer} buffer raw file bytes
   */
  function parseUBX(buffer){
    const dv = new DataView(buffer);
    const bytes = new Uint8Array(buffer);
    const n = bytes.length;
    const pts = [];

    let off = 0;
    while (off + 8 <= n){
      if (bytes[off] !== 0xB5 || bytes[off + 1] !== 0x62){ off++; continue; }
      const len = dv.getUint16(off + 4, true);
      const end = off + 6 + len;
      if (end + 2 > n) break;
      if (fletcher(bytes, off + 2, end) !== dv.getUint16(end, true)){ off++; continue; }

      const p = off + 6;
      if (bytes[off + 2] === 0x01 && bytes[off + 3] === 0x07 && len >= 92 && bytes[p + 20] !== 0){
        const lat = dv.getInt32(p + 28, true) / 1e7;
        const lon = dv.getInt32(p + 24, true) / 1e7;
        const t = Date.UTC(dv.getUint16(p + 4, true), bytes[p + 6] - 1, bytes[p + 7],
                           bytes[p + 8], bytes[p + 9], bytes[p + 10])
                + Math.round(dv.getInt32(p + 16, true) / 1e6);
        if (isUsableFix(lat, lon) && Number.isFinite(t)){
          pts.push({
            lat, lon,
            ele: dv.getInt32(p + 36, true) / 1000,
            time: new Date(t),
            deviceSpeed: Math.max(0, dv.getInt32(p + 60, true)) / 1000
          });
        }
      }
      off = end + 2;
    }
    return requirePoints(pts, "ubx");
  }

  /** Parse an .oao "OnAndOn" log (Motion GPS, ESP-GPS).
   *
   *  A stream of frames, each starting with a u16 LE mode that fixes its
   *  total length, then a u16 LE Fletcher checksum over mode + payload:
   *
   *      0x0AD0  512 bytes  header          0x0AD4/5  52 bytes  GNSS fix
   *      0x0AD1   12 bytes                  0x7D5D     2 bytes  padding
   *      0x0AD2/3 34 bytes
   *
   *  GNSS payload offsets (after mode + checksum, little-endian):
   *      +0   i32  latitude,  1e-7 degrees    +12  u32  speed, mm/s
   *      +4   i32  longitude, 1e-7 degrees    +20  u64  UTC time, ms since 1970
   *      +8   i32  altitude above MSL, mm
   *
   *  @param {ArrayBuffer} buffer raw file bytes
   */
  function parseOAO(buffer){
    const FRAME_BYTES = { 0x0AD0: 512, 0x0AD1: 12, 0x0AD2: 34, 0x0AD3: 34, 0x0AD4: 52, 0x0AD5: 52 };
    const dv = new DataView(buffer);
    const bytes = new Uint8Array(buffer);
    const n = bytes.length;
    const pts = [];

    let off = 0;
    while (off + 2 <= n){
      const mode = dv.getUint16(off, true);
      if (mode === 0x7D5D){ off += 2; continue; }
      const size = FRAME_BYTES[mode];
      if (!size){
        // The frame lengths are implied by the mode, so an unknown one leaves
        // no way to find the next frame. Keep what was read so far.
        if (pts.length >= 2) break;
        throw new Error("This .oao file contains data this app doesn't recognise.");
      }
      if (off + size > n) break;

      if (mode === 0x0AD4 || mode === 0x0AD5){
        // The checksum covers the mode and the payload, skipping itself.
        const a = (bytes[off] + bytes[off + 1]) & 0xFF;
        const b = (bytes[off] + a) & 0xFF;
        const actual = fletcher(bytes, off + 4, off + size, a, b);
        const expected = dv.getUint16(off + 2, true);
        const p = off + 4;
        const lat = dv.getInt32(p, true) / 1e7;
        const lon = dv.getInt32(p + 4, true) / 1e7;
        const t = Number(dv.getBigUint64(p + 20, true));
        if (actual === expected && isUsableFix(lat, lon) && t > 0){
          pts.push({
            lat, lon,
            ele: dv.getInt32(p + 8, true) / 1000,
            time: new Date(t),
            deviceSpeed: dv.getUint32(p + 12, true) / 1000
          });
        }
      }
      off += size;
    }
    return requirePoints(pts, "oao");
  }

  /** Parse a .gpy log - the compact format written by ESP-GPS loggers.
   *
   *  Records start with a type byte and a flags byte and end with a u16 LE
   *  Fletcher checksum over everything before it:
   *
   *      0xE0  36 bytes  full fix, the reference for the deltas that follow
   *      0xD0  20 bytes  compressed fix: small deltas from the last 0xE0
   *      other           u16 LE total length at +2 (header etc., skipped)
   *
   *  0xE0 payload (+2 from record start, little-endian):
   *      +0 u16 hdop   +2 u64 UTC ms   +10 u32 speed mm/s   +14 u32 speed error
   *      +18 i32 latitude 1e-7   +22 i32 longitude 1e-7   +26 u32 course
   *
   *  0xD0 payload: i16 deltas at +2 time, +4 speed, +8 latitude, +10 longitude.
   *  Deltas are always relative to the reference record, not to each other.
   *
   *  The format carries no altitude.
   *
   *  @param {ArrayBuffer} buffer raw file bytes
   */
  function parseGPY(buffer){
    const dv = new DataView(buffer);
    const bytes = new Uint8Array(buffer);
    const n = bytes.length;
    const pts = [];
    let ref = null;

    const push = (lat, lon, ms, speedMm) => {
      if (!isUsableFix(lat, lon) || !(ms > 0)) return;
      pts.push({ lat, lon, ele: null, time: new Date(ms), deviceSpeed: Math.max(0, speedMm) / 1000 });
    };

    let off = 0;
    while (off + 4 <= n){
      const type = bytes[off];
      const size = type === 0xE0 ? 36
                 : type === 0xD0 ? 20
                 : dv.getUint16(off + 2, true);
      if (size < 6 || off + size > n) break;

      if (fletcher(bytes, off, off + size - 2) === dv.getUint16(off + size - 2, true)){
        const p = off + 2;
        if (type === 0xE0){
          ref = {
            ms:    Number(dv.getBigUint64(p + 2, true)),
            speed: dv.getUint32(p + 10, true),
            lat:   dv.getInt32(p + 18, true),
            lon:   dv.getInt32(p + 22, true)
          };
          push(ref.lat / 1e7, ref.lon / 1e7, ref.ms, ref.speed);
        } else if (type === 0xD0 && ref){
          push((ref.lat + dv.getInt16(p + 8, true)) / 1e7,
               (ref.lon + dv.getInt16(p + 10, true)) / 1e7,
               ref.ms + dv.getInt16(p + 2, true),
               ref.speed + dv.getInt16(p + 4, true));
        }
      }
      off += size;
    }
    return requirePoints(pts, "gpy");
  }

  /** Parse a .fit activity (Garmin, COROS, Suunto and others).
   *
   *  FIT is self-describing: "definition" messages declare the layout of the
   *  "data" messages that follow them. The outline:
   *
   *    File header  12 or 14 bytes; u32 LE data size at +4, ".FIT" at +8.
   *                 Several FIT files can be chained in one, each followed
   *                 by a 2-byte CRC.
   *    Record header, one byte:
   *      bit 7 set  compressed timestamp: bits 5-6 local type, bits 0-4 a
   *                 5-bit rollover offset from the last full timestamp
   *      bit 6 set  definition message (bit 5 = developer fields follow)
   *      otherwise  data message; bits 0-3 local type
   *    Definition   reserved, architecture (0 = LE, 1 = BE), u16 global
   *                 message number, field count, then (number, size, base
   *                 type) triples; developer fields add (number, size,
   *                 index) triples.
   *
   *  Only "record" messages (global 20) are kept. Fields used:
   *      253  u32  timestamp, seconds since 1989-12-31 UTC
   *        0  i32  latitude,  semicircles
   *        1  i32  longitude, semicircles
   *        6  u16  speed, mm/s            73  u32  enhanced speed, mm/s
   *        2  u16  altitude, (m+500)*5    78  u32  enhanced altitude
   *  All-ones values mean "invalid" and are ignored.
   *
   *  @param {ArrayBuffer} buffer raw file bytes
   */
  function parseFIT(buffer){
    const FIT_EPOCH_MS = Date.UTC(1989, 11, 31);
    const SEMICIRCLE_DEG = 180 / 2 ** 31;
    const RECORD = 20;
    const dv = new DataView(buffer);
    const n = dv.byteLength;
    const pts = [];

    let fileOff = 0;
    while (fileOff + 12 <= n){
      const headerSize = dv.getUint8(fileOff);
      const magic = String.fromCharCode(...new Uint8Array(buffer, fileOff + 8, 4));
      if (headerSize < 12 || magic !== ".FIT"){
        if (fileOff === 0) throw new Error("This file doesn't look like a valid FIT file.");
        break;
      }
      const end = Math.min(n, fileOff + headerSize + dv.getUint32(fileOff + 4, true));
      const defs = [];
      let lastTs = null;
      let off = fileOff + headerSize;

      while (off < end){
        const header = dv.getUint8(off++);

        if (header & 0x40 && !(header & 0x80)){
          // Definition message
          const little = dv.getUint8(off + 1) === 0;
          const global = dv.getUint16(off + 2, little);
          const count = dv.getUint8(off + 4);
          off += 5;
          const fields = [];
          let size = 0;
          for (let i = 0; i < count; i++, off += 3){
            fields.push({ num: dv.getUint8(off), size: dv.getUint8(off + 1), at: size });
            size += dv.getUint8(off + 1);
          }
          if (header & 0x20){
            const devCount = dv.getUint8(off++);
            for (let i = 0; i < devCount; i++, off += 3) size += dv.getUint8(off + 1);
          }
          defs[header & 0x0F] = { little, global, fields, size };
          continue;
        }

        // Data message, with either a normal or a compressed-timestamp header
        const compressed = (header & 0x80) !== 0;
        const def = defs[compressed ? (header >> 5) & 0x03 : header & 0x0F];
        if (!def) throw new Error("This FIT file is damaged: data arrived before its definition.");
        if (off + def.size > end) break;

        let ts = null, lat = null, lon = null, speed = null, ele = null;
        for (const f of def.fields){
          const at = off + f.at;
          if (f.num === 253 && f.size === 4){
            const v = dv.getUint32(at, def.little);
            if (v !== 0xFFFFFFFF) ts = v;
          }
          if (def.global !== RECORD) continue;
          if ((f.num === 0 || f.num === 1) && f.size === 4){
            const v = dv.getInt32(at, def.little);
            if (v !== 0x7FFFFFFF){ if (f.num === 0) lat = v * SEMICIRCLE_DEG; else lon = v * SEMICIRCLE_DEG; }
          } else if (f.num === 73 && f.size === 4){
            const v = dv.getUint32(at, def.little);
            if (v !== 0xFFFFFFFF) speed = v / 1000;
          } else if (f.num === 6 && f.size === 2 && speed === null){
            const v = dv.getUint16(at, def.little);
            if (v !== 0xFFFF) speed = v / 1000;
          } else if (f.num === 78 && f.size === 4){
            const v = dv.getUint32(at, def.little);
            if (v !== 0xFFFFFFFF) ele = v / 5 - 500;
          } else if (f.num === 2 && f.size === 2 && ele === null){
            const v = dv.getUint16(at, def.little);
            if (v !== 0xFFFF) ele = v / 5 - 500;
          }
        }
        off += def.size;

        if (compressed && lastTs !== null){
          const offset = header & 0x1F;
          ts = lastTs + ((offset - (lastTs & 0x1F)) & 0x1F);
        }
        if (ts !== null) lastTs = ts;

        if (def.global === RECORD && ts !== null && isUsableFix(lat, lon)){
          pts.push({
            lat, lon, ele,
            time: new Date(FIT_EPOCH_MS + ts * 1000),
            deviceSpeed: speed === null ? undefined : speed
          });
        }
      }
      fileOff = end + 2;   // skip the file CRC
    }
    return requirePoints(pts, "fit");
  }

  /** Every supported track format, keyed by file extension. Text formats
   *  are read as strings, binary ones as an ArrayBuffer. */
  const TRACK_FORMATS = {
    gpx: { binary: false, parse: parseGPX },
    sbp: { binary: true,  parse: parseSBP },
    sbn: { binary: true,  parse: parseSBN },
    fit: { binary: true,  parse: parseFIT },
    ubx: { binary: true,  parse: parseUBX },
    oao: { binary: true,  parse: parseOAO },
    gpy: { binary: true,  parse: parseGPY }
  };
  const TRACK_EXT_RE = new RegExp(`\\.(${Object.keys(TRACK_FORMATS).join("|")})$`, "i");

  /** ".sbn, .sbp, ..." for messages and the file picker. */
  function supportedExtensions(){
    return Object.keys(TRACK_FORMATS).map(ext => "." + ext).join(", ");
  }

  /** The format key for a file name, or null if it isn't one we read. */
  function trackFormat(fileName){
    const m = TRACK_EXT_RE.exec(fileName || "");
    return m ? m[1].toLowerCase() : null;
  }

  /** A break in recording at least this long that also crosses into a new
   *  day starts a new session. */
  const SESSION_BREAK_MS = 60 * 60 * 1000;

  /** Split a track into its separate days on the water.
   *
   *  Loggers such as the Locosys GW-60 keep appending to the same file, so
   *  one .sbp can hold several sessions days or weeks apart. Shown as one
   *  track, the timeline would stretch across all of them and the stats
   *  would mix the days together. A pause within a day - lunch, a rig
   *  change - stays part of that day's session. "Day" is the viewer's local
   *  calendar day, the same clock the timeline shows.
   *  @returns {Array<Array>} one points array per session, in time order
   */
  function splitSessions(pts){
    if (!pts.every(p => p.time instanceof Date && !isNaN(p.time))) return [pts];
    const parts = [];
    let start = 0;
    for (let i = 1; i < pts.length; i++){
      const a = pts[i-1].time, b = pts[i].time;
      if (b - a >= SESSION_BREAK_MS && a.toDateString() !== b.toDateString()){
        parts.push(pts.slice(start, i));
        start = i;
      }
    }
    parts.push(pts.slice(start));
    return parts.filter(part => part.length >= 2);
  }

  const api = {
    TRACK_FORMATS, TRACK_EXT_RE, trackFormat, supportedExtensions, splitSessions,
    // Exposed for tests; the page only uses the ones above.
    parseGPX, parseSBP, parseSBN, parseFIT, parseUBX, parseOAO, parseGPY
  };
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.GPSFlowParsers = api;
})(typeof window !== "undefined" ? window : globalThis);
