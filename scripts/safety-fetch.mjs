// 회수·폐기(CCBAI01) / 행정처분(CCBAO01) 수집 → public/<src>-data.json 갱신.
//
//   node scripts/safety-fetch.mjs                # 두 소스 모두
//   node scripts/safety-fetch.mjs --source=admin # 하나만
//
// 설계 원칙(GMP 파이프라인에서 데인 것들):
//  1) 부분 반영 금지 — 상세 한 건이라도 못 받으면 그 소스는 통째로 건너뛴다.
//     (반쪽 데이터를 커밋하면 그 건은 이후 'known' 이 돼서 영영 재수집되지 않는다)
//  2) 누적 보존 — 목록에서 내려간 건은 지우지 않고 delisted 표시만 한다.
//     행정처분은 공개종료가 4개월 남짓이라 안 하면 금방 사라진다.
//  3) 실패는 조용히 넘어가지 않는다 — exit 1 로 알린다.
//
// 상세 응답은 %TEMP%\nedrug-safety-cache 에 캐시해서 중단/재시도 시 이어받는다.
import fs from "fs";
import os from "os";
import path from "path";
import {
  ROOT, SOURCES, fetchRetry, listUrl, itemUrl, parseList, parseDetail, parseTotal,
} from "./safety-common.mjs";

// 종료코드를 갈라 놓는다: 1 = 식약처 접속 실패(자연 치유되니 조용히 재시도),
// 2 = 표 구조/양식 변경 의심(사람이 봐야 한다 → 워크플로우를 빨간불로 실패시켜 알림이 가게).
// 과거 이 프로젝트가 "실패를 삼키고 초록으로 끝나는" 경로 때문에 두 번 데였다.
const STRUCT = 2;

const CACHE = path.join(os.tmpdir(), "nedrug-safety-cache");
const CONC = Number(process.env.CONC || 4);
const NO_CACHE = process.env.NO_CACHE === "1";

const arg = process.argv.find(a => a.startsWith("--source="));
const wanted = arg ? arg.split("=")[1].split(",") : Object.keys(SOURCES);

const today = () => new Date().toISOString().slice(0, 10);

// 목록 필드가 바뀌면(처분사항 정정 등) 상세를 다시 받는다.
const listSig = (src, r) =>
  src.id === "recall"
    ? [r.entpName, r.reason, r.makeNo, r.recallDate, r.openEndDate].join("|")
    : [r.entpName, r.itemName, r.dispsName, r.dispsDate, r.openEndDate].join("|");

// 식약처가 이미 공개한 건을 고치는 경우(처분내용 정정 등)를 잡으려고, 매 회차 이미 받은 상세 중
// 가장 오래 전에 확인한 건부터 RECHECK 건씩 다시 받아 비교한다(행정처분 ~500건 → 약 하루 반에 한 바퀴).
const RECHECK = Number(process.env.RECHECK ?? 30);

// 바뀌기 직전 판을 history 에 남긴다 — 정정·삭제돼도 이전 공개 내용은 지우지 않는다.
const LIST_FIELDS = {
  recall: ["itemName", "entpName", "reason", "makeNo", "recallDate", "openEndDate"],
  admin: ["entpName", "itemName", "dispsName", "dispsDate", "openEndDate"],
};
const snapshot = (src, p, stamp) => ({
  until: stamp,
  ...Object.fromEntries(LIST_FIELDS[src.id].map(k => [k, p[k]])),
  ...(p.detail && !p.detail.unavailable ? { detail: p.detail } : {}),
});
const usable = d => d && !d.unavailable;
// 비교에서 뺄 칸: 회수폐기 「담당자」는 식약처가 이름·전화를 마스킹 형식으로 바꾸면서 거의 전 건이 달라졌다
// (2026-12-16 전수 재확인 982건 중 916건) — 내용 정정이 아니므로 수정 이력으로 치지 않는다.
const cmpDetail = d => JSON.stringify({ ...d, manager: undefined, office: undefined });

async function getDetail(src, key, force = false) {
  const dir = path.join(CACHE, src.id);
  const file = path.join(dir, `${key}.json`);
  // force: 목록 정정·주기 재확인 — 캐시에 남은 옛 상세를 읽으면 정정분을 영영 못 잡는다.
  if (!NO_CACHE && !force && fs.existsSync(file)) {
    try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { /* 캐시 깨짐 → 다시 받는다 */ }
  }
  const html = await fetchRetry(itemUrl(src, key));
  let detail;
  try {
    detail = parseDetail(html, src);
  } catch (e) {
    // 식약처가 상세를 못 주는 건은 수집 실패가 아니라 데이터 결함이다.
    // 목록 정보만으로 계속 가되, 표시해 두고 매 회차 다시 시도한다(캐시하지 않는다).
    if (e.message === "DETAIL_UNAVAILABLE") return { unavailable: true };
    throw new Error(`${e.message} (key=${key})`);
  }
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, JSON.stringify(detail));
  return detail;
}

async function pool(items, worker, conc = CONC) {
  const out = new Array(items.length);
  let i = 0, active = 0, done = 0, failed = null;
  return await new Promise(resolve => {
    const next = () => {
      if (failed) { if (active === 0) resolve({ out, failed }); return; }
      if (done === items.length) return resolve({ out, failed: null });
      while (active < conc && i < items.length) {
        const idx = i++;
        active++;
        worker(items[idx], idx)
          .then(v => { out[idx] = v; })
          .catch(e => { failed = failed || e; })
          .finally(() => { active--; done++; next(); });
      }
    };
    next();
  });
}

async function run(src) {
  const dataPath = path.join(ROOT, "public", src.dataFile);
  let prev = [];
  if (fs.existsSync(dataPath)) {
    try { prev = JSON.parse(fs.readFileSync(dataPath, "utf8")); }
    catch (e) { console.error(`DATA_READ_ERROR ${src.dataFile}: ${e.message}`); return STRUCT; }
  }
  const prevByKey = new Map(prev.map(r => [r.key, r]));

  const html = await fetchRetry(listUrl(src));
  const list = parseList(html, src);
  const total = parseTotal(html);
  if (list.length === 0) { console.error(`${src.id}: LIST_EMPTY — 파싱 0건, 표 구조 변경 의심`); return STRUCT; }
  if (total != null && total !== list.length) {
    // 페이지 상단 "총 N건"과 실제 행 수가 다르면 limit 이 모자란 것 → 통째로 중단
    console.error(`${src.id}: LIST_INCOMPLETE 총 ${total}건인데 ${list.length}행만 파싱됨`);
    return STRUCT;
  }

  // 화장품 건 표시 — 식약처 「품목구분=화장품」 목록에 있는 키. 알림 메일에서 제외하는 데 쓴다.
  // 회수·폐기는 목록·상세 어디에도 품목구분 칸이 없어서 이 목록이 유일한 근거다.
  const cosHtml = await fetchRetry(listUrl(src, 3000, "C"));
  const cosList = parseList(cosHtml, src);
  const cosTotal = parseTotal(cosHtml);
  if (cosTotal != null && cosTotal !== cosList.length) {
    console.error(`${src.id}: COSMETIC_LIST_INCOMPLETE 총 ${cosTotal}건인데 ${cosList.length}행만 파싱됨`);
    return STRUCT;
  }
  const cosKeys = new Set(cosList.map(r => r.key));

  const need = list.filter(r => {
    const p = prevByKey.get(r.key);
    return !p || !p.detail || p.detail.unavailable || p.listSig !== listSig(src, r);
  });
  const needKeys = new Set(need.map(r => r.key));
  // 주기 재확인 대상: 목록은 그대로인 건 중 마지막 확인이 가장 오래된 순.
  const recheck = list
    .filter(r => !needKeys.has(r.key) && usable(prevByKey.get(r.key)?.detail))
    .sort((a, b) => {
      const ca = prevByKey.get(a.key).checkedAt || "", cb = prevByKey.get(b.key).checkedAt || "";
      return ca.localeCompare(cb) || String(a.key).localeCompare(String(b.key));
    })
    .slice(0, RECHECK);
  console.log(`${src.id}: TOTAL=${list.length} KNOWN=${prev.length} FETCH_DETAIL=${need.length} RECHECK=${recheck.length} COSMETIC=${cosKeys.size}`);

  const { failed } = await pool(need, async r => {
    const p = prevByKey.get(r.key);
    r.detail = await getDetail(src, r.key, Boolean(p && p.listSig !== listSig(src, r)));
    r.checked = true;
  });
  if (failed) {
    // 이번 회차 통째로 포기. 이미 받은 건은 캐시에 남아 다음 회차에서 이어받는다.
    console.error(`${src.id}: DETAIL_FETCH_FAILED — ${failed.message} (이번 회차 반영 안 함)`);
    return /DETAIL_TABLE_NOT_FOUND/.test(failed.message) ? STRUCT : 1;
  }
  // 재확인은 실패해도 회차를 막지 않는다(그 건은 옛 상세 유지, 다음 회차에 다시 앞순서로 옴).
  let recheckFail = 0;
  await pool(recheck, async r => {
    try {
      const d = await getDetail(src, r.key, true);
      if (usable(d)) { r.detail = d; r.checked = true; }
    } catch { recheckFail++; }
  });

  const stamp = today();
  const nowKeys = new Set(list.map(r => r.key));
  const merged = [];
  let added = 0, changed = 0;

  let detailEdited = 0;
  for (const r of list) {
    const p = prevByKey.get(r.key);
    const { checked, ...row } = r;
    const rec = {
      ...row,
      listSig: listSig(src, r),
      cosmetic: cosKeys.has(r.key),
      // 새로 받은 상세가 '제공 안 함'이면 예전에 받아 둔 상세를 버리지 않는다.
      detail: usable(r.detail) ? r.detail : usable(p?.detail) ? p.detail : r.detail || p?.detail,
      firstSeen: p?.firstSeen || stamp,
      delisted: false,
    };
    if (p?.history) rec.history = p.history;
    const checkedAt = checked ? stamp : p?.checkedAt;
    if (checkedAt) rec.checkedAt = checkedAt;
    if (!p) added++;
    else {
      const listEdited = p.listSig !== rec.listSig;
      const detailChanged = usable(p.detail) && usable(rec.detail) &&
        cmpDetail(p.detail) !== cmpDetail(rec.detail);
      if (listEdited || detailChanged) {
        rec.history = [...(p.history || []), snapshot(src, p, stamp)];
        rec.updatedAt = stamp;
        if (listEdited) changed++; else detailEdited++;
      } else if (p.updatedAt) rec.updatedAt = p.updatedAt;
    }
    merged.push(rec);
  }
  // 목록에서 내려간 건 — 지우지 않는다.
  let delisted = 0;
  for (const p of prev) {
    if (nowKeys.has(p.key)) continue;
    merged.push({ ...p, delisted: true, delistedAt: p.delistedAt || stamp });
    delisted++;
  }

  merged.sort((a, b) => String(b[src.dateField] || "").localeCompare(String(a[src.dateField] || "")) || String(b.key).localeCompare(String(a.key)));
  fs.writeFileSync(dataPath, JSON.stringify(merged, null, 1) + "\n");
  const noDetail = merged.filter(r => !r.detail || r.detail.unavailable).length;
  console.log(`${src.id}: WROTE=${merged.length} NEW=${added} CHANGED=${changed} DETAIL_EDITED=${detailEdited} RECHECK_FAIL=${recheckFail} DELISTED_TOTAL=${merged.filter(r => r.delisted).length} (이번 회차 신규 미공개 ${delisted}) NO_DETAIL=${noDetail}`);
  return 0;
}

let code = 0;
for (const id of wanted) {
  const src = SOURCES[id];
  if (!src) { console.error(`unknown source: ${id}`); code = Math.max(code, STRUCT); continue; }
  try {
    code = Math.max(code, (await run(src)) || 0);
  } catch (e) {
    console.error(`${id}: ERROR ${e.message}`);
    // 표를 못 찾는 류는 양식 변경이므로 사람이 봐야 한다.
    code = Math.max(code, /NOT_FOUND|LIST_/.test(e.message) ? STRUCT : 1);
  }
}
process.exit(code);
