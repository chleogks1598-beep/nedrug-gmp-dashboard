// 의약품 GMP 적합판정서 발급현황(CCBBD01) 수집 → public/cert-data.json 갱신.
//
//   node scripts/cert-fetch.mjs
//
// 목록 한 장(HTML 표, 6열)이 전부다 — 상세 페이지·첨부·LLM 없음.
//   순번 | 업체명 | 공장소재지 | 완제원료구분 | 제형군/제조방법 | 유효기한
// GET + searchYn=true + 큰 limit 이면 전량(2026-12-16 실측 568건 = 원료 144 + 완제 424)이 한 번에 온다.
//
// 행에 고유번호가 없어서 「업체명|공장소재지|완제원료구분」을 키로 쓴다(실측 중복 0).
// 같은 키의 유효기한·제형군이 바뀌면 갱신(history 에 이전 값 보관), 목록에서 내려가면 지우지 않고
// delisted 표시(만료·취소 추적용) — 회수·행정처분(safety-fetch.mjs)과 같은 원칙.
//
// 종료코드: 0 정상 / 1 식약처 접속 실패(다음 회차 재시도) / 2 표 구조 변경 의심(파서 점검 필요)
import fs from "fs";
import path from "path";
import { ROOT, fetchRetry, clean, parseTotal } from "./safety-common.mjs";

const STRUCT = 2;
const DATA = path.join(ROOT, "public", "cert-data.json");
const LIST_URL = "https://nedrug.mfds.go.kr/pbp/CCBBD01/getList?page=1&limit=5000&searchYn=true&cobCode=";
const HEAD = ["순번", "업체명", "공장소재지", "완제원료구분", "제형군/제조방법", "유효기한"];

const today = () => new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10); // KST
const norm = s => String(s ?? "").replace(/\s+/g, " ").trim();
export const certKey = r => [r.entpName, r.factoryAddr, r.kind].map(norm).join("|");

export function parseCertList(html) {
  const t = (String(html).replace(/<!--[\s\S]*?-->/g, "").match(/<table[^>]*class="tb_list"[\s\S]*?<\/table>/i) || [])[0];
  if (!t) throw new Error("LIST_TABLE_NOT_FOUND");
  const heads = [...t.matchAll(/<th[^>]*>([\s\S]*?)<\/th>/gi)].map(m => clean(m[1]).replace(/\s+/g, ""));
  if (HEAD.some((h, i) => heads[i] !== h.replace(/\s+/g, ""))) throw new Error(`LIST_HEADER_CHANGED ${heads.join(",")}`);
  const out = [];
  for (const m of t.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)) {
    const tds = [...m[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map(x => norm(clean(x[1])));
    if (tds.length !== 6) continue; // 머리행·"조회 결과가 없습니다" 행
    if (!/^\d{4}-\d{2}-\d{2}$/.test(tds[5])) throw new Error(`LIST_DATE_FORMAT ${tds[5]}`);
    out.push({ entpName: tds[1], factoryAddr: tds[2], kind: tds[3], forms: tds[4], validTermDate: tds[5] });
  }
  return out;
}

async function main() {
  let prev = { items: [] };
  if (fs.existsSync(DATA)) {
    try { prev = JSON.parse(fs.readFileSync(DATA, "utf8")); }
    catch (e) { console.error(`cert: DATA_READ_ERROR ${e.message}`); return STRUCT; }
  }
  const html = await fetchRetry(LIST_URL);
  const list = parseCertList(html);
  const total = parseTotal(html);
  if (!list.length) { console.error("cert: LIST_EMPTY — 파싱 0건, 표 구조 변경 의심"); return STRUCT; }
  if (total != null && total !== list.length) {
    console.error(`cert: LIST_INCOMPLETE 총 ${total}건인데 ${list.length}행만 파싱됨`);
    return STRUCT;
  }
  // 전체의 절반 이상이 한 번에 사라지면 식약처 쪽 일시 이상으로 보고 반영하지 않는다.
  const prevOpen = (prev.items || []).filter(r => !r.delisted).length;
  if (prevOpen && list.length < prevOpen * 0.5) {
    console.error(`cert: LIST_SHRANK ${prevOpen} → ${list.length}건 (이번 회차 반영 안 함)`);
    return 1;
  }

  const stamp = today();
  const baseline = prev.baseline || stamp; // 첫 수집일 — 이 날 잡힌 건은 '신규'로 치지 않는다.
  const prevByKey = new Map((prev.items || []).map(r => [r.key, r]));
  const nowKeys = new Set();
  const items = [];
  let added = 0, renewed = 0, relisted = 0;

  for (const r of list) {
    const key = certKey(r);
    if (nowKeys.has(key)) { console.error(`cert: DUP_KEY ${key}`); return STRUCT; }
    nowKeys.add(key);
    const p = prevByKey.get(key);
    const rec = { key, ...r, firstSeen: p?.firstSeen || stamp, delisted: false };
    if (p?.history) rec.history = p.history;
    if (p?.updatedAt) rec.updatedAt = p.updatedAt;
    if (!p) added++;
    else {
      if (p.delisted) { relisted++; rec.updatedAt = stamp; }
      if (p.validTermDate !== r.validTermDate || p.forms !== r.forms) {
        rec.history = [...(p.history || []), { until: stamp, validTermDate: p.validTermDate, forms: p.forms }];
        rec.updatedAt = stamp;
        renewed++;
      }
    }
    items.push(rec);
  }
  let gone = 0;
  for (const p of prev.items || []) {
    if (nowKeys.has(p.key)) continue;
    if (!p.delisted) gone++;
    items.push({ ...p, delisted: true, delistedAt: p.delistedAt || stamp });
  }
  items.sort((a, b) => b.validTermDate.localeCompare(a.validTermDate) || a.entpName.localeCompare(b.entpName, "ko"));

  const out = { source: "https://nedrug.mfds.go.kr/pbp/CCBBD01", baseline, checkedAt: stamp, openCount: list.length, items };
  // checkedAt 만 바뀐 회차는 파일을 건드리지 않는다(커밋·배포가 매번 돌지 않게).
  const same = prev.items && JSON.stringify({ ...prev, checkedAt: "" }) === JSON.stringify({ ...out, checkedAt: "" });
  if (!same) fs.writeFileSync(DATA, JSON.stringify(out, null, 1) + "\n");
  console.log(`cert: TOTAL=${list.length} NEW=${added} RENEWED=${renewed} RELISTED=${relisted} DELISTED_NOW=${gone} ` +
    `DELISTED_TOTAL=${items.filter(r => r.delisted).length} ${same ? "(변화 없음)" : "WROTE"}`);
  return 0;
}

if (import.meta.url === `file:///${process.argv[1].replace(/\\/g, "/")}` || process.argv[1]?.endsWith("cert-fetch.mjs")) {
  main().then(c => process.exit(c || 0)).catch(e => {
    console.error(`cert: ERROR ${e.message}`);
    process.exit(/NOT_FOUND|LIST_/.test(e.message) ? STRUCT : 1);
  });
}
