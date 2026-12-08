/* DXF 讀寫（ASCII DXF；支援 Big5 / UTF-8 編碼） */
(function (global) {
  'use strict';

  function decodeBytes(buf) {
    var bytes = new Uint8Array(buf);
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes).replace(/^﻿/, '');
    } catch (e) {
      try { return new TextDecoder('big5').decode(bytes); } catch (e2) { return new TextDecoder('latin1').decode(bytes); }
    }
  }

  function unescapeText(s) {
    return String(s)
      .replace(/\\U\+([0-9A-Fa-f]{4})/g, function (_, h) { return String.fromCharCode(parseInt(h, 16)); })
      .replace(/%%[dD]/g, '°').replace(/%%[pP]/g, '±').replace(/%%[cC]/g, 'Ø').replace(/%%%/g, '%');
  }
  function stripMtext(s) {
    return unescapeText(s).replace(/\\P/g, '\n').replace(/\\[A-Za-z][^;\\]*;/g, '').replace(/[{}]/g, '');
  }

  /* ---------- 2D 仿射轉換 M = [a, b, c, d, e, f]：x' = a·x + c·y + e，y' = b·x + d·y + f ---------- */
  var I = [1, 0, 0, 1, 0, 0], MIRX = [-1, 0, 0, 1, 0, 0];
  function mul(M, N) {
    return [M[0] * N[0] + M[2] * N[1], M[1] * N[0] + M[3] * N[1], M[0] * N[2] + M[2] * N[3], M[1] * N[2] + M[3] * N[3],
      M[0] * N[4] + M[2] * N[5] + M[4], M[1] * N[4] + M[3] * N[5] + M[5]];
  }
  function tp(M, x, y) { return [M[0] * x + M[2] * y + M[4], M[1] * x + M[3] * y + M[5]]; }
  function trs(tx, ty, rotDeg, sx, sy) {
    var r = rotDeg * Math.PI / 180, c = Math.cos(r), s = Math.sin(r);
    return [c * sx, s * sx, -s * sy, c * sy, tx, ty];
  }
  function det(M) { return M[0] * M[3] - M[1] * M[2]; }

  /* 解析 → { lines:[{layer,x1,y1,x2,y2,color}], texts:[{layer,x,y,h,rot,text}], layers:{name:count}, arcs:[], layerColors:{} }
     組合線（LWPOLYLINE/POLYLINE，含弧形段）、圖塊（INSERT，可巢狀、陣列）、圓、弧、橢圓、雲形線、標註
     一律拆成單純的線段；文字保留。 */
  function parse(text) {
    var raw = text.replace(/\r/g, '').split('\n');
    var out = { lines: [], texts: [], layers: {}, arcs: [], layerColors: {} };
    // 1. 依 SECTION 把實體收集起來（BLOCKS 段的圖塊定義另外存）
    var ents = [], blocks = {}, layerRecs = [], section = null, cur = null, blk = null;
    for (var i = 0; i + 1 < raw.length; i += 2) {
      var c = parseInt(raw[i], 10), v = raw[i + 1], vt = v.trim();
      if (isNaN(c)) continue;
      if (c === 0) {
        cur = null;
        if (vt === 'SECTION') { section = raw[i + 3] != null ? raw[i + 3].trim() : null; i += 2; continue; }
        if (vt === 'ENDSEC') { section = null; continue; }
        if (vt === 'EOF') break;
        if (section === 'TABLES') { if (vt === 'LAYER') { cur = { type: 'LAYER', g: [] }; layerRecs.push(cur); } continue; }
        if (section === 'BLOCKS') {
          if (vt === 'BLOCK') { blk = { hdr: { type: 'BLOCK', g: [] }, ents: [] }; cur = blk.hdr; continue; }
          if (vt === 'ENDBLK') { if (blk) { var nm = gs(blk.hdr, 2); if (nm != null) blocks[nm] = blk; } blk = null; continue; }
          if (blk) { cur = { type: vt, g: [] }; blk.ents.push(cur); }
          continue;
        }
        if (section === 'ENTITIES' || section === null) { cur = { type: vt, g: [] }; ents.push(cur); }
        continue;
      }
      if (cur) cur.g.push([c, v]);
    }
    layerRecs.forEach(function (r) {
      var n = gs(r, 2), col = gn(r, 62, null);
      if (n != null && col != null) out.layerColors[n] = Math.abs(col);
    });
    Object.keys(blocks).forEach(function (k) { var b = blocks[k]; b.bx = gn(b.hdr, 10, 0); b.by = gn(b.hdr, 20, 0); b.list = group(b.ents); });

    function gs(e, code) { for (var k = 0; k < e.g.length; k++) if (e.g[k][0] === code) return e.g[k][1].trim(); return null; }
    function gn(e, code, def) { var s = gs(e, code); if (s == null || s === '') return def; var n = parseFloat(s); return isNaN(n) ? def : n; }
    // POLYLINE 後面的 VERTEX 併進來
    function group(list) {
      var res = [], pl = null;
      list.forEach(function (e) {
        if (e.type === 'POLYLINE') { pl = e; e.verts = []; res.push(e); return; }
        if (e.type === 'VERTEX') { if (pl) pl.verts.push(e); return; }
        if (e.type === 'SEQEND') { pl = null; return; }
        res.push(e);
      });
      return res;
    }
    function addLayer(l) { out.layers[l] = (out.layers[l] || 0) + 1; }
    function pushLine(L, M, x1, y1, x2, y2, col) {
      var a = tp(M, x1, y1), b = tp(M, x2, y2);
      if (!isFinite(a[0] + a[1] + b[0] + b[1])) return;
      out.lines.push({ layer: L, x1: a[0], y1: a[1], x2: b[0], y2: b[1], color: col });
    }
    function pushPts(L, M, pts, closed, col) {
      if (!pts || pts.length < 2) return;
      for (var k = 0; k + 1 < pts.length; k++) pushLine(L, M, pts[k][0], pts[k][1], pts[k + 1][0], pts[k + 1][1], col);
      if (closed && pts.length > 2) pushLine(L, M, pts[pts.length - 1][0], pts[pts.length - 1][1], pts[0][0], pts[0][1], col);
      addLayer(L);
    }
    /* 圓弧：依弦高誤差 ≤ 0.5 mm 分段；同時記下圓弧資料，供面積的弓形修正 */
    function arcPts(cx, cy, r, a0, a1, M) {
      if (a1 <= a0) a1 += 360;
      var rs = r * Math.sqrt(Math.abs(det(M)));
      var dth = rs > 0.0005 ? 2 * Math.acos(Math.max(-1, 1 - 0.0005 / rs)) * 180 / Math.PI : 6;
      var steps = Math.min(2000, Math.max(8, Math.ceil((a1 - a0) / Math.max(dth, 0.01)))), pts = [];
      for (var k = 0; k <= steps; k++) {
        var t = (a0 + (a1 - a0) * k / steps) * Math.PI / 180;
        pts.push([cx + r * Math.cos(t), cy + r * Math.sin(t)]);
      }
      // 等比例轉換（含鏡射）才能維持正圓
      var sx = Math.hypot(M[0], M[1]), sy = Math.hypot(M[2], M[3]);
      if (Math.abs(sx - sy) < 1e-9 * Math.max(sx, 1) && Math.abs(M[0] * M[2] + M[1] * M[3]) < 1e-9 * sx * sx) {
        var C = tp(M, cx, cy), ang = function (deg) { var p = tp(M, cx + r * Math.cos(deg * Math.PI / 180), cy + r * Math.sin(deg * Math.PI / 180)); return Math.atan2(p[1] - C[1], p[0] - C[0]) * 180 / Math.PI; };
        var rm = Math.atan2(M[1], M[0]) * 180 / Math.PI, b0 = det(M) > 0 ? a0 + rm : ang(a1), b1 = det(M) > 0 ? a1 + rm : ang(a0);
        if (a1 - a0 >= 359.999) { b0 = 0; b1 = 360; }
        while (b1 <= b0) b1 += 360;
        var stepDeg = (a1 - a0) / steps;
        out.arcs.push({ cx: C[0], cy: C[1], r: r * sx, a0: b0, a1: b1, chord: 2 * r * sx * Math.sin(stepDeg * Math.PI / 360) });
      }
      return pts;
    }
    /* 有凸度（bulge）的組合線頂點 → 線段 */
    function bulgePts(verts, closed, M) {
      var pts = [], n = verts.length;
      for (var k = 0; k < n; k++) {
        var p = verts[k], q = verts[(k + 1) % n];
        if (k === n - 1 && !closed) { pts.push([p.x, p.y]); break; }
        var bu = p.b || 0;
        if (Math.abs(bu) < 1e-9) { pts.push([p.x, p.y]); continue; }
        var th = 4 * Math.atan(bu), dx = q.x - p.x, dy = q.y - p.y, d = Math.hypot(dx, dy);
        if (d < 1e-12) { pts.push([p.x, p.y]); continue; }
        var r = d / (2 * Math.sin(Math.abs(th) / 2)), h = r * Math.cos(Math.abs(th) / 2);
        var mx = (p.x + q.x) / 2, my = (p.y + q.y) / 2, ux = -dy / d, uy = dx / d, sg = bu > 0 ? 1 : -1;
        var cx = mx + sg * ux * h, cy = my + sg * uy * h;
        var ap = Math.atan2(p.y - cy, p.x - cx) * 180 / Math.PI, aq = Math.atan2(q.y - cy, q.x - cx) * 180 / Math.PI;
        var seg = bu > 0 ? arcPts(cx, cy, r, ap, aq, M) : arcPts(cx, cy, r, aq, ap, M).reverse();
        for (var j = 0; j < seg.length - 1; j++) pts.push(seg[j]);
      }
      if (closed && pts.length) pts.push(pts[0]);
      return pts;
    }
    /* NURBS 雲形線 → 點列 */
    function splinePts(e) {
      var deg = gn(e, 71, 3), knots = [], cps = [], w = [], fit = [];
      e.g.forEach(function (g) {
        var n = parseFloat(g[1]);
        if (g[0] === 40) knots.push(n);
        else if (g[0] === 10) cps.push([n, 0]); else if (g[0] === 20 && cps.length) cps[cps.length - 1][1] = n;
        else if (g[0] === 41) w.push(n);
        else if (g[0] === 11) fit.push([n, 0]); else if (g[0] === 21 && fit.length) fit[fit.length - 1][1] = n;
      });
      var nc = cps.length;
      if (nc < deg + 1 || knots.length !== nc + deg + 1) return fit.length >= 2 ? smooth(fit) : cps;
      if (w.length !== nc) w = cps.map(function () { return 1; });
      var t0 = knots[deg], t1 = knots[nc], N = Math.max(16, (nc - deg) * 16), pts = [];
      for (var s = 0; s <= N; s++) {
        var t = t0 + (t1 - t0) * s / N, k = deg;
        while (k < nc - 1 && t >= knots[k + 1]) k++;
        var d = [];
        for (var j = 0; j <= deg; j++) { var P = cps[k - deg + j], ww = w[k - deg + j]; d.push([P[0] * ww, P[1] * ww, ww]); }
        for (var r = 1; r <= deg; r++) for (j = deg; j >= r; j--) {
          var ii = k - deg + j, den = knots[ii + deg - r + 1] - knots[ii], al = den ? (t - knots[ii]) / den : 0;
          d[j] = [(1 - al) * d[j - 1][0] + al * d[j][0], (1 - al) * d[j - 1][1] + al * d[j][1], (1 - al) * d[j - 1][2] + al * d[j][2]];
        }
        pts.push([d[deg][0] / d[deg][2], d[deg][1] / d[deg][2]]);
      }
      return pts;
    }
    /* 只有擬合點的雲形線：用通過各點的平滑曲線（Catmull-Rom）近似 */
    function smooth(f) {
      if (f.length < 3) return f;
      var pts = [f[0]], n = 16;
      for (var i = 0; i + 1 < f.length; i++) {
        var p0 = f[Math.max(0, i - 1)], p1 = f[i], p2 = f[i + 1], p3 = f[Math.min(f.length - 1, i + 2)];
        for (var k = 1; k <= n; k++) {
          var t = k / n, t2 = t * t, t3 = t2 * t;
          pts.push([0, 1].map(function (j) {
            return 0.5 * (2 * p1[j] + (p2[j] - p0[j]) * t + (2 * p0[j] - 5 * p1[j] + 4 * p2[j] - p3[j]) * t2 + (3 * p1[j] - p0[j] - 3 * p2[j] + p3[j]) * t3);
          }));
        }
      }
      return pts;
    }
    var OCS = { LWPOLYLINE: 1, POLYLINE: 1, ARC: 1, CIRCLE: 1, TEXT: 1, ATTRIB: 1, INSERT: 1 };
    /* 2. 實體 → 線段、文字（M＝目前的座標轉換；inh＝圖塊內 0 層、BYBLOCK 顏色要繼承的圖層與顏色） */
    function emit(list, M, inh, depth) {
      list.forEach(function (e) {
        var L = gs(e, 8) || '0';
        if (inh && L === '0') L = inh.layer;
        var col = gn(e, 62, null);
        if (col === 0 && inh) col = inh.color;
        if (col == null || col === 256 || col === 0) col = out.layerColors[L];
        if (col != null) col = Math.abs(col);
        var Mo = OCS[e.type] && gn(e, 230, 1) < 0 ? mul(M, MIRX) : M;   // 鏡射過的物件（擠出方向朝下）
        switch (e.type) {
          case 'LINE':
            pushLine(L, M, gn(e, 10, 0), gn(e, 20, 0), gn(e, 11, 0), gn(e, 21, 0), col); addLayer(L); break;
          case 'LWPOLYLINE': {
            var vs = [];
            e.g.forEach(function (g) {
              if (g[0] === 10) vs.push({ x: parseFloat(g[1]), y: 0, b: 0 });
              else if (g[0] === 20 && vs.length) vs[vs.length - 1].y = parseFloat(g[1]);
              else if (g[0] === 42 && vs.length) vs[vs.length - 1].b = parseFloat(g[1]);
            });
            var cl = (gn(e, 70, 0) & 1) === 1;
            pushPts(L, Mo, bulgePts(vs, cl, Mo), false, col); break;
          }
          case 'POLYLINE': {
            var fl = gn(e, 70, 0);
            if (fl & (16 | 64)) break;                       // 3D 網面不處理
            var vv = (e.verts || []).filter(function (x) { return !(gn(x, 70, 0) & 16); })   // 雲形線的控制點不畫
              .map(function (x) { return { x: gn(x, 10, 0), y: gn(x, 20, 0), b: gn(x, 42, 0) }; });
            var M3 = (fl & 8) ? M : Mo;                       // 3D 組合線是世界座標
            pushPts(L, M3, bulgePts(vv, (fl & 1) === 1, M3), false, col); break;
          }
          case 'ARC': case 'CIRCLE': {
            var r = gn(e, 40, 0); if (!(r > 0)) break;
            var a0 = e.type === 'CIRCLE' ? 0 : gn(e, 50, 0), a1 = e.type === 'CIRCLE' ? 360 : gn(e, 51, 0);
            pushPts(L, Mo, arcPts(gn(e, 10, 0), gn(e, 20, 0), r, a0, a1, Mo), false, col); break;
          }
          case 'ELLIPSE': {
            var ex = gn(e, 10, 0), ey = gn(e, 20, 0), mx = gn(e, 11, 0), my = gn(e, 21, 0), ra = gn(e, 40, 1);
            var s0 = gn(e, 41, 0), s1 = gn(e, 42, Math.PI * 2), sgn = gn(e, 230, 1) < 0 ? -1 : 1;
            if (s1 <= s0) s1 += Math.PI * 2;
            var n = Math.max(16, Math.ceil((s1 - s0) / (Math.PI * 2) * 180)), ep = [];
            for (var k = 0; k <= n; k++) {
              var t = s0 + (s1 - s0) * k / n, ct = Math.cos(t), st = Math.sin(t) * ra * sgn;
              ep.push([ex + ct * mx - st * my, ey + ct * my + st * mx]);
            }
            pushPts(L, M, ep, false, col); break;
          }
          case 'SPLINE':
            pushPts(L, M, splinePts(e), (gn(e, 70, 0) & 1) === 1, col); break;
          case 'TEXT': case 'MTEXT': case 'ATTRIB': {
            var raw1 = '', t3 = '';
            e.g.forEach(function (g) { if (g[0] === 1) raw1 = g[1]; else if (g[0] === 3) t3 += g[1]; });
            var h72 = gn(e, 72, 0), v73 = gn(e, 73, 0);
            var useAlign = e.type !== 'MTEXT' && (h72 !== 0 || v73 !== 0) && gs(e, 11) != null;
            var px = useAlign ? gn(e, 11, 0) : gn(e, 10, 0), py = useAlign ? gn(e, 21, 0) : gn(e, 20, 0);
            var rot = gn(e, 50, null);
            if (e.type === 'MTEXT' && rot == null && gs(e, 11) != null) rot = Math.atan2(gn(e, 21, 0), gn(e, 11, 1)) * 180 / Math.PI;
            rot = rot || 0;
            var Mt = e.type === 'MTEXT' ? M : Mo, P = tp(Mt, px, py);
            var dv = tp([Mt[0], Mt[1], Mt[2], Mt[3], 0, 0], Math.cos(rot * Math.PI / 180), Math.sin(rot * Math.PI / 180));
            var rr = Math.atan2(dv[1], dv[0]) * 180 / Math.PI;
            out.texts.push({
              layer: L, x: P[0], y: P[1], h: gn(e, 40, 1) * Math.sqrt(Math.abs(det(Mt))),
              rot: Math.abs(rr) < 1e-9 ? 0 : (rr + 360) % 360,
              text: e.type === 'MTEXT' ? stripMtext(t3 + raw1) : unescapeText(raw1), h72: h72, v73: v73
            });
            addLayer(L); break;
          }
          case 'INSERT': case 'DIMENSION': {
            var b = blocks[gs(e, 2)]; if (!b || depth > 8) break;
            var child = { layer: L, color: col };
            if (e.type === 'DIMENSION') { emit(b.list, M, child, depth + 1); break; }
            var ix = gn(e, 10, 0), iy = gn(e, 20, 0), sx = gn(e, 41, 1), sy = gn(e, 42, 1), ro = gn(e, 50, 0);
            var nc = Math.max(1, gn(e, 70, 1)), nr = Math.max(1, gn(e, 71, 1)), dc = gn(e, 44, 0), dr = gn(e, 45, 0);
            for (var ri = 0; ri < nr; ri++) for (var ci = 0; ci < nc; ci++) {
              var Mi = mul(Mo, mul(trs(ix, iy, ro, 1, 1), mul([1, 0, 0, 1, ci * dc, ri * dr], mul([sx, 0, 0, sy, 0, 0], [1, 0, 0, 1, -b.bx, -b.by]))));
              emit(b.list, Mi, child, depth + 1);
            }
            break;
          }
        }
      });
    }
    emit(group(ents), I, null, 0);
    return out;
  }

  /* ---------- 匯出 ----------
     給內網系統用：AutoCAD R12 格式、只有單純的線段（LINE）與文字（TEXT），不用組合線、圖塊；
     中文用 Big5（與內網輸出的 DXF 相同）。含檔頭範圍，其他軟體開啟時會直接看到圖形。 */
  function esc(s) {
    var r = '';
    s = String(s);
    for (var i = 0; i < s.length; i++) {
      var code = s.charCodeAt(i);
      r += code > 126 ? '\\U+' + ('0000' + code.toString(16).toUpperCase()).slice(-4) : s[i];
    }
    return r;
  }
  function num(v) { var n = Math.round(v * 1e6) / 1e6; return (n === 0 ? 0 : n).toFixed(6).replace(/\.?0+$/, ''); }

  /* Big5 編碼表：瀏覽器只會解 Big5，反過來建一張字→位元組的表 */
  var big5Map = null;
  function big5() {
    if (big5Map) return big5Map;
    big5Map = new Map();
    try {
      var dec = new TextDecoder('big5');
      for (var hi = 0x81; hi <= 0xFE; hi++) {
        var buf = [];
        for (var lo = 0x40; lo <= 0xFE; lo++) if (lo <= 0x7E || lo >= 0xA1) buf.push(hi, lo);
        var s = dec.decode(new Uint8Array(buf));
        // 每個雙位元組對到一個字（Big5 範圍內都是 BMP 單字元或替代字元）
        for (var k = 0, j = 0; k < buf.length && j < s.length; k += 2, j++) {
          var ch = s[j];
          if (ch === '�') continue;
          if (!big5Map.has(ch)) big5Map.set(ch, [buf[k], buf[k + 1]]);
        }
      }
    } catch (e) { /* 沒有 Big5 解碼器時全部用 \U+ */ }
    return big5Map;
  }
  function encodeBig5(str) {
    var m = big5(), out = [];
    for (var i = 0; i < str.length; i++) {
      var c = str.charCodeAt(i);
      if (c < 128) { out.push(c); continue; }
      var b = m.get(str[i]);
      if (b) out.push(b[0], b[1]);
      else { var e = '\\U+' + ('0000' + c.toString(16).toUpperCase()).slice(-4); for (var k = 0; k < e.length; k++) out.push(e.charCodeAt(k)); }
    }
    return new Uint8Array(out);
  }

  function Writer() { this.ents = []; this.layerList = []; this.layerSet = {}; this.ext = [Infinity, Infinity, -Infinity, -Infinity]; }
  Writer.prototype.useLayer = function (l) { l = String(l || '0'); if (!this.layerSet[l]) { this.layerSet[l] = 1; this.layerList.push(l); } return l; };
  Writer.prototype.grow = function (x, y) { var e = this.ext; if (x < e[0]) e[0] = x; if (y < e[1]) e[1] = y; if (x > e[2]) e[2] = x; if (y > e[3]) e[3] = y; };
  Writer.prototype.line = function (layer, x1, y1, x2, y2, color) {
    if (!isFinite(x1 + y1 + x2 + y2)) return this;
    var g = ['0', 'LINE', '8', this.useLayer(layer)];
    if (color) g.push('62', String(color));
    g.push('10', num(x1), '20', num(y1), '30', '0', '11', num(x2), '21', num(y2), '31', '0');
    this.ents.push(g); this.grow(x1, y1); this.grow(x2, y2);
    return this;
  };
  /* 多邊形一律拆成單純線段（內網系統對組合線支援有限） */
  Writer.prototype.poly = function (layer, pts, closed, color) {
    for (var i = 0; i + 1 < pts.length; i++) this.line(layer, pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1], color);
    if (closed && pts.length > 2) this.line(layer, pts[pts.length - 1][0], pts[pts.length - 1][1], pts[0][0], pts[0][1], color);
    return this;
  };
  Writer.prototype.text = function (layer, x, y, h, text, opt) {
    opt = opt || {};
    // 單行文字（TEXT）不能有換行：多行拆成上下排列的幾個文字
    var rows = String(text).replace(/\r/g, '').split('\n');
    if (rows.length > 1) {
      var a = (opt.rot || 0) * Math.PI / 180, n = rows.length, self = this;
      rows.forEach(function (r, i) {
        var off = (opt.center ? i - (n - 1) / 2 : i) * h * 1.4;
        self.text(layer, x + Math.sin(a) * off, y - Math.cos(a) * off, h, r, opt);
      });
      return this;
    }
    var g = ['0', 'TEXT', '8', this.useLayer(layer)];
    if (opt.color) g.push('62', String(opt.color));
    g.push('10', num(x), '20', num(y), '30', '0', '40', num(h), '1', { text: String(text) });
    if (opt.rot) g.push('50', num(opt.rot));
    if (opt.center) g.push('72', '4', '11', num(x), '21', num(y), '31', '0');   // 中心對齊（與內網輸出相同）
    this.ents.push(g); this.grow(x, y);
    return this;
  };
  Writer.prototype.lines = function (uni) {
    var e = this.ext; if (!isFinite(e[0])) e = [0, 0, 1, 1];
    var w = Math.max(e[2] - e[0], 1e-6), h = Math.max(e[3] - e[1], 1e-6), cx = (e[0] + e[2]) / 2, cy = (e[1] + e[3]) / 2;
    var L = ['0', 'SECTION', '2', 'HEADER',
      '9', '$ACADVER', '1', 'AC1009',
      '9', '$DWGCODEPAGE', '3', 'ANSI_950',
      '9', '$INSBASE', '10', '0', '20', '0', '30', '0',
      '9', '$EXTMIN', '10', num(e[0]), '20', num(e[1]), '30', '0',
      '9', '$EXTMAX', '10', num(e[2]), '20', num(e[3]), '30', '0',
      '9', '$LIMMIN', '10', num(e[0]), '20', num(e[1]),
      '9', '$LIMMAX', '10', num(e[2]), '20', num(e[3]),
      '0', 'ENDSEC',
      '0', 'SECTION', '2', 'TABLES',
      '0', 'TABLE', '2', 'VPORT', '70', '1',
      '0', 'VPORT', '2', '*ACTIVE', '70', '0', '10', '0', '20', '0', '11', '1', '21', '1', '12', num(cx), '22', num(cy),
      '13', '0', '23', '0', '14', '1', '24', '1', '15', '0', '25', '0', '16', '0', '26', '0', '36', '1', '17', '0', '27', '0', '37', '0',
      '40', num(Math.max(h, w / 1.5) * 1.1), '41', '1.5', '42', '50', '43', '0', '44', '0', '50', '0', '51', '0',
      '71', '0', '72', '100', '73', '1', '74', '3', '75', '0', '76', '0', '77', '0', '78', '0',
      '0', 'ENDTAB',
      '0', 'TABLE', '2', 'LTYPE', '70', '1',
      '0', 'LTYPE', '2', 'CONTINUOUS', '70', '0', '3', 'Solid line', '72', '65', '73', '0', '40', '0',
      '0', 'ENDTAB',
      '0', 'TABLE', '2', 'LAYER', '70', String(this.layerList.length + 1)];
    var ls = this.layerSet['0'] ? this.layerList : ['0'].concat(this.layerList);
    ls.forEach(function (l) { L.push('0', 'LAYER', '2', { text: l }, '70', '0', '62', '7', '6', 'CONTINUOUS'); });
    L.push('0', 'ENDTAB',
      '0', 'TABLE', '2', 'STYLE', '70', '1',
      '0', 'STYLE', '2', 'STANDARD', '70', '0', '40', '0', '41', '1', '50', '0', '71', '0', '42', '2.5', '3', 'txt', '4', '',
      '0', 'ENDTAB',
      '0', 'ENDSEC',
      '0', 'SECTION', '2', 'BLOCKS', '0', 'ENDSEC',
      '0', 'SECTION', '2', 'ENTITIES');
    this.ents.forEach(function (g) { for (var i = 0; i < g.length; i++) L.push(g[i]); });
    L.push('0', 'ENDSEC', '0', 'EOF');
    return L.map(function (x) { return typeof x === 'object' ? (uni ? esc(x.text) : x.text) : x; });
  };
  /* 文字版（中文以 \U+ 表示，給測試或預覽用） */
  Writer.prototype.toString = function () { return this.lines(true).join('\r\n') + '\r\n'; };
  /* 實際存檔用：Big5 位元組 */
  Writer.prototype.toBytes = function () { return encodeBig5(this.lines(false).join('\r\n') + '\r\n'); };

  /* AutoCAD 色號 → RGB（常用色；其他色號以色相近似） */
  var ACI = { 1: '#ff0000', 2: '#ffff00', 3: '#00ff00', 4: '#00ffff', 5: '#0000ff', 6: '#ff00ff', 7: '#000000', 8: '#808080', 9: '#c0c0c0', 250: '#333333', 251: '#505050', 252: '#696969', 253: '#828282', 254: '#bebebe', 255: '#ffffff' };
  var ACI_NAME = { 1: '紅', 2: '黃', 3: '綠', 4: '青', 5: '藍', 6: '洋紅', 7: '黑/白', 8: '深灰', 9: '淺灰' };
  function aciHex(c) {
    if (c == null) return null;
    if (ACI[c]) return ACI[c];
    if (c >= 10 && c <= 249) {
      var hue = Math.floor((c - 10) / 10) * 15, lv = [1, 0.75, 0.6, 0.45, 0.3][Math.floor((c % 10) / 2)] || 0.6;
      var f = function (n) { var k = (n + hue / 30) % 12; return Math.round(255 * lv * (1 - Math.max(Math.min(k - 3, 9 - k, 1), -1)) * 0.5 + 255 * lv * 0.5); };
      return '#' + [f(0), f(8), f(4)].map(function (x) { return ('0' + Math.max(0, Math.min(255, x)).toString(16)).slice(-2); }).join('');
    }
    return '#000000';
  }
  function aciName(c) { return c == null ? '' : (ACI_NAME[c] || '色號' + c); }

  global.DXF = { aciHex: aciHex, aciName: aciName, decodeBytes: decodeBytes, parse: parse, Writer: Writer, esc: esc, encodeBig5: encodeBig5 };
})(typeof window !== 'undefined' ? window : globalThis);
