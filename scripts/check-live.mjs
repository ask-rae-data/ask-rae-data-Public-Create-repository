// Removes job postings that are closed, expired, or no longer on the employer's site.
// Runs after the daily fetch.
//
// Pass 1 asks each employer's system directly (Workday, Greenhouse, Ashby, SmartRecruiters
// APIs) or loads the page. Workday is paced and retried, because hitting it too fast returns
// "429 too many requests" and leaves the posting unchecked.
// Pass 2 opens pages that need JavaScript (ADP, Paycom, UKG, iCIMS, Oracle...) in a real
// headless browser and reads what a visitor would see.
// Then:
//   - closed (clear evidence)                         -> removed
//   - could not be confirmed open AND older than STALE_DAYS -> removed
//   - could not be confirmed open but recent          -> kept (benefit of the doubt)
// Safety: if the checks themselves look broken (too many "closed", or too few confirmed open),
// nothing is removed.
import { readFile, writeFile } from "node:fs/promises";

const JOBS = "public/jobs.json";
const STORE = "data/paid.json";
const CONCURRENCY = 12;
const WORKDAY_CONCURRENCY = 2;
const RENDER_CONCURRENCY = 6;
const PASS1_BUDGET_MS = 12 * 60e3;   // hard stop for direct checks
const RENDER_BUDGET_MS = 14 * 60e3;  // hard stop for the browser pass
const T0 = Date.now();
const WORKDAY_BUDGET_MS = 26 * 60e3; // Workday is slow (rate limits); it keeps going during the browser pass
const pass1Over = () => Date.now() - T0 > PASS1_BUDGET_MS;
const workdayOver = () => Date.now() - T0 > WORKDAY_BUDGET_MS;
const TIMEOUT = 15000;
const STALE_DAYS = Number(process.env.STALE_DAYS || 7);   // was 14: closed jobs were staying up for two weeks
const UA = "Mozilla/5.0 (compatible; AskRAE-LinkCheck/1.1; +https://rhondaaugustus.com/admin-job-board.html)";
const BROWSER_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";

const CLOSED_TEXT = [
  "no longer available", "no longer accepting applications", "position has been filled",
  "this job has expired", "job posting has expired", "this posting has expired", "this position is closed",
  "this position has been closed", "job is closed", "job has been closed", "requisition is no longer",
  "job not found", "the job you are looking for", "posting is no longer", "this job is no longer",
  "position is no longer", "page you requested could not be found", "no longer open",
  "job is not available", "job is no longer posted", "this job posting is no longer", "has been filled",
  "this opening is closed", "sorry, this job", "the position you are looking for", "job you requested",
  "is not currently accepting", "job does not exist", "posting has been removed",
];
// Wordings that the fixed list above missed, e.g. "The job posting you are looking for has expired
// or the position has already been filled" (BrassRing) or "this requisition has been closed".
const CLOSED_RE = /\b(job|posting|position|opening|requisition|vacancy|role)\b[^.!?]{0,60}\b(has|have|was|is)\s+(already\s+)?(expired|been filled|been closed|closed|been removed|been cancell?ed)\b|no longer (available|accepting|active|posted|open)|not accepting (applications|applicants)|applications? (are|is) (now )?closed|(posting|job|position) (is )?(expired|unavailable)/;
const APPLY_TEXT = /apply now|apply for this job|apply to this job|submit (your )?application|start application|apply online|\bapply\b/;

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function get(url, opts = {}) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), TIMEOUT);
  try {
    return await fetch(url, { redirect: "follow", signal: ctl.signal, headers: { "User-Agent": UA, "Accept": opts.json ? "application/json" : "text/html,*/*" }, ...opts });
  } finally { clearTimeout(t); }
}

// Retries "slow down" and temporary server errors with growing waits.
async function getRetry(url, opts = {}, tries = 3) {
  let r;
  for (let k = 0; k < tries; k++) {
    r = await get(url, opts);
    if (![429, 502, 503, 504].includes(r.status) || k === tries - 1 || workdayOver()) return r;
    const wait = Math.min(Number(r.headers.get("retry-after")) * 1000 || [2000, 6000][k] || 6000, 8000);
    await sleep(wait);
  }
  return r;
}

const ashbyCache = new Map();
async function ashbyIds(org) {
  if (!ashbyCache.has(org)) {
    ashbyCache.set(org, (async () => {
      const r = await getRetry(`https://api.ashbyhq.com/posting-api/job-board/${org}`, { json: true });
      if (!r.ok) return null;
      const d = await r.json();
      return new Set((d.jobs || []).map(j => j.id));
    })().catch(() => null));
  }
  return ashbyCache.get(org);
}

const isWorkday = url => { try { return /myworkdayjobs\.com$|myworkdaysite\.com$/.test(new URL(url).hostname); } catch { return false; } };

function judgeText(text, title) {
  const hit = CLOSED_TEXT.find(p => text.includes(p)) || (text.match(CLOSED_RE) || [])[0];
  const apply = APPLY_TEXT.test(text);
  if (hit && !/apply now|apply for this job|submit (your )?application|start application/.test(text)) return ["closed", "page says: " + hit];
  // The page must actually be about this job: a careers home or search page is not proof.
  const words = String(title || "").toLowerCase().replace(/[^a-z ]/g, " ").split(/\s+/).filter(w => w.length > 3);
  const titleOk = !words.length || words.filter(w => text.includes(w)).length >= Math.min(2, words.length);
  if (apply && titleOk) return ["open", hit ? "page has apply button" : "page ok"];
  if (!titleOk) return ["unknown", "job title not on page"];
  return ["unknown", "no apply button"];
}

// Returns "open", "closed", or "unknown", plus a reason.
async function check(url, title) {
  let u;
  try { u = new URL(url); } catch { return ["unknown", "bad url"]; }
  const host = u.hostname, parts = u.pathname.split("/").filter(Boolean);
  try {
    // Workday: ask the posting's own JSON endpoint.
    if (/myworkdayjobs\.com$/.test(host)) {
      const ji = parts.indexOf("job");
      if (ji > 0) {
        const tenant = host.split(".")[0];
        const site = parts[ji - 1];
        const api = `https://${host}/wday/cxs/${tenant}/${site}/job/${parts.slice(ji + 1).join("/")}`;
        const r = await getRetry(api, { json: true }, 3);
        if (r.status === 404 || r.status === 410) return ["closed", "workday 404"];
        if (r.ok) { const d = await r.json().catch(() => null); return d && d.jobPostingInfo ? ["open", "workday"] : ["unknown", "workday no info"]; }
        return ["unknown", "workday " + r.status];
      }
    }
    // Greenhouse public API.
    if (/greenhouse\.io$/.test(host)) {
      const ji = parts.indexOf("jobs");
      if (ji > 0) {
        const r = await getRetry(`https://boards-api.greenhouse.io/v1/boards/${parts[ji - 1]}/jobs/${parts[ji + 1]}`, { json: true });
        if (r.status === 404) return ["closed", "greenhouse 404"];
        if (r.ok) return ["open", "greenhouse"];
        return ["unknown", "greenhouse " + r.status];
      }
    }
    // Ashby public job board API.
    if (host === "jobs.ashbyhq.com" && parts.length >= 2) {
      const ids = await ashbyIds(parts[0]);
      if (!ids) return ["unknown", "ashby board"];
      return ids.has(parts[1]) ? ["open", "ashby"] : ["closed", "ashby not listed"];
    }
    // SmartRecruiters public API.
    if (host === "jobs.smartrecruiters.com" && parts.length >= 2) {
      const id = (parts[1].match(/^\d+/) || [])[0];
      if (id) {
        const r = await getRetry(`https://api.smartrecruiters.com/v1/companies/${parts[0]}/postings/${id}`, { json: true });
        if (r.status === 404) return ["closed", "smartrecruiters 404"];
        if (r.ok) { const d = await r.json().catch(() => ({})); return d.active === false ? ["closed", "smartrecruiters inactive"] : ["open", "smartrecruiters"]; }
        return ["unknown", "smartrecruiters " + r.status];
      }
    }
    // Everything else: load the page and look for clear signs it is gone.
    const r = await getRetry(url, {}, 2);
    if (r.status === 404 || r.status === 410) return ["closed", "page " + r.status];
    if (!r.ok) return ["unknown", "page " + r.status];
    const final = r.url.toLowerCase();
    if (/[?&]error=true|jobnotfound|job-not-found|notfound|expired|jobclosed/.test(final) && final !== url.toLowerCase()) return ["closed", "redirected to not-found"];
    if (host === "jobs.lever.co" && parts.length >= 2 && !final.includes(parts[1].toLowerCase())) return ["closed", "lever redirected"];
    // Only read what a visitor sees: drop scripts, styles, and comments, where many job sites
    // keep template wording like "no longer available" even on open postings.
    const html = (await r.text()).slice(0, 600000);
    const visible = html.replace(/<script[\s\S]*?<\/script>/gi, " ").replace(/<style[\s\S]*?<\/style>/gi, " ").replace(/<noscript[\s\S]*?<\/noscript>/gi, " ").replace(/<!--[\s\S]*?-->/g, " ").replace(/<[^>]+>/g, " ");
    const text = visible.replace(/\s+/g, " ").toLowerCase();
    // A page with almost no visible text is built by JavaScript; pass 2 opens it in a browser.
    if (text.length < 400) return ["unknown", "page needs javascript"];
    return judgeText(text, title);
  } catch (e) {
    return ["unknown", e.name === "AbortError" ? "timeout" : "error"];
  }
}

// Pass 2: open the page in headless Chromium and judge what renders.
async function renderPass(targets, titleOf, result) {
  let chromium;
  try { ({ chromium } = await import("playwright")); } catch { console.log("Playwright not installed; skipping browser pass."); return 0; }
  let browser;
  try { browser = await chromium.launch({ channel: "chrome" }); }
  catch { try { browser = await chromium.launch(); } catch (e) { console.log("Browser would not start:", e.message); return 0; } }
  const ctx = await browser.newContext({ userAgent: BROWSER_UA });
  const started = Date.now();
  let i = 0, done = 0;
  async function worker() {
    while (i < targets.length && Date.now() - started < RENDER_BUDGET_MS) {
      const url = targets[i++];
      const page = await ctx.newPage();
      const hard = setTimeout(() => page.close().catch(() => {}), 50000);  // never let one page hang the run
      try {
        const resp = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 25000 });
        if (resp && (resp.status() === 404 || resp.status() === 410)) { result.set(url, ["closed", "browser " + resp.status()]); continue; }
        await page.waitForLoadState("networkidle", { timeout: 12000 }).catch(() => {});
        await sleep(1500);
        const final = page.url().toLowerCase();
        if (/[?&]error=true|jobnotfound|job-not-found|notfound|expired|jobclosed/.test(final) && final !== url.toLowerCase()) { result.set(url, ["closed", "browser: redirected to not-found"]); continue; }
        const read = async () => ((await page.evaluate(() => document.body ? document.body.innerText : "").catch(() => "")) || "").replace(/\s+/g, " ").toLowerCase();
        let text = await read();
        let [state, why] = judgeText(text, titleOf.get(url));
        // Some career sites (BrassRing, Oracle, Paycom) show a splash or spinner first and fill in the
        // job, or the "expired" notice, a few seconds later. Give unclear pages one more look.
        if (state === "unknown" || text.length < 400) {
          await sleep(5000);
          text = await read();
          [state, why] = judgeText(text, titleOf.get(url));
        }
        if (text.length < 40) { result.set(url, ["unknown", "browser: empty page"]); continue; }
        result.set(url, [state, "browser: " + why]);
      } catch (e) {
        result.set(url, ["unknown", "browser: " + (/timeout/i.test(e.message) ? "timeout" : "error")]);
      } finally {
        clearTimeout(hard);
        done++;
        await page.close().catch(() => {});
      }
    }
  }
  await Promise.all(Array.from({ length: RENDER_CONCURRENCY }, worker));
  await browser.close().catch(() => {});
  return done;
}

async function runPool(list, n, fn, over = pass1Over) {
  let i = 0;
  await Promise.all(Array.from({ length: n }, async () => { while (i < list.length && !over()) { const x = list[i++]; await fn(x); } }));
}

const data = JSON.parse(await readFile(JOBS, "utf8"));
const jobs = data.jobs || [];
const titleOf = new Map(jobs.map(j => [j.url, j.title]));
const postedOf = new Map(jobs.map(j => [j.url, j.posted]));
const urls = [...new Set(jobs.map(j => j.url).filter(Boolean))];
const result = new Map();
for (const u of urls) result.set(u, ["unknown", "not checked (time limit)"]);

// Pass 1. Workday gets its own slow lane so it doesn't rate-limit us.
const wd = urls.filter(isWorkday), rest = urls.filter(u => !isWorkday(u));
// Oldest Workday postings first, since those are the ones removed if unconfirmed.
wd.sort((a, b) => (Date.parse(postedOf.get(a) || 0) || 0) - (Date.parse(postedOf.get(b) || 0) || 0));
const workdayLane = runPool(wd, WORKDAY_CONCURRENCY, async u => { result.set(u, await check(u, titleOf.get(u))); await sleep(600); }, workdayOver);
await runPool(rest, CONCURRENCY, async u => { result.set(u, await check(u, titleOf.get(u))); });

// Pass 2 for anything we couldn't judge from raw HTML (oldest first, since those matter most).
const toRender = urls
  .filter(u => result.get(u)[0] === "unknown" && !isWorkday(u))
  .sort((a, b) => (Date.parse(postedOf.get(a) || 0) || 0) - (Date.parse(postedOf.get(b) || 0) || 0));
console.log(`Pass 1 done in ${Math.round((Date.now() - T0) / 1000)}s; ${toRender.length} pages go to the browser.`);
const rendered = await renderPass(toRender, titleOf, result);
console.log(`Browser pass done; total ${Math.round((Date.now() - T0) / 1000)}s.`);
await workdayLane;
console.log(`Workday lane done; total ${Math.round((Date.now() - T0) / 1000)}s.`);

const ageDays = u => { const p = Date.parse(postedOf.get(u) || ""); return isNaN(p) ? 0 : (Date.now() - p) / 864e5; };
const closed = urls.filter(u => result.get(u)[0] === "closed");
const openN = urls.filter(u => result.get(u)[0] === "open").length;
const stale = urls.filter(u => result.get(u)[0] === "unknown" && ageDays(u) > STALE_DAYS);

const tally = {};
for (const [, [state, why]] of result) { const k = state + ": " + why.replace(/page says: .*/, "page says closed"); tally[k] = (tally[k] || 0) + 1; }
const report = {
  checkedAt: new Date().toISOString(), checked: urls.length, confirmedOpen: openN, closed: closed.length,
  unconfirmedStale: stale.length, unconfirmedKept: urls.length - openN - closed.length - stale.length,
  staleDays: STALE_DAYS, rendered, applied: false, tally, removed: [],
};

// Safety: if a large share looks closed, or almost nothing could be confirmed open,
// something is blocking the check. Change nothing.
const closedShare = closed.length / Math.max(1, urls.length);
const openShare = openN / Math.max(1, urls.length);
if (closedShare > 0.4) {
  report.note = "Too many postings looked closed; nothing was removed.";
} else {
  const gone = new Set(closed);
  if (openShare >= 0.3) for (const u of stale) gone.add(u);
  else report.note = "Too few postings could be confirmed open, so unconfirmed older postings were kept this time.";
  const why = u => result.get(u)[0] === "closed" ? result.get(u)[1] : `not confirmed open, posted ${Math.round(ageDays(u))} days ago (${result.get(u)[1]})`;
  const keep = jobs.filter(j => !gone.has(j.url));
  // Picks and the LinkedIn post only use roles confirmed open today.
  for (const j of keep) { if (result.get(j.url)?.[0] === "open") j.verified = report.checkedAt.slice(0, 10); else delete j.verified; }
  report.removed = jobs.filter(j => gone.has(j.url)).map(j => ({ title: j.title, company: j.company, url: j.url, why: why(j.url) }));
  data.jobs = keep;
  data.count = keep.length;
  data.removedClosed = report.removed.length;
  if (Array.isArray(data.featured)) data.featured = data.featured.filter(j => !gone.has(j.url));
  await writeFile(JOBS, JSON.stringify(data));
  try {
    const store = JSON.parse(await readFile(STORE, "utf8"));
    if (Array.isArray(store.jobs)) {
      store.jobs = store.jobs.filter(j => !gone.has(j.url));
      store.count = store.jobs.length;
      await writeFile(STORE, JSON.stringify(store));
    }
  } catch {}
  report.applied = true;
}
await writeFile("public/live-check.json", JSON.stringify(report, null, 1));
console.log(`Checked ${urls.length}: open ${openN}, closed ${closed.length}, unconfirmed & older than ${STALE_DAYS}d ${stale.length}, browser-checked ${rendered}. ${report.applied ? "Removed " + report.removed.length : "Nothing removed"}.`);
console.log(tally);
