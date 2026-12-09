/**
 * @OnlyCurrentDoc
 * ↑ 授权范围只限这一张表:部署时 Google 只会请求「查看和管理这一份表格」,
 *   而不是「你所有的 Google 表格」。网页应用设成「任何人可访问、以我的身份执行」也碰不到你别的文件。
 */
/* 80分牌谱收集表 —— 接收测试版上传的牌谱(80fen-record-2),一局一行写进这张 Google 表格。
 * 部署步骤、字段说明见同目录 README.md。
 *
 * 网页端(80fen-test.html 的 flushUploads)一次 POST 最多 8 局,body 是 JSON 数组,Content-Type text/plain
 * (简单请求,不发预检)。这里回 {ok, saved:[id], dup:[id], bad:[{id,why}]}:
 *   saved / dup 网页端标成已上传;bad 里 why 不是 'rate' 的也标掉(不再重传),'rate' 的下次再试。
 * 同一个 id 只收一次(网页端传失败会重传)。
 * 例外:出牌标记(v0.7.48 起,牌谱里的 flags)。玩家打完一局再去「对局记录」里标某一手有问题,网页端会把整份牌谱再传一次;
 * 这时 id 已经在表里、又带着 flags,就把那一行的 JSON 和「标记」列换成新的(只认同一个匿名编号),回在 upd:[id] 里。
 *
 * 可选:项目设置 → 脚本属性 加 READ_KEY = 一串随机字符,之后
 *   GET …/exec?key=<READ_KEY>[&from=行号]   以一行一局(JSONL)下载全部牌谱(给 AI 线跑脚本用)。
 * 没设 READ_KEY 时 GET 只回 ok,不给数据。 */

const SHEET_NAME = '牌谱';
const HEAD = ['收到时间', 'id', '玩家', '昵称', '版本', '打完时间', '用时(秒)', '局号', '人坐', '庄家',
              '主', '闲家得分', '重打', '残局', '托管墩数', '悔牌次数', '真人出牌手数', 'JSON', '标记'];
const J_COL = HEAD.indexOf('JSON');    // 从 0 数
const MAX_BODY = 400000;               // 一次请求的上限(8 局 × 约 5KB 绰绰有余)
const MAX_REC = 45000;                 // 单元格上限 50000 字符
const MAX_PER_HOUR = 120;              // 每个匿名玩家每小时最多收多少局,防刷
const MAX_ALL_HOUR = 2000;             // 全部玩家加起来每小时最多收多少局 —— 匿名编号是网页自报的,
                                       // 换编号就能绕过上一条,这条兜底防有人灌满表格

function doPost(e) {
  const body = (e && e.postData && e.postData.contents) || '';
  if (!body || body.length > MAX_BODY) return out_({ ok: false, err: 'size' });
  let recs;
  try { recs = JSON.parse(body); } catch (x) { return out_({ ok: false, err: 'json' }); }
  if (!Array.isArray(recs)) recs = [recs];
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const sh = sheet_();
    const cache = CacheService.getScriptCache();
    const saved = [], dup = [], bad = [], upd = [], rows = [];
    for (const r of recs.slice(0, 20)) {
      const why = check_(r);
      if (why) { bad.push({ id: r && typeof r.id === 'string' ? r.id : null, why }); continue; }
      if (rows.some(x => x[1] === r.id)) { dup.push(r.id); continue; }
      const json = JSON.stringify(r);
      if (json.length > MAX_REC) { bad.push({ id: r.id, why: 'big' }); continue; }
      const at = find_(sh, r.id);
      if (at) {
        // 已经收过:带 flags(出牌标记改过)就覆盖这一行的牌谱和标记,否则照旧算重复。只认同一个匿名编号
        if (Array.isArray(r.flags) && sh.getRange(at, 3).getValue() === r.pid) {
          sh.getRange(at, J_COL + 1, 1, 2).setValues([[json, flags_(r)]]);
          upd.push(r.id);
        } else dup.push(r.id);
        continue;
      }
      const k = 'n:' + r.pid, n = +(cache.get(k) || 0), all = +(cache.get('n:*') || 0);
      if (n >= MAX_PER_HOUR || all >= MAX_ALL_HOUR) { bad.push({ id: r.id, why: 'rate' }); continue; }
      cache.put(k, String(n + 1), 3600);
      cache.put('n:*', String(all + 1), 3600);
      const humanPlays = r.tricks.reduce((a, t) =>
        a + t.plays.filter(p => p.seat === r.human && (!p.by || p.by === 'h')).length, 0);
      rows.push([new Date(), r.id, r.pid, txt_(r.nick), txt_(r.version), txt_(r.t), num_(r.dur),
                 txt_(r.no), num_(r.human), num_(r.declSeat), trump_(r.trump), num_(r.defPoints),
                 r.replay ? '是' : '', r.partial ? `${txt_(r.stage)} · ${num_(r.tricksDone)} 墩` : '', num_(r.autoTricks), num_(r.undos), humanPlays, json,
                 flags_(r)]);
      saved.push(r.id);
    }
    if (rows.length) sh.getRange(sh.getLastRow() + 1, 1, rows.length, HEAD.length).setValues(rows);
    return out_({ ok: true, saved, dup, bad, upd });
  } finally {
    lock.releaseLock();
  }
}

function doGet(e) {
  const key = PropertiesService.getScriptProperties().getProperty('READ_KEY');
  const p = (e && e.parameter) || {};
  if (!key || p.key !== key) return ContentService.createTextOutput('ok');
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  let sh;
  try { sh = sheet_(); } finally { lock.releaseLock(); }   // sheet_ 可能要挪旧表,别和上传同时写
  const last = sh.getLastRow();
  const from = Math.max(2, +p.from || 2);
  if (last < from) return ContentService.createTextOutput('');
  // 按内容找牌谱那一格,不按列号:列的位置变过一次(加了「残局」),不能再让下载跟着列号出错
  const vals = sh.getRange(from, 1, last - from + 1, sh.getLastColumn()).getValues();
  const json = vals.map(row => row.find(v => typeof v === 'string' && v.startsWith('{"fmt"')) || '').filter(Boolean);
  return ContentService.createTextOutput(json.join('\n') + (json.length ? '\n' : ''));
}

// ---------- 校验:只挡格式明显不对的;合不合规则由 AI 线的 test/records-check.js 逐手重放 ----------
const CARD = /^(?:[SHDC](?:[2-9]|1[0-4])|X1[56])$/;
function check_(r) {
  if (!r || typeof r !== 'object') return 'type';
  if (r.fmt !== '80fen-record-2') return 'fmt';
  if (!str_(r.id, 64) || !str_(r.pid, 64)) return 'id';
  if (r.nick != null && !str_(r.nick, 20)) return 'nick';
  const cards = a => Array.isArray(a) && a.every(c => typeof c === 'string' && CARD.test(c));
  // 残局(partial):开打之前离开的没有 initialHands / buried,tricks 只有已经收掉的墩
  const part = r.partial === true;
  if (!(part && r.initialHands == null)) {
    if (!Array.isArray(r.initialHands) || r.initialHands.length !== 4 || !r.initialHands.every(cards)) return 'hands';
    if (r.initialHands.reduce((a, h) => a + h.length, 0) !== 100) return 'hands';
    if (!cards(r.buried) || r.buried.length !== 8) return 'buried';
  }
  if (!Array.isArray(r.tricks) || r.tricks.length > 30) return 'tricks';
  if (part && r.initialHands == null && r.tricks.length) return 'tricks';
  let n = 0;
  for (const t of r.tricks) {
    if (!t || !Array.isArray(t.plays) || t.plays.length !== 4) return 'tricks';
    for (const p of t.plays) {
      if (!p || !(p.seat >= 0 && p.seat <= 3) || !cards(p.cards)) return 'tricks';
      n += p.cards.length;
    }
  }
  if (part ? n >= 100 : n !== 100) return 'tricks';
  if (r.coachFlags != null && (!Array.isArray(r.coachFlags) || r.coachFlags.length > 100)) return 'flags';
  // 扣底标记(v0.8.6):{note?},一局一条
  if (r.buryFlag != null && (typeof r.buryFlag !== 'object' || Array.isArray(r.buryFlag) ||
      (r.buryFlag.note != null && (typeof r.buryFlag.note !== 'string' || r.buryFlag.note.length > 200)))) return 'flags';
  // 出牌标记:[{t 第几墩(从 0 数), seat, note?}]
  if (r.flags != null) {
    if (!Array.isArray(r.flags) || r.flags.length > 100) return 'flags';
    for (const f of r.flags)
      if (!f || !(Number.isInteger(f.t) && f.t >= 0 && f.t < r.tricks.length) || !(f.seat >= 0 && f.seat <= 3) ||
          (f.note != null && (typeof f.note !== 'string' || f.note.length > 200))) return 'flags';
  }
  return '';
}

function sheet_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName(SHEET_NAME);
  if (!sh) {
    sh = ss.insertSheet(SHEET_NAME);
    sh.appendRow(HEAD);
    sh.setFrozenRows(1);
  } else if (sh.getRange(1, 1, 1, HEAD.length).getValues()[0].join('|') !== HEAD.join('|')) {
    migrate_(sh);
  }
  return sh;
}
/* 表头和脚本对不上 = 旧版脚本建的表。出过两种:
 *   · 最早一版没有「残局」列,牌谱 JSON 在第 17 列(从 0 数 16):在「重打」后面补一个空的「残局」格;
 *   · v0.7.48 之前没有最后的「标记」列:JSON 位置不变,后面补一个空格。
 * 逐行挪,再换上新表头。 */
function migrate_(sh) {
  const last = sh.getLastRow();
  if (last >= 2) {
    const width = Math.max(sh.getLastColumn(), HEAD.length);
    const rows = sh.getRange(2, 1, last - 1, width).getValues().map(row => {
      const j = row.findIndex(v => typeof v === 'string' && v.startsWith('{"fmt"'));
      if (j === J_COL - 1) row = row.slice(0, 13).concat([''], row.slice(13, j + 1));   // 最早的排法:第 14 列起右移一格
      row = row.slice(0, HEAD.length);
      while (row.length < HEAD.length) row.push('');
      return row;
    });
    sh.getRange(2, 1, rows.length, HEAD.length).setValues(rows);
    if (width > HEAD.length) sh.getRange(2, HEAD.length + 1, rows.length, width - HEAD.length).clearContent();
  }
  sh.getRange(1, 1, 1, HEAD.length).setValues([HEAD]);
}
// 这个 id 在第几行(没有 = 0)
function find_(sh, id) {
  const last = sh.getLastRow();
  if (last < 2) return 0;
  const c = sh.getRange(2, 2, last - 1, 1).createTextFinder(id).matchEntireCell(true).findNext();
  return c ? c.getRow() : 0;
}
// 「标记」列:给人看的摘要,如「2 手:第 3 墩 东「应该毙」;第 7 墩 南 / 扣底「不该埋 K」 / 教练 1 条:第 4 墩「…」」
// 出牌标记在 flags,教练消息标记(v0.7.52)在 coachFlags,扣底标记(v0.8.6)在 buryFlag
function flags_(r) {
  const SEAT = ['南', '东', '北', '西'], parts = [];
  const fl = Array.isArray(r.flags) ? r.flags : [], cf = Array.isArray(r.coachFlags) ? r.coachFlags : [];
  if (fl.length) parts.push(fl.length + ' 手:' + fl.map(f => `第 ${f.t + 1} 墩 ${SEAT[f.seat] || ''}${f.note ? '「' + f.note + '」' : ''}`).join(';'));
  if (r.buryFlag && typeof r.buryFlag === 'object') parts.push('扣底' + (r.buryFlag.note ? '「' + r.buryFlag.note + '」' : ''));
  if (cf.length) parts.push('教练 ' + cf.length + ' 条:' + cf.map(f => `${f.t == null ? '复盘' : '第 ' + (f.t + 1) + ' 墩'}${f.note ? '「' + f.note + '」' : ''}`).join(';'));
  return txt_(parts.join(' / '), 500);
}
function out_(o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); }
function str_(s, max) { return typeof s === 'string' && s.length > 0 && s.length <= max; }
function num_(x) { return typeof x === 'number' && isFinite(x) ? x : ''; }
// 玩家填的文字以 = + - @ 开头会被表格当成公式,前面垫一个 '
function txt_(s, max) { s = s == null ? '' : String(s).slice(0, max || 100); return /^[=+\-@]/.test(s) ? "'" + s : s; }
function trump_(t) {
  if (!t) return '';
  const SYM = { S: '♠', H: '♥', D: '♦', C: '♣' };
  const R = { 11: 'J', 12: 'Q', 13: 'K', 14: 'A' };
  return (t.suit ? SYM[t.suit] || '' : '无主') + ' 打' + (R[t.rank] || t.rank);
}
