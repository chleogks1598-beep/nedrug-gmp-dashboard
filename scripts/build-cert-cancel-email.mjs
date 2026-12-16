// GMP 적합판정 취소 알림 메일 본문 생성.
//
//   node scripts/build-cert-cancel-email.mjs <prev-admin.json>
//
// 행정처분 데이터(public/admin-data.json)를 직전 스냅샷과 비교해, 처분명이 「적합판정(…) 취소」인 건이
// 새로 생겼으면(신규 처분, 또는 기존 처분이 취소로 정정됨) 알린다. 한 처분은 한 번만 알린다(직전에 이미 취소였으면 제외).
// 결과: ./cert-cancel-email-body.html + stdout "CANCEL_SEND=true|false" (+ Actions output cancel_send/cancel_subject/cancel_to)
// 수신자: 식약처 규제정보 모니터링 메일 수신자 전원 = recipients.json(GMP 실사) ∪ recipients-safety.json(회수·행정처분)
//         (+ 워크플로우에서 MAIL_BCC 숨은참조)
// ※ 취소 판정식은 public/cert/index.html 의 cancelInfo 와 같다 — 고치면 둘 다.
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SITE = "https://chleogks1598-beep.github.io/nedrug-gmp-dashboard";
const ADMIN_ITEM = k => `https://nedrug.mfds.go.kr/pbp/CCBAO01/getItem?limit=10&searchYn=true&page=1&dispsApplySeq=${encodeURIComponent(k)}`;
const RECIP_FILES = ["recipients.json", "recipients-safety.json"];

const esc = s => String(s ?? "").replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const readJson = p => { try { return p && fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, "utf8")) : []; } catch { return []; } };
const rows = js => Array.isArray(js) ? js : js.items || [];

export const normEnt = s => String(s || "").replace(/\(주\)|㈜|주식회사|\(유\)|유한회사|\(재\)|재단법인|\s/g, "");
export function cancelInfo(a) {
  const t = `${a.dispsName || ""} ${a.detail?.disposition || ""}`.replace(/\s+/g, " ");
  if (/취소\s*(?:처분)?\s*(?:에|을|를)?\s*갈음/.test(t)) return null;
  const m = t.match(/적합판정\s*(?:\(([^)]*)\))?\s*[’'"」』]?\s*(?:을|를)?\s*취소/);
  if (!m) return null;
  const eff = (t.match(/(\d{4})\.\s*(\d{1,2})\.\s*(\d{1,2})\.?\s*(?:\)|자로)/) || []).slice(1);
  return { form: (m[1] || "").trim(), eff: eff.length ? `${eff[0]}-${eff[1].padStart(2, "0")}-${eff[2].padStart(2, "0")}` : "" };
}

function emitOutput(obj) {
  if (!process.env.GITHUB_OUTPUT) return;
  fs.appendFileSync(process.env.GITHUB_OUTPUT, Object.entries(obj).map(([k, v]) => `${k}=${v}`).join("\n") + "\n");
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const SAMPLE = parseInt(process.env.SAMPLE || "0", 10);
  const cur = rows(readJson(path.join(ROOT, "public", "admin-data.json"))).filter(a => !a.cosmetic);
  const prev = rows(readJson(process.argv[2]));
  const wasCancel = new Set(prev.filter(a => cancelInfo(a)).map(a => String(a.key)));
  let hits = cur.map(a => { const ci = cancelInfo(a); return ci && { ...a, ...ci }; }).filter(Boolean);
  if (SAMPLE > 0) hits = hits.sort((a, b) => (b.dispsDate || "").localeCompare(a.dispsDate || "")).slice(0, SAMPLE);
  else hits = hits.filter(a => !wasCancel.has(String(a.key)));

  if (!hits.length) {
    emitOutput({ cancel_send: "false" });
    console.log("CANCEL_SEND=false NEW=0");
    process.exit(0);
  }

  const recipients = [];
  const errs = [];
  for (const f of RECIP_FILES) {
    try {
      for (const x of JSON.parse(fs.readFileSync(path.join(ROOT, f), "utf8")))
        if (typeof x === "string" && x.includes("@") && !recipients.some(y => y.toLowerCase() === x.trim().toLowerCase())) recipients.push(x.trim());
    } catch (e) { errs.push(`${f}: ${e.message}`); }
  }
  // 보낼 게 있는데 수신자 파일이 깨졌으면 조용히 넘어가지 않는다(일부만 받는 것도 사고).
  if (errs.length || !recipients.length) {
    console.error(`RECIPIENTS_ERROR: 적합판정 취소 ${hits.length}건을 알려야 하는데 수신자 목록을 읽지 못했습니다 — ${errs.join(" / ") || "빈 목록"}`);
    process.exit(1);
  }

  // 지금 적합판정서 목록에 그 업체·제형이 남아 있는지(재판정 여부 판단용)
  const certs = rows(readJson(path.join(ROOT, "public", "cert-data.json"))).filter(r => !r.delisted);
  const cell = "padding:10px 12px;border-bottom:1px solid #eee;vertical-align:top;font-size:13px";
  const body = hits.map(c => {
    const d = c.detail || {};
    const mine = certs.filter(r => normEnt(r.entpName) === normEnt(c.entpName));
    const same = c.form ? mine.filter(r => (r.forms || "").includes(c.form)) : [];
    const now = !mine.length ? "현재 적합판정서 목록에 이 업체 없음"
      : same.length ? `같은 제형(${c.form}) 제조소가 아직 목록에 있음 ${same.length}건 — 반영 지연 또는 재판정 여부 확인 필요`
      : `이 업체의 다른 제형 ${mine.length}건은 목록에 있음`;
    return `<tr>
      <td style="${cell};white-space:nowrap;color:#666">${esc(c.dispsDate)}</td>
      <td style="${cell}">
        <div style="font-weight:700;font-size:14px">${esc(c.entpName)} — 적합판정${c.form ? `(${esc(c.form)})` : ""} 취소${c.eff ? ` <span style="font-weight:400;color:#666">(${esc(c.eff)}자)</span>` : ""}</div>
        <div style="color:#888;font-size:12px;margin:2px 0 6px">${esc(d.bizType || "")}${d.addr ? " · " + esc(d.addr) : ""}</div>
        <div>처분: ${esc(c.dispsName)}</div>
        ${d.violation ? `<div style="color:#c2410c;font-size:12.5px;margin-top:5px">위반: ${esc(d.violation).replace(/\n/g, "<br>")}</div>` : ""}
        ${d.law ? `<div style="color:#888;font-size:12px;margin-top:5px">근거: ${esc(d.law).replace(/\n/g, " ")}</div>` : ""}
        <div style="font-size:12px;margin-top:6px;color:#555">적합판정서 목록: ${esc(now)}</div>
        <div style="margin-top:6px"><a href="${ADMIN_ITEM(c.key)}" style="font-size:12px;color:#1367d6;text-decoration:none">식약처 원문 →</a></div>
      </td>
    </tr>`;
  }).join("");

  const names = [...new Set(hits.map(c => c.entpName))];
  const subject = `${SAMPLE > 0 ? "[테스트] " : ""}[GMP 적합판정 취소] ${names.slice(0, 2).join(", ")}${names.length > 2 ? ` 외 ${names.length - 2}곳` : ""}`;
  const html = `<div style="font-family:'Malgun Gothic',Apple SD Gothic Neo,sans-serif;max-width:760px;margin:0 auto;color:#1a2733">
  <h2 style="font-size:18px;margin:0 0 4px;color:#c02638">GMP 적합판정 취소 처분 알림</h2>
  <p style="color:#666;font-size:13px;margin:0 0 12px">식약처 의약품안전나라 <b>행정처분정보</b>에 GMP 적합판정 취소 처분 ${hits.length}건이 새로 올라왔습니다.</p>
  <table style="width:100%;border-collapse:collapse;border-top:2px solid #c02638">${body}</table>
  <p style="margin:22px 0 0;font-size:13px">
    <a href="${SITE}/cert/" style="background:#c02638;color:#fff;padding:9px 16px;border-radius:8px;text-decoration:none;font-weight:700">GMP 적합판정서 대시보드</a>
    &nbsp;
    <a href="${SITE}/admin/" style="background:#1a2733;color:#fff;padding:9px 16px;border-radius:8px;text-decoration:none;font-weight:700">행정처분 대시보드</a>
  </p>
  <p style="color:#aaa;font-size:11px;margin-top:20px">식약처 공개데이터를 자동 정리한 참고용 알림입니다. 정확한 내용은 원문을 확인하세요.</p>
</div>`;

  fs.writeFileSync(path.join(ROOT, "cert-cancel-email-body.html"), html);
  emitOutput({ cancel_send: "true", cancel_subject: subject, cancel_to: recipients.join(",") });
  console.log(`CANCEL_SEND=true NEW=${hits.length} TO=${recipients.length}명`);
}
