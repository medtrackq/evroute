// admin.html: who uses the app, what broke, and what users wrote (GET /api/admin/summary).
// Signs in with the app's own session (localStorage "auth"); the server checks ADMIN_EMAILS.
(function () {
  'use strict';
  var $ = function (id) { return document.getElementById(id); };
  var esc = function (s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; });
  };
  var num = function (n) { return Number(n || 0).toLocaleString('th-TH'); };
  var when = function (t) {
    return t ? new Date(t).toLocaleString('th-TH', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Bangkok' }) : '–';
  };
  var dayLabel = function (d) { return new Date(d + 'T12:00:00+07:00').toLocaleDateString('th-TH', { day: 'numeric', month: 'short', timeZone: 'Asia/Bangkok' }); };

  var KINDS = { bug: '🐞 ใช้งานไม่ได้', station: '📍 ข้อมูลสถานีผิด', idea: '💡 อยากให้มี', car: '🚗 ขอเพิ่มรุ่นรถ', other: '💬 อื่น ๆ' };
  var ACTIONS = {
    app: 'เปิดแอปผู้ให้บริการ', nav: 'นำทางทั้งเส้น', nav_leg: 'นำทางทีละช่วง', nav_stop: 'นำทางไปจุดชาร์จ', skip: 'ไม่แวะสถานี',
    swap: 'เปลี่ยนสถานี', fav: 'กดสถานีโปรด', save: 'บันทึกแผน', share: 'แชร์ลิงก์', pin: 'เลือกสถานีเอง', nudge: 'เห็นชวนสมัคร',
    nudge_go: 'กดชวนสมัคร', signin: 'เข้าสู่ระบบ', premium: 'สนใจสมาชิก', install: 'ติดตั้งบนหน้าจอ', install_no: 'ไม่ติดตั้ง', install_help: 'เปิดวิธีติดตั้ง',
    flood_avoid: 'แผนที่พาเลี่ยงน้ำท่วม', flood_off: 'ผู้ใช้ปิดเลี่ยงน้ำท่วม', flood_on: 'ผู้ใช้เปิดเลี่ยงน้ำท่วม',
    tp_add: 'เพิ่มที่เที่ยวเป็นจุดแวะ', tp_walk: 'เดินไปที่เที่ยวระหว่างชาร์จ',
    check_open: 'เปิดแผนจากการ์ดตรวจก่อนออก', next_back: 'วางแผนขากลับจากปลายทาง', next_on: 'เที่ยวต่อจากปลายทาง',
  };
  var PROBLEMS = { broken: 'เครื่องเสีย', no_plug: 'ไม่มีหัวที่ใช้ได้', queue: 'คิวยาว', slow: 'ชาร์จช้า', closed: 'ปิด', blocked: 'รถอื่นจอดขวาง', app: 'แอปมีปัญหา', other: 'อื่น ๆ' };
  var LANGS = { th: 'ไทย', en: 'English', zh: '中文' };
  var SOURCE_NAMES = { tiktok: 'TikTok', facebook: 'Facebook', 'fb-group': 'กลุ่ม Facebook', line: 'LINE', youtube: 'YouTube', instagram: 'Instagram', pantip: 'Pantip', google: 'Google ค้นหา', bing: 'Bing', x: 'X (Twitter)', web: 'เว็บอื่น' };
  var SOURCES = { curated: 'สถานีที่รวบรวมเอง', osm: 'OpenStreetMap', ocm: 'Open Charge Map', places: 'ร้าน/ห้องน้ำรอบสถานี', user: 'สถานีที่ผู้ใช้เพิ่ม', ocpi: 'ระบบของผู้ให้บริการ (OCPI)' };

  function session() { try { return JSON.parse(localStorage.getItem('auth')); } catch (e) { return null; } }

  // The app's session lasts an hour; renew it the way the app does.
  function fresh() {
    var s = session();
    if (!s || !s.access_token) return Promise.resolve(null);
    if (s.expires_at * 1000 - Date.now() > 60000) return Promise.resolve(s);
    return fetch('/api/auth/refresh', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ refresh_token: s.refresh_token }) })
      .then(function (r) { return r.ok ? r.json() : null; }).then(function (n) {
        if (!n || !n.access_token) return null;
        var keep = { access_token: n.access_token, refresh_token: n.refresh_token, expires_at: n.expires_at, user: n.user || s.user };
        try { localStorage.setItem('auth', JSON.stringify(keep)); } catch (e) {}
        return keep;
      });
  }

  function api(path, opts) {
    return fresh().then(function (s) {
      if (!s) { var e = new Error('signin'); e.status = 401; throw e; }
      var o = Object.assign({}, opts);
      o.headers = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + s.access_token };
      return fetch(path, o).then(function (r) {
        return r.json().catch(function () { return {}; }).then(function (d) {
          if (!r.ok) { var e = new Error(d.error || r.status); e.status = r.status; throw e; }
          return d;
        });
      });
    });
  }

  function stat(label, value, sub, tone) {
    return '<div class="adm-stat' + (tone ? ' is-' + tone : '') + '"><span>' + label + '</span><b>' + value + '</b>' + (sub ? '<small>' + sub + '</small>' : '') + '</div>';
  }

  // People per day: one series, so no legend; hover or tap a bar for the day's numbers.
  function chart(daily) {
    var W = 720, H = 200, pad = { l: 34, r: 8, t: 12, b: 26 }, n = daily.length;
    var max = Math.max(4, Math.max.apply(null, daily.map(function (d) { return d.people; })));
    var step = Math.pow(10, Math.floor(Math.log10(max))), top = Math.ceil(max / step) * step;
    if (top / step > 5) step *= 2;
    var bw = (W - pad.l - pad.r) / n, y = function (v) { return pad.t + (H - pad.t - pad.b) * (1 - v / top); };
    var grid = '';
    for (var v = 0; v <= top; v += step) {
      grid += '<line x1="' + pad.l + '" x2="' + (W - pad.r) + '" y1="' + y(v) + '" y2="' + y(v) + '" class="adm-grid"/>' +
        '<text x="' + (pad.l - 6) + '" y="' + (y(v) + 4) + '" text-anchor="end" class="adm-axis">' + v + '</text>';
    }
    var bars = daily.map(function (d, i) {
      var x = pad.l + i * bw, h = Math.max(0, y(0) - y(d.people)), bx = x + bw * 0.18, w = bw * 0.64;
      var r = Math.min(4, w / 2, h);
      // Rounded at the data end only, square on the baseline.
      var path = h ? 'M' + bx + ',' + y(0) + 'V' + (y(0) - h + r) + 'Q' + bx + ',' + (y(0) - h) + ' ' + (bx + r) + ',' + (y(0) - h) +
        'H' + (bx + w - r) + 'Q' + (bx + w) + ',' + (y(0) - h) + ' ' + (bx + w) + ',' + (y(0) - h + r) + 'V' + y(0) + 'Z' : '';
      var label = (n - 1 - i) % 5 === 0 ? '<text x="' + (x + bw / 2) + '" y="' + (H - 8) + '" text-anchor="middle" class="adm-axis">' + esc(dayLabel(d.day)) + '</text>' : '';
      return '<g class="adm-bar" data-i="' + i + '"><rect x="' + x + '" y="' + pad.t + '" width="' + bw + '" height="' + (H - pad.t - pad.b) + '" class="adm-hit"/>' +
        (path ? '<path d="' + path + '" class="adm-fill"/>' : '') + label + '</g>';
    }).join('');
    return '<div class="adm-chart"><svg viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="จำนวนคนใช้ต่อวัน 30 วันล่าสุด">' + grid +
      '<line x1="' + pad.l + '" x2="' + (W - pad.r) + '" y1="' + y(0) + '" y2="' + y(0) + '" class="adm-base"/>' + bars + '</svg>' +
      '<div class="adm-tip" id="adm-tip" hidden></div></div>';
  }

  function table(head, rows) {
    return '<div class="adm-table"><table><thead><tr>' + head.map(function (h) { return '<th>' + h + '</th>'; }).join('') + '</tr></thead><tbody>' +
      rows.map(function (r) { return '<tr>' + r.map(function (c) { return '<td>' + c + '</td>'; }).join('') + '</tr>'; }).join('') + '</tbody></table></div>';
  }

  function counts(list, labels) {
    if (!list.length) return '<p class="hint">ยังไม่มีข้อมูล</p>';
    var max = list[0].count;
    return '<ul class="adm-counts">' + list.map(function (x) {
      return '<li><span>' + esc(labels ? labels[x.key] || x.key : x.key) + '</span><i style="width:' + Math.max(2, x.count / max * 100) + '%"></i><b>' + num(x.count) + '</b></li>';
    }).join('') + '</ul>';
  }

  // Places on the way (data/trip-places.json ids): how often each was added as a stop or walked to.
  function placeTable(list) {
    if (!list.length) return '<p class="hint">ยังไม่มีข้อมูล</p>';
    return table(['ที่', 'เพิ่มเป็นจุดแวะ', 'เดินไประหว่างชาร์จ', 'คน'], list.map(function (x) {
      return [esc(PLACE_NAMES[x.key] || x.key), num(x.add), num(x.walk), num(x.people)];
    }));
  }
  var PLACE_NAMES = {};
  fetch('data/trip-places.json').then(function (r) { return r.json(); }).then(function (d) {
    (d.places || []).forEach(function (p) { PLACE_NAMES[p.id] = p.name; });
  }).catch(function () {});

  function render(d) {
    var langs = Object.keys(d.langs).map(function (k) { return { key: k, count: d.langs[k] }; }).sort(function (a, b) { return b.count - a.count; });
    var h = d.health || {}, live = d.live || {}, fans = d.interested || [];
    var html =
      // Open pages that pinged in the last 5 minutes (lib/live.mjs); counted from when the server started.
      '<section class="adm-live"><span class="adm-live__dot' + (live.n ? ' is-on' : '') + '"></span><b>กำลังใช้อยู่ตอนนี้ ' + num(live.n) + ' คน</b>' +
        '<span>สูงสุดวันนี้ ' + num(live.peak) + ' คน' + (live.peakAt ? ' (' + esc(new Date(live.peakAt).toLocaleTimeString('th-TH', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Bangkok' })) + ' น.)' : '') +
        ' · นับคนที่เปิดแอปค้างไว้ใน 5 นาทีล่าสุด · ไม่นับคนที่ปิดการส่งสถิติ</span></section>' +
      '<section class="adm-stats">' +
        stat('คนใช้วันนี้', num(d.people.today)) +
        stat('คนใช้ 7 วัน', num(d.people.week)) +
        stat('คนใช้ 30 วัน', num(d.people.month), 'กลับมาใช้ซ้ำ ' + num(d.people.returning) + ' คน') +
        stat('วางแผน 30 วัน', num(d.plans.month), 'วันนี้ ' + num(d.plans.today) + (d.plans.failed ? ' · ไปไม่ถึง ' + num(d.plans.failed) : '')) +
        stat('บัญชีผู้ใช้', num(d.accounts.total), 'สมัครใหม่ 30 วัน ' + num(d.accounts.month)) +
        stat('ข้อความใหม่', num(d.feedbackNew), '', d.feedbackNew ? 'warn' : '') +
        stat('ข้อผิดพลาดวันนี้', num(d.errorsToday), '', d.errorsToday ? 'crit' : 'ok') +
        stat('บันทึกการชาร์จ 30 วัน', num(d.charges.month), d.charges.failed ? 'ชาร์จไม่ได้ ' + num(d.charges.failed) : '') +
      '</section>' +
      '<section class="card adm-card"><h2>คนใช้ต่อวัน <small>30 วันล่าสุด · นับเบราว์เซอร์ที่เปิดแอป (ไม่นับคนที่ปิดการส่งสถิติ)</small></h2>' + chart(d.daily) +
        '<details><summary>ดูเป็นตาราง</summary>' + table(['วัน', 'คนใช้', 'วางแผน', 'สมัครใหม่'], d.daily.slice().reverse().map(function (x) {
          return [esc(dayLabel(x.day)), num(x.people), num(x.plans), num(x.signups)];
        })) + '</details></section>' +
      '<section class="card adm-card" id="fb"><h2>ข้อความจากผู้ใช้ <small>' + num(d.feedbackNew) + ' ข้อความยังไม่เสร็จ</small></h2>' +
        (d.feedback.length ? '<ul class="adm-list">' + d.feedback.map(function (f) {
          return '<li class="' + (f.status === 'done' ? 'is-done' : '') + '"><div class="adm-list__top"><span class="adm-tag">' + esc(KINDS[f.kind] || f.kind) + '</span>' +
            '<span class="hint">' + esc(when(f.created_at)) + '</span>' +
            '<button type="button" class="btn adm-done" data-id="' + f.id + '" data-status="' + (f.status === 'done' ? 'new' : 'done') + '">' + (f.status === 'done' ? 'ทำใหม่' : '✓ เสร็จแล้ว') + '</button></div>' +
            '<p>' + esc(f.message) + '</p>' +
            (f.kind === 'car' && f.status !== 'done' ? '<button type="button" class="btn btn--soft adm-addcar" data-msg="' + esc(f.message) + '">🚗 เพิ่มรุ่นนี้ในรายชื่อ</button>' : '') +
            '<span class="hint">' + [f.email ? '<a href="mailto:' + esc(f.email) + '">' + esc(f.email) + '</a>' : 'ไม่ได้ใส่อีเมล', f.page && 'หน้า ' + esc(f.page), f.lang && esc(LANGS[f.lang] || f.lang), f.car_id && esc(f.car_id), f.ua && esc(f.ua)].filter(Boolean).join(' · ') + '</span></li>';
        }).join('') + '</ul>' : '<p class="hint">ยังไม่มีข้อความ ผู้ใช้ส่งได้จากปุ่ม "ติดต่อเรา / แจ้งปัญหา" ท้ายหน้าแอปและในเมนูบัญชี</p>') + '</section>' +
      // Members who pressed "สนใจ แจ้งฉันเมื่อเปิด" (฿49): email them when it opens.
      '<section class="card adm-card" id="fans"><h2>คนสนใจสมาชิกรุ่นแรก ฿49 <small>' + num(fans.length) + ' คน · กด "สนใจ แจ้งฉันเมื่อเปิด" ในเมนูบัญชี</small></h2>' +
        (fans.length ? table(['อีเมล', 'กดเมื่อ'], fans.map(function (f) {
          return ['<a href="mailto:' + esc(f.email) + '">' + esc(f.email) + '</a>', f.at ? esc(when(f.at)) : 'ก่อน 14 พ.ย. 69'];
        })) + '<p class="adm-fans"><button type="button" class="btn adm-copy" data-copy="' + esc(fans.map(function (f) { return f.email; }).join(', ')) + '" data-label="คัดลอกอีเมลทั้งหมด">คัดลอกอีเมลทั้งหมด</button>' +
          '<span class="hint">วางในช่อง BCC ตอนส่งอีเมลแจ้งเปิด จะไม่เห็นอีเมลกันเอง</span></p>'
          : '<p class="hint">ยังไม่มีคนกดสนใจ</p>') +
        '<p class="hint">คนที่กดไว้ก่อน 14 พ.ย. 69 จะขึ้นที่นี่เมื่อเขาเปิดแอปขณะเข้าสู่ระบบอยู่</p></section>' +
      '<section class="card adm-card"><h2>ข้อผิดพลาดของโปรแกรม <small>14 วันล่าสุด รวมข้อความเดียวกันเป็นแถวเดียว</small></h2>' +
        (d.errors.length ? table(['ล่าสุด', 'ที่', 'ข้อความ', 'ครั้ง', 'คน', 'เครื่องล่าสุด'], d.errors.map(function (e) {
          return [esc(when(e.last)), '<span class="adm-tag' + (e.src === 'server' ? ' is-server' : '') + '">' + (e.src === 'server' ? 'เซิร์ฟเวอร์' : 'หน้าเว็บ') + '</span>',
            '<code>' + esc(e.msg) + '</code>' + (e.at ? '<br><span class="hint">' + esc(e.at) + (e.page ? ' · หน้า ' + esc(e.page) : '') + '</span>' : ''),
            num(e.count), e.src === 'server' ? '–' : num(e.people), esc(e.ua || '')];
        })) : '<p class="hint">ไม่มีข้อผิดพลาด 👍</p>') + '</section>' +
      '<section class="card adm-card"><h2>สถานีที่ผู้ใช้แจ้งว่าชาร์จไม่ได้ <small>14 วันล่าสุด</small></h2>' +
        (d.problems.length ? table(['เมื่อ', 'สถานี', 'ปัญหา', 'หมายเหตุ'], d.problems.map(function (p) {
          return [esc(when(p.created_at)), esc(p.station_name || '') + '<br><span class="hint">' + esc(p.op || '') + '</span>', esc(PROBLEMS[p.problem] || p.problem || ''), esc(p.note || '')];
        })) : '<p class="hint">ไม่มี</p>') + '</section>' +
      '<section class="card adm-card"><h2>คนมาจากช่องทางไหน <small>30 วันล่าสุด · นับคน (เบราว์เซอร์) ที่เข้ามาจากลิงก์ ?ref= หรือจากแอป/เว็บนั้น · คนที่พิมพ์ชื่อเว็บเองไม่นับ</small></h2>' +
        counts(d.sources || [], SOURCE_NAMES) +
        '<details><summary>ลิงก์สำหรับโพสต์แต่ละช่องทาง</summary><p class="hint">ใช้ลิงก์เหล่านี้ในโพสต์หรือ bio จะรู้ว่าแต่ละช่องทางพาคนมากี่คน ตั้งชื่อเองได้ เช่น ?ref=fb-group-byd</p><ul class="adm-links">' +
          ['tiktok', 'facebook', 'fb-group', 'line', 'youtube', 'instagram', 'pantip'].map(function (k) {
            var link = location.origin + '/?ref=' + k;
            return '<li><span>' + esc(SOURCE_NAMES[k] || k) + '</span><code>' + esc(link) + '</code><button type="button" class="btn adm-copy" data-copy="' + esc(link) + '">คัดลอก</button></li>';
          }).join('') + '</ul></details></section>' +
      '<div class="adm-grid2">' +
        '<section class="card adm-card"><h2>ภาษาที่ใช้</h2>' + counts(langs, LANGS) + '</section>' +
        '<section class="card adm-card"><h2>รุ่นรถที่วางแผนมากที่สุด</h2>' + counts(d.cars) + '</section>' +
        '<section class="card adm-card"><h2>เปิดแอปผู้ให้บริการ</h2>' + counts(d.apps) + '</section>' +
        '<section class="card adm-card"><h2>ปุ่มที่กด</h2>' + counts(d.actions, ACTIONS) + '</section>' +
        '<section class="card adm-card"><h2>ที่เที่ยวระหว่างทาง<small>30 วัน · ใช้ทำรายงานให้พันธมิตร</small></h2>' + placeTable(d.tripPlaces || []) + '</section>' +
      '</div>' +
      '<section class="card adm-card"><h2>สถานะระบบ</h2>' + table(['', ''], [
        ['เซิร์ฟเวอร์ทำงานมาแล้ว', num(h.up) + ' นาที' + (h.commit ? ' · เวอร์ชัน ' + esc(h.commit) : '') + ' · หน่วยความจำ ' + num(h.memoryMb) + ' MB'],
        ['โควต้า Google วันนี้', h.google ? 'ใช้ ' + num(h.google.used) + ' · เหลือ ' + num(h.google.left) : 'ไม่ได้เปิด Google'],
        ['กวาดหา PTT PluZ ทั่วประเทศ', sweepText(h.sweep)],
        ['เลี่ยงถนนน้ำท่วม (Longdo Traffic) · สวิตช์หลัก', floodText(h.floods)],
        ['คำนวณเส้นทาง (Valhalla)', !h.routing ? 'เซิร์ฟเวอร์สาธารณะ FOSSGIS (1 ครั้ง/วินาที) · ยังไม่ได้ตั้ง VALHALLA_URL' : h.routing.own ? '✓ เครื่องของเราเอง · ตรวจเมื่อ ' + esc(when(h.routing.at)) : h.routing.own === false ? '✗ เครื่องของเราไม่ตอบ ใช้ FOSSGIS แทนอยู่: <code>' + esc(h.routing.why || '') + '</code>' : 'กำลังตรวจ…'],
        ['รูปรถของผู้ใช้ เก็บกับบัญชี (Supabase Storage)', !h.photos ? 'ยังไม่ได้ตรวจ' : h.photos.ok ? '✓ ใช้ได้ · ตรวจเมื่อ ' + esc(when(h.photos.at)) : '✗ ใช้ไม่ได้: <code>' + esc(h.photos.why || '') + '</code>'],
      ].concat(Object.keys(h.stations || {}).map(function (k) {
        var s = h.stations[k];
        return [esc(SOURCES[k] || k), num(s.count) + ' แห่ง · ' + (s.at ? 'อัปเดต ' + esc(when(s.at)) : '–') + (s.note ? ' · ' + esc(s.note) : '')];
      }))) + '</section>';
    $('adm-body').innerHTML = html;
    $('adm-when').textContent = 'ข้อมูล ณ ' + when(Date.now()) + ' · อัปเดตทุก 1 นาที';
    tips(d.daily);
  }

  var SWEEP = { running: 'กำลังกวาด', done: 'เสร็จ', capped: 'หยุดที่เพดาน', failed: 'ไม่สำเร็จ' };
  function sweepText(w) {
    if (!w) return 'ต้องเปิด Google Places และ Supabase';
    var l = w.last, next = l && l.finished_at ? new Date(Date.parse(l.finished_at) + w.everyDays * 864e5) : null;
    return (w.running ? '⏳ กำลังกวาดอยู่' + (l ? ' · ' + num(l.cursor) + '/' + num(l.cells) + ' ช่อง · ใช้ ' + num(l.calls) + ' ครั้ง' : '')
      : l ? (SWEEP[l.status] || l.status) + ' ' + esc(when(l.finished_at || l.updated_at)) + ' · ใช้ Google ' + num(l.calls) + ' ครั้ง (เพดาน ' + num(w.cap) + ')' : 'ยังไม่เคยกวาด') +
      '<br>มีสถานีจากการกวาด ' + num(w.places) + ' แห่ง (PTT PluZ ' + num(w.pluz) + ')' + (next && !w.running ? ' · รอบถัดไปราว ' + esc(when(next)) : '') +
      (w.running ? '' : ' <button type="button" class="btn adm-sweep">เริ่มกวาดตอนนี้</button>');
  }

  // The switch for routing around floods (server.mjs: /api/admin/floods).
  function floodText(f) {
    if (!f) return '–';
    if (f.forcedOff) return '⛔ ปิดอยู่ ด้วย FLOODS=off ใน Railway → Variables (ลบค่านั้นแล้วรอ deploy เพื่อเปิดจากหน้านี้)';
    return (f.on ? '✅ เปิดอยู่ (ผู้ใช้เปิด/ปิดเองได้ที่ฟอร์มวางแผน)' + (f.count != null ? ' · ตอนนี้มีจุดน้ำท่วม ' + num(f.count) + ' จุด (ผ่านไม่ได้ ' + num(f.block) + ')' : ' · อ่านข้อมูลน้ำท่วมไม่ได้ตอนนี้')
      : '⏸ ปิดทั้งระบบ · แอปไม่ดึงข้อมูลจาก Longdo ไม่เลี่ยง/ไม่เตือนน้ำท่วม และซ่อนสวิตช์ของผู้ใช้') +
      ' <button type="button" class="btn adm-floods" data-on="' + (f.on ? '0' : '1') + '">' + (f.on ? 'ปิด' : 'เปิด') + '</button>';
  }

  function tips(daily) {
    var tip = $('adm-tip'), box = tip.parentNode;
    box.addEventListener('pointermove', show);
    box.addEventListener('pointerdown', show);
    box.addEventListener('pointerleave', function () { tip.hidden = true; mark(-1); });
    function mark(i) { box.querySelectorAll('.adm-bar').forEach(function (g) { g.classList.toggle('is-on', +g.dataset.i === i); }); }
    function show(e) {
      var g = e.target.closest && e.target.closest('.adm-bar');
      if (!g) return;
      var d = daily[+g.dataset.i], rb = box.getBoundingClientRect(), rg = g.getBoundingClientRect();
      tip.innerHTML = '<b>' + esc(dayLabel(d.day)) + '</b><span>คนใช้ <b>' + num(d.people) + '</b></span><span>วางแผน ' + num(d.plans) + '</span><span>สมัครใหม่ ' + num(d.signups) + '</span>';
      tip.hidden = false;
      var x = rg.left - rb.left + rg.width / 2;
      tip.style.left = Math.max(70, Math.min(rb.width - 70, x)) + 'px';
      mark(+g.dataset.i);
    }
  }

  function fail(err) {
    var msg = err.status === 401 ? 'เข้าสู่ระบบด้วยอีเมลผู้ดูแลที่หน้าแอปก่อน (เมนู "เข้าสู่ระบบ") แล้วกลับมาที่หน้านี้'
      : err.status === 403 ? 'อีเมลนี้ยังไม่ได้เป็นผู้ดูแล: ใส่อีเมลใน Railway → Variables ชื่อ ADMIN_EMAILS แล้วรอ deploy'
      : 'โหลดข้อมูลไม่ได้: ' + err.message;
    $('adm-body').innerHTML = '<section class="card adm-card"><p>' + esc(msg) + '</p>' + (err.status === 401 ? '<a class="btn btn--primary" href="./">ไปหน้าแอป</a>' : '') + '</section>';
    $('adm-when').textContent = '';
  }

  function loadAll() {
    $('adm-when').textContent = 'กำลังโหลด…';
    api('/api/admin/summary').then(render, fail);
  }

  document.addEventListener('click', function (e) {
    var c = e.target.closest('.adm-copy');
    if (c) {
      navigator.clipboard.writeText(c.dataset.copy).then(function () { c.textContent = 'คัดลอกแล้ว ✓'; setTimeout(function () { c.textContent = c.dataset.label || 'คัดลอก'; }, 1500); });
      return;
    }
    var fl = e.target.closest('.adm-floods');
    if (fl) {
      var on = fl.dataset.on === '1';
      if (!confirm(on ? 'เปิดการเลี่ยงถนนน้ำท่วม? แอปจะดึงข้อมูลจาก Longdo Traffic และพาเลี่ยงถนนที่ผ่านไม่ได้'
        : 'ปิดการเลี่ยงถนนน้ำท่วมทั้งระบบ? แอปจะหยุดดึงข้อมูลจาก Longdo Traffic ทันที ไม่เลี่ยงและไม่เตือนเรื่องน้ำท่วม และสวิตช์ของผู้ใช้ในฟอร์มวางแผนจะซ่อนไป (ใช้เมื่อ Longdo ขอให้หยุด หรือข้อมูลมีปัญหา)')) return;
      fl.disabled = true;
      api('/api/admin/floods', { method: 'POST', body: JSON.stringify({ on: on }) }).then(loadAll, function (err) { fl.disabled = false; alert(err.message); });
      return;
    }
    var sw = e.target.closest('.adm-sweep');
    if (sw) {
      if (!confirm('เริ่มกวาดหา PTT PluZ ทั่วประเทศตอนนี้? ใช้ Google ราว 1,200–2,000 ครั้ง (อยู่ในโควต้าฟรี 5,000/เดือน) ใช้เวลาราว 10–15 นาที · ถ้าเพิ่งกวาดเสร็จไม่เกิน 3 วัน จะกวาดเฉพาะรอบใหม่ที่ยังไม่เคยทำ')) return;
      sw.disabled = true;
      api('/api/admin/sweep', { method: 'POST' }).then(function () { setTimeout(loadAll, 1500); }, function (err) { sw.disabled = false; alert(err.message); });
      return;
    }
    var b = e.target.closest('.adm-done');
    if (!b) return;
    b.disabled = true;
    api('/api/admin/feedback', { method: 'POST', body: JSON.stringify({ id: +b.dataset.id, status: b.dataset.status }) }).then(loadAll, function (err) { b.disabled = false; alert(err.message); });
  });
  // ---------- car models ----------
  // The list in assets/js/cars.js (loaded on this page as window.EVCars) plus the cars table: a row
  // with a listed id corrects that model, a new id adds one, "hidden" takes one off the list.
  var BUILT = (window.EVCars || []).filter(function (c) { return c.id !== 'custom'; });
  var CF = { rows: [], editing: null };

  function carList() {
    var byId = {};
    BUILT.forEach(function (c) { byId[c.id] = { car: c, src: 'code' }; });
    CF.rows.forEach(function (r) {
      var was = byId[r.id];
      byId[r.id] = { car: r.hidden && was ? was.car : r, row: r, src: r.hidden ? 'hidden' : was ? 'edited' : 'added' };
    });
    return Object.keys(byId).map(function (k) { return byId[k]; }).sort(function (a, b) {
      return a.car.brand.localeCompare(b.car.brand, 'en', { sensitivity: 'base' }) || a.car.model.localeCompare(b.car.model, 'en');
    });
  }

  var SRC = { code: '', edited: '<span class="adm-tag">แก้ในหลังบ้าน</span>', added: '<span class="adm-tag is-new">เพิ่มในหลังบ้าน</span>', hidden: '<span class="adm-tag is-server">ซ่อนอยู่</span>' };

  function renderCars() {
    var all = carList(), q = $('car-q').value.trim().toLowerCase();
    var list = q ? all.filter(function (x) { return (x.car.brand + ' ' + x.car.model + ' ' + x.car.id).toLowerCase().indexOf(q) >= 0; }) : all;
    var shown = all.filter(function (x) { return x.src !== 'hidden'; }).length;
    $('car-count').textContent = shown + ' รุ่นที่ผู้ใช้เห็น · เพิ่มหรือแก้ที่นี่ ผู้ใช้เห็นทันที ไม่ต้องแก้โค้ดหรือ deploy';
    $('cf-brands').innerHTML = all.map(function (x) { return x.car.brand; }).filter(function (b, i, a) { return a.indexOf(b) === i; }).map(function (b) { return '<option value="' + esc(b) + '">'; }).join('');
    $('car-list').innerHTML = table(['ยี่ห้อ', 'รุ่น', 'แบต kWh', 'กินไฟ', 'DC kW', 'AC kW', 'หัวชาร์จ', '', ''], list.map(function (x) {
      var c = x.car;
      return [esc(c.brand), esc(c.model) + '<br><span class="hint">' + esc(c.id) + '</span>', esc(c.kwh), esc(c.use), esc(c.dc), esc(c.ac), esc((c.plugs || []).join(', ') || '–'),
        SRC[x.src], '<button type="button" class="btn adm-editcar" data-id="' + esc(c.id) + '">แก้ไข</button>'];
    }));
  }

  function loadCars() {
    return api('/api/admin/cars').then(function (d) { CF.rows = d.cars || []; $('adm-cars').hidden = false; renderCars(); }, function () {});
  }

  function carForm(item, fill) {
    var c = (item && item.car) || fill || {};
    CF.editing = item || null;
    $('car-form-title').textContent = item ? 'แก้ไข ' + c.brand + ' ' + c.model : 'เพิ่มรุ่นรถ';
    $('cf-brand').value = c.brand || '';
    $('cf-model').value = c.model || '';
    $('cf-id').value = item ? c.id : '';
    $('cf-id').readOnly = !!item;
    $('cf-kwh').value = c.kwh != null ? c.kwh : '';
    $('cf-use').value = c.use != null ? c.use : '';
    $('cf-dc').value = c.dc != null ? c.dc : '';
    $('cf-ac').value = c.ac != null ? c.ac : '';
    $('cf-note').value = (item && item.row && item.row.note) || (fill && fill.note) || '';
    var plugs = c.plugs || ['CCS2'];
    $('car-form').querySelectorAll('.adm-plugs input').forEach(function (b) { b.checked = plugs.indexOf(b.value) >= 0; });
    $('cf-hide').hidden = !item || item.src === 'hidden';
    $('cf-hide').textContent = item && item.src === 'added' ? 'ลบรุ่นนี้' : 'ซ่อนรุ่นนี้';
    $('cf-revert').hidden = !item || !(item.src === 'edited' || item.src === 'hidden');
    $('cf-revert').textContent = item && item.src === 'hidden' ? 'แสดงรุ่นนี้อีกครั้ง' : 'ลบการแก้ไข (กลับไปใช้ค่าเดิม)';
    $('cf-err').textContent = '';
    $('car-form').hidden = false;
    $('car-form').scrollIntoView({ behavior: 'smooth', block: 'start' });
    $('cf-brand').focus();
  }

  function saveCarRow(body) {
    $('cf-err').textContent = '';
    return api('/api/admin/cars', { method: 'POST', body: JSON.stringify(body) }).then(function (d) {
      CF.rows = d.cars || [];
      $('car-form').hidden = true;
      renderCars();
    }, function (err) { $('cf-err').textContent = err.message; });
  }

  function removeRow(id) {
    return api('/api/admin/cars?id=' + encodeURIComponent(id), { method: 'DELETE' }).then(function (d) {
      CF.rows = d.cars || [];
      $('car-form').hidden = true;
      renderCars();
    }, function (err) { $('cf-err').textContent = err.message; });
  }

  // "ขอเพิ่มรุ่น: AVATR 12 Long Range · แบต 89 kWh · กินไฟ 17.5 · DC 240 kW · CCS2" from the app.
  function fromRequest(msg) {
    var m = /^ขอเพิ่มรุ่น: (.+?) · แบต ([\d.]+) kWh · กินไฟ ([\d.]+) · DC ([\d.]+) kW · (.+)$/.exec(msg) || [];
    var name = (m[1] || '').split(' ');
    return { brand: name.shift() || '', model: name.join(' '), kwh: m[2], use: m[3], dc: m[4], plugs: [/GB/.test(m[5] || '') ? 'GBT' : m[5] === 'CHAdeMO' ? 'CHAdeMO' : 'CCS2'], note: 'จากคำขอผู้ใช้ ตรวจสเปกก่อนบันทึก' };
  }

  $('car-q').addEventListener('input', renderCars);
  $('car-new').addEventListener('click', function () { carForm(null); });
  $('cf-cancel').addEventListener('click', function () { $('car-form').hidden = true; });
  $('car-form').addEventListener('submit', function (e) {
    e.preventDefault();
    var it = CF.editing;
    saveCarRow({
      id: $('cf-id').value.trim(), brand: $('cf-brand').value, model: $('cf-model').value,
      kwh: $('cf-kwh').value, use: $('cf-use').value, dc: $('cf-dc').value, ac: $('cf-ac').value, note: $('cf-note').value,
      plugs: [].map.call($('car-form').querySelectorAll('.adm-plugs input:checked'), function (b) { return b.value; }),
      hidden: false, _was: it && it.src,
    });
  });
  $('cf-hide').addEventListener('click', function () {
    var it = CF.editing;
    if (!it) return;
    if (it.src === 'added') { if (confirm('ลบ ' + it.car.brand + ' ' + it.car.model + ' ออกจากรายชื่อ?')) removeRow(it.car.id); return; }
    if (confirm('ซ่อน ' + it.car.brand + ' ' + it.car.model + ' จากรายชื่อ? (เช่น เลิกขายแล้ว) ผู้ที่เลือกรุ่นนี้ไว้จะกลับไปที่รุ่นแรกของรายชื่อ')) {
      saveCarRow({ id: it.car.id, brand: it.car.brand, model: it.car.model, hidden: true });
    }
  });
  $('cf-revert').addEventListener('click', function () { if (CF.editing) removeRow(CF.editing.car.id); });
  document.addEventListener('click', function (e) {
    var b = e.target.closest('.adm-editcar');
    if (b) { carForm(carList().filter(function (x) { return x.car.id === b.dataset.id; })[0]); return; }
    var r = e.target.closest('.adm-addcar');
    if (r) carForm(null, fromRequest(r.dataset.msg));
  });

  // ---------- places to see on the way ----------
  // data/trip-places.json plus the trip_places table: a row with a bundled id replaces that place,
  // a new id adds one, "hidden" takes one off the list (lib/places.mjs).
  var PF = { bundled: [], rows: [], editing: null };
  var PCAT = { temple: '🙏', cafe: '☕', food: '🍜', view: '🌄', shop: '🛍', kids: '👨‍👩‍👧' };
  var MONTHS = ['ม.ค.', 'ก.พ.', 'มี.ค.', 'เม.ย.', 'พ.ค.', 'มิ.ย.', 'ก.ค.', 'ส.ค.', 'ก.ย.', 'ต.ค.', 'พ.ย.', 'ธ.ค.'];
  $('pf-months').insertAdjacentHTML('beforeend', MONTHS.map(function (m, i) { return '<label><input type="checkbox" value="' + (i + 1) + '"> ' + m + '</label>'; }).join(''));

  function placeList() {
    var byId = {};
    PF.bundled.forEach(function (p) { byId[p.id] = { place: p, src: 'code' }; });
    PF.rows.forEach(function (r) {
      var was = byId[r.id];
      byId[r.id] = { place: r.hidden && was ? was.place : r, row: r, src: r.hidden ? 'hidden' : was ? 'edited' : 'added' };
    });
    return Object.keys(byId).map(function (k) { return byId[k]; }).sort(function (a, b) {
      return (a.place.prov || '').localeCompare(b.place.prov || '', 'th') || a.place.name.localeCompare(b.place.name, 'th');
    });
  }

  function renderPlaceList() {
    var all = placeList(), q = $('place-q').value.trim().toLowerCase();
    var list = q ? all.filter(function (x) { var p = x.place; return [p.name, p.name_en, p.prov, p.area, p.id].join(' ').toLowerCase().indexOf(q) >= 0; }) : all;
    var shown = all.filter(function (x) { return x.src !== 'hidden' && x.place.checked !== false; });
    $('place-count').textContent = shown.length + ' ที่ที่ผู้ใช้เห็น · พันธมิตร ' + shown.filter(function (x) { return x.place.partner; }).length +
      ' · เพิ่มหรือแก้ที่นี่ ผู้ใช้เห็นทันที ไม่ต้อง deploy';
    $('place-list').innerHTML = table(['ชื่อ', 'ประเภท', 'จังหวัด', 'เที่ยว', '', ''], list.map(function (x) {
      var p = x.place;
      var tags = SRC[x.src] + (p.partner && x.src !== 'hidden' ? ' <span class="adm-tag is-partner">พันธมิตร</span>' : '') +
        (p.checked === false && x.src !== 'hidden' ? ' <span class="adm-tag is-server">ไม่แสดงในแอป</span>' : '') + (p.months ? ' <span class="adm-tag">ตามฤดู</span>' : '');
      return [esc(p.name) + (p.name_en ? '<br><span class="hint">' + esc(p.name_en) + '</span>' : ''), (p.cat || []).map(function (c) { return PCAT[c] || ''; }).join(' '),
        esc(p.prov || '') + (p.area ? '<br><span class="hint">' + esc(p.area) + '</span>' : ''), p.visit ? esc(p.visit) + ' นาที' : '', tags,
        '<button type="button" class="btn adm-editplace" data-id="' + esc(p.id) + '">แก้ไข</button>'];
    }));
  }

  function loadPlaces() {
    return Promise.all([
      fetch('data/trip-places.json').then(function (r) { return r.json(); }).catch(function () { return { places: [] }; }),
      api('/api/admin/places'),
    ]).then(function (x) {
      PF.bundled = x[0].places || [];
      PF.rows = x[1].places || [];
      placeList().forEach(function (it) { PLACE_NAMES[it.place.id] = it.place.name; });
      $('adm-places').hidden = false;
      renderPlaceList();
    }, function () {});
  }

  function mapLink() {
    var lat = $('pf-lat').value, lng = $('pf-lng').value;
    $('pf-map').href = lat && lng ? 'https://www.google.com/maps?q=' + lat + ',' + lng : '#';
  }

  function placeForm(item) {
    var p = (item && item.place) || {};
    PF.editing = item || null;
    $('place-form-title').textContent = item ? 'แก้ไข ' + p.name : 'เพิ่มที่แวะ';
    $('pf-name').value = p.name || '';
    $('pf-name-en').value = p.name_en || '';
    $('pf-id').value = item ? p.id : '';
    $('pf-id').readOnly = !!item;
    $('pf-where').value = '';
    $('pf-lat').value = p.lat != null ? p.lat : '';
    $('pf-lng').value = p.lng != null ? p.lng : '';
    $('pf-prov').value = p.prov || '';
    $('pf-area').value = p.area || '';
    $('pf-visit').value = p.visit || '';
    $('pf-note').value = p.note || '';
    $('pf-promo').value = p.promo || '';
    $('pf-link').value = p.link || '';
    $('pf-partner').checked = !!p.partner;
    $('pf-checked').checked = p.checked !== false;
    $('pf-cats').querySelectorAll('input').forEach(function (b) { b.checked = (p.cat || []).indexOf(b.value) >= 0; });
    $('pf-months').querySelectorAll('input').forEach(function (b) { b.checked = (p.months || []).indexOf(+b.value) >= 0; });
    $('pf-hide').hidden = !item || item.src === 'hidden';
    $('pf-hide').textContent = item && item.src === 'added' ? 'ลบที่นี่' : 'ซ่อนที่นี่';
    $('pf-revert').hidden = !item || !(item.src === 'edited' || item.src === 'hidden');
    $('pf-revert').textContent = item && item.src === 'hidden' ? 'แสดงที่นี่อีกครั้ง' : 'ลบการแก้ไข (กลับไปใช้ค่าเดิม)';
    $('pf-err').textContent = '';
    mapLink();
    $('place-form').hidden = false;
    $('place-form').scrollIntoView({ behavior: 'smooth', block: 'start' });
    $('pf-name').focus();
  }

  function placeSaved(d) {
    PF.rows = d.places || [];
    $('place-form').hidden = true;
    renderPlaceList();
  }

  $('place-q').addEventListener('input', renderPlaceList);
  $('place-new').addEventListener('click', function () { placeForm(null); });
  $('pf-cancel').addEventListener('click', function () { $('place-form').hidden = true; });
  $('pf-lat').addEventListener('input', mapLink);
  $('pf-lng').addEventListener('input', mapLink);
  $('pf-locate').addEventListener('click', function () {
    var b = this;
    $('pf-err').textContent = '';
    b.disabled = true;
    api('/api/admin/places/locate', { method: 'POST', body: JSON.stringify({ text: $('pf-where').value }) }).then(function (d) {
      $('pf-lat').value = d.lat;
      $('pf-lng').value = d.lng;
      mapLink();
    }, function (err) { $('pf-err').textContent = err.message; }).then(function () { b.disabled = false; });
  });
  $('place-form').addEventListener('submit', function (e) {
    e.preventDefault();
    var checked = function (box) { return [].map.call($(box).querySelectorAll('input:checked'), function (b) { return b.value; }); };
    $('pf-err').textContent = '';
    api('/api/admin/places', { method: 'POST', body: JSON.stringify({
      id: $('pf-id').value.trim(), name: $('pf-name').value, name_en: $('pf-name-en').value,
      cat: checked('pf-cats'), lat: $('pf-lat').value, lng: $('pf-lng').value, prov: $('pf-prov').value, area: $('pf-area').value,
      visit: $('pf-visit').value, note: $('pf-note').value, promo: $('pf-promo').value, link: $('pf-link').value.trim(),
      months: checked('pf-months').map(Number), partner: $('pf-partner').checked, checked: $('pf-checked').checked,
    }) }).then(placeSaved, function (err) { $('pf-err').textContent = err.message; });
  });
  $('pf-hide').addEventListener('click', function () {
    var it = PF.editing;
    if (!it) return;
    var p = it.place, del = it.src === 'added';
    if (!confirm((del ? 'ลบ ' : 'ซ่อน ') + p.name + ' ออกจากแอป?')) return;
    var done = function (err) { $('pf-err').textContent = err.message; };
    if (del) api('/api/admin/places?id=' + encodeURIComponent(p.id), { method: 'DELETE' }).then(placeSaved, done);
    else api('/api/admin/places', { method: 'POST', body: JSON.stringify({ id: p.id, name: p.name, hidden: true }) }).then(placeSaved, done);
  });
  $('pf-revert').addEventListener('click', function () {
    if (!PF.editing) return;
    api('/api/admin/places?id=' + encodeURIComponent(PF.editing.place.id), { method: 'DELETE' }).then(placeSaved, function (err) { $('pf-err').textContent = err.message; });
  });
  document.addEventListener('click', function (e) {
    var b = e.target.closest('.adm-editplace');
    if (b) placeForm(placeList().filter(function (x) { return x.place.id === b.dataset.id; })[0]);
  });

  // ---------- operators' own data (OCPI) ----------
  // "they": we make a token and send it with our versions URL; the operator registers with it.
  // "we": the operator sends us their versions URL and a token; we register with them.
  var OF = { mode: 'they' };
  var OCPI_STATUS = { waiting: '⏳ รอผู้ให้บริการเชื่อมต่อ', connected: '✅ เชื่อมต่อแล้ว', off: '⏸ ปิดอยู่' };
  function loadOcpi() {
    return api('/api/admin/ocpi').then(function (d) {
      $('adm-ocpi').hidden = false;
      $('ocpi-ours').innerHTML = 'ข้อมูลฝั่งเรา (ใส่ในจดหมายและส่งให้ฝ่ายไอทีของผู้ให้บริการ): versions URL <code>' + esc(d.ours.versions_url) + '</code> · country_code <code>' + esc(d.ours.country_code) + '</code> · party_id <code>' + esc(d.ours.party_id) + '</code> · role EMSP · อ่านอย่างเดียว';
      var rows = (d.parties || []).map(function (p) {
        var invite = p.invite ? '<br><span class="hint">ส่งให้ผู้ให้บริการ (ทางอีเมลที่ปลอดภัย ไม่ใช่แชตกลุ่ม): versions URL <code>' + esc(p.invite.versions_url) + '</code> · token <code>' + esc(p.invite.token) + '</code></span>' : '';
        return [esc(p.name) + '<br><span class="hint">' + esc(p.id) + (p.roles && p.roles[0] ? ' · ' + esc(p.roles[0].country_code + '-' + p.roles[0].party_id) : '') + '</span>' + invite,
          (OCPI_STATUS[p.status] || esc(p.status)) + (p.last_error ? '<br><span class="adm-err">' + esc(p.last_error) + '</span>' : ''),
          esc(p.network || '–') + (p.replace ? '<br><span class="hint">ใช้แทนข้อมูลเดิม</span>' : ''),
          num(p.locations) + ' สถานี' + (p.live ? '<br><span class="hint">มีสถานะหัวว่าง ' + num(p.live) + '</span>' : ''),
          when(p.last_sync),
          (p.status === 'connected' ? '<button type="button" class="btn" data-ocpi-sync="' + esc(p.id) + '">ดึงข้อมูลใหม่</button> ' : '') +
          (p.status === 'connected' ? '<button type="button" class="btn" data-ocpi-off="' + esc(p.id) + '">ปิด</button> ' : p.status === 'off' && p.endpoints.length ? '<button type="button" class="btn" data-ocpi-on="' + esc(p.id) + '">เปิด</button> ' : '') +
          '<button type="button" class="btn sheet__danger" data-ocpi-del="' + esc(p.id) + '">ลบ</button>'];
      });
      $('ocpi-list').innerHTML = rows.length ? table(['ผู้ให้บริการ', 'สถานะ', 'เครือข่ายในแอป', 'ข้อมูล', 'ดึงล่าสุด', ''], rows)
        : '<p class="hint">ยังไม่มีผู้ให้บริการที่เชื่อมต่อ เมื่อผู้ให้บริการตอบรับจดหมาย ให้กดปุ่มด้านล่างตามแบบที่เขาสะดวก</p>';
    }, function () {});
  }
  function ocpiForm(mode) {
    OF.mode = mode;
    $('ocpi-form').hidden = false;
    $('ocpi-form-title').textContent = mode === 'they' ? 'เราส่ง token ให้ผู้ให้บริการ' : 'ผู้ให้บริการส่ง token มาให้เรา';
    document.querySelectorAll('#ocpi-form .ocpi-we').forEach(function (el) { el.hidden = mode !== 'we'; });
    $('of-submit').textContent = mode === 'they' ? 'สร้าง token' : 'เชื่อมต่อ';
    $('of-help').textContent = mode === 'they'
      ? 'กดสร้าง token แล้วส่ง versions URL กับ token ที่ได้ให้ฝ่ายไอทีของผู้ให้บริการ เขาจะเชื่อมต่อเข้ามาเอง สถานะจะเปลี่ยนเป็น "เชื่อมต่อแล้ว"'
      : 'วาง versions URL และ token ที่ผู้ให้บริการส่งมา แล้วกดเชื่อมต่อ ระบบจะลงทะเบียนกับเขาและเริ่มดึงข้อมูลทันที';
    $('of-err').textContent = '';
    var nets = Object.keys(window.EVOperators || {}).filter(function (k) { return k.charAt(0) !== '_'; });
    $('of-network').innerHTML = '<option value="">(ไม่ผูกกับเครือข่ายเดิม)</option>' + nets.map(function (n) { return '<option>' + esc(n) + '</option>'; }).join('');
    $('of-name').focus();
  }
  fetch('data/operators.json').then(function (r) { return r.json(); }).then(function (d) { window.EVOperators = d; }).catch(function () {});
  $('ocpi-new-they').addEventListener('click', function () { ocpiForm('they'); });
  $('ocpi-new-we').addEventListener('click', function () { ocpiForm('we'); });
  $('of-cancel').addEventListener('click', function () { $('ocpi-form').hidden = true; });
  $('ocpi-form').addEventListener('submit', function (e) {
    e.preventDefault();
    $('of-err').textContent = OF.mode === 'we' ? 'กำลังเชื่อมต่อกับระบบของผู้ให้บริการ…' : '';
    api('/api/admin/ocpi', { method: 'POST', body: JSON.stringify({
      action: OF.mode === 'they' ? 'invite' : 'connect', name: $('of-name').value, id: $('of-id').value.trim(), network: $('of-network').value,
      replace: $('of-replace').checked, versions_url: $('of-url').value.trim(), token: $('of-token').value.trim(),
    }) }).then(function () { $('of-token').value = ''; $('ocpi-form').hidden = true; loadOcpi(); }, function (err) { $('of-err').textContent = err.message; });
  });
  document.addEventListener('click', function (e) {
    var b = e.target.closest('[data-ocpi-sync],[data-ocpi-off],[data-ocpi-on],[data-ocpi-del]');
    if (!b) return;
    var id = b.dataset.ocpiSync || b.dataset.ocpiOff || b.dataset.ocpiOn || b.dataset.ocpiDel;
    var fail = function (err) { alert(err.message); };
    if (b.dataset.ocpiDel) {
      if (!confirm('ลบการเชื่อมต่อ ' + id + '? สถานีจากผู้ให้บริการรายนี้จะหายจากแอป')) return;
      api('/api/admin/ocpi?id=' + encodeURIComponent(id), { method: 'DELETE' }).then(loadOcpi, fail);
      return;
    }
    b.disabled = true;
    if (b.dataset.ocpiSync) { api('/api/admin/ocpi', { method: 'POST', body: JSON.stringify({ action: 'sync', id: id }) }).then(loadOcpi, fail); return; }
    // On or off, keeping the name and network settings as they are.
    api('/api/admin/ocpi').then(function (d) {
      var p = (d.parties || []).filter(function (x) { return x.id === id; })[0];
      if (!p) return null;
      return api('/api/admin/ocpi', { method: 'POST', body: JSON.stringify({ action: 'update', id: id, name: p.name, network: p.network || '', replace: !!p.replace, status: b.dataset.ocpiOff ? 'off' : 'connected' }) });
    }).then(loadOcpi, fail);
  });

  $('adm-reload').addEventListener('click', loadAll);
  loadAll();
  loadCars();
  loadPlaces();
  loadOcpi();
  setInterval(function () { if (!document.hidden) loadAll(); }, 60000);
})();
