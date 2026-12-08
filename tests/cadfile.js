// node tests/cadfile.js — 讀 AutoCAD 存的 DXF（有檔頭、圖層表）；組合線、圖塊（巢狀、旋轉、縮放、陣列）、鏡射、雲形線、
//                         橢圓、標註都拆成單純線段；匯出的 DXF 只有線段與文字（R12、Big5）
// samples/cad_blocks.dxf 由 ezdxf 產生，參考總長 473.33 m（ezdxf 自己分解的結果）
const path = require('path'), fs = require('fs');
const S = path.join(__dirname, '..', 'samples');
(async () => {
  const b = await require('./launch')();
  const pg = await b.newPage({ viewport: { width: 1600, height: 950 }, acceptDownloads: true });
  const errs = []; pg.on('pageerror', e => errs.push(e.message));
  pg.on('dialog', d => d.accept());
  const check = (n, c) => { console.log((c ? 'PASS ' : 'FAIL ') + n); if (!c) errs.push(n); };
  await pg.goto('file://' + path.join(__dirname, '..', 'app', 'index.html'));
  const imp = async f => {
    await pg.evaluate(() => { window.__n = App.cad ? App.cad.name : ''; });
    const [fc] = await Promise.all([pg.waitForEvent('filechooser'), pg.click('#btnImport')]);
    await fc.setFiles(f);
    await pg.waitForFunction(() => App.cad && App.cad.name !== window.__n, null, { timeout: 30000 });
  };

  // 1. AutoCAD 2010 存的檔（以前整張讀不到）
  await imp(path.join(S, '486f.dxf'));
  const r1 = await pg.evaluate(() => ({ lines: App.cad.lines.length, texts: App.cad.texts.length }));
  check('AutoCAD 存的 DXF（有圖層表）讀得到圖形（重複線只留一條）' + JSON.stringify(r1), r1.lines >= 120 && r1.texts >= 10);

  // 2. 組合線、圖塊…全部拆成線段
  await imp(path.join(S, 'cad_blocks.dxf'));
  const r2 = await pg.evaluate(() => {
    const by = {}; let tot = 0, xmax = -Infinity;
    App.cad.lines.forEach(l => { const n = Math.hypot(l.x2 - l.x1, l.y2 - l.y1); tot += n; by[l.layer] = (by[l.layer] || 0) + n; if (l.layer === 'LIN') xmax = Math.max(xmax, l.x1, l.x2); });
    return { tot, by, xmax, texts: App.cad.texts.map(t => t.text) };
  });
  console.log('  ' + JSON.stringify(r2));
  check('總長與 ezdxf 分解結果相符（差 < 1.5 m，只有雲形線近似）', Math.abs(r2.tot - 473.33) < 1.5);
  check('圖塊內 0 層的線繼承圖塊的圖層（REF_LINE0 含 1 個巢狀圖塊＋陣列 6 個）', Math.abs(r2.by.REF_LINE0 - 162.52) < 0.05);
  check('鏡射物件位置正確（最右 216120）', Math.abs(r2.xmax - 216120) < 0.001);
  check('圖塊屬性、標註、多行文字都讀到', ['甲', '20', '641'].every(t => r2.texts.includes(t)) && r2.texts.some(t => /現況\n說明/.test(t)));

  // 帶弧形段的組合線：成面面積含弓形修正（700 + 50(π/2−1) = 728.54）
  const area = await pg.evaluate(() => {
    const m = App.P.elements.find(e => e.type === 'map'); m.cx = 216015; m.cy = 2703712; m.scale = 500;
    App.P.activeOv = 'case'; App.P.features = [];
    App.api.addFaceAt(m, [216010, 2703712]);
    return App.P.features[0] && Render.featureArea(App.P.features[0], 2);
  });
  check('組合線的弧形段面積正確 (' + area + ')', area === '728.54');

  // 3. 另存為單純線段 DXF
  await pg.evaluate(() => { const c = HTMLAnchorElement.prototype.click; HTMLAnchorElement.prototype.click = function () { window.__dlName = this.download; return c.call(this); }; });
  const [dl] = await Promise.all([pg.waitForEvent('download'), pg.evaluate(() => document.querySelector('[data-cmd=exportPlain]').click())]);
  const dlName = await pg.evaluate(() => window.__dlName);
  const fp = await dl.path(), buf = fs.readFileSync(fp), txt = buf.toString('latin1');
  const kinds = [...new Set((txt.match(/\r\n0\r\n([A-Z_0-9]+)\r\n/g) || []).map(s => s.trim().split(/\s+/)[1]))];
  check('匯出檔名 ' + dlName, dlName === 'cad_blocks_線段.dxf');
  check('匯出只有線段與文字（無組合線、圖塊）' + JSON.stringify(kinds), !/POLYLINE|INSERT|ARC|CIRCLE|SPLINE|ELLIPSE|BLOCK\r\n/.test(txt) && /AC1009/.test(txt) && /ANSI_950/.test(txt));
  const back = await pg.evaluate(bytes => {
    const d = DXF.parse(DXF.decodeBytes(new Uint8Array(bytes)));
    return { lines: d.lines.length, texts: d.texts.map(t => t.text), cad: App.cad.lines.length, cadT: App.cad.texts.length };
  }, [...buf]);
  check('匯出再讀回：線段數量不變、多行文字拆成單行、中文正確（Big5）' + JSON.stringify(back.texts), back.lines === back.cad && back.texts.length === back.cadT + 1 && ['甲', '641', '現況', '說明'].every(t => back.texts.includes(t)));

  // 4. 裁切 DXF 也是 Big5 位元組、單純線段
  const cr = await pg.evaluate(() => {
    const m = App.P.elements.find(e => e.type === 'map');
    const u = Printer.croppedDXF(App.P, App.cad, m, true), s = new TextDecoder('latin1').decode(u);
    return { bytes: u instanceof Uint8Array, poly: /POLYLINE/.test(s), lines: DXF.parse(DXF.decodeBytes(u)).lines.length };
  });
  check('裁切 DXF：Big5、無組合線 ' + JSON.stringify(cr), cr.bytes && !cr.poly && cr.lines > 10);

  console.log(errs.length ? 'errors: ' + errs.join(' | ') : 'errors: none');
  await b.close(); process.exit(errs.length ? 1 : 0);
})();
