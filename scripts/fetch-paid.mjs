// Ask RAE daily job pull.
// Pulls U.S. admin-family roles posted on company career sites (ATS) from the
// Active Jobs DB API (Fantastic.jobs on RapidAPI), keeps only real admin roles,
// keeps a running store in data/paid.json, then merges it into public/jobs.json
// (which the free script has just written) for the website.
//
// Needs: Node 20+, env RAPIDAPI_KEY (stored as a GitHub Actions secret).
// Optional env: MODE=test (one 25-job call), MAX_JOBS per run (default 160 = Pro plan / 30 days),
// MAX_CALLS (default 40), KEEP_DAYS (default 30).

import { readFile, writeFile, mkdir } from "node:fs/promises";

const KEY = process.env.RAPIDAPI_KEY;
if (!KEY && (process.env.MODE || "").trim() !== "merge") { console.log("No RAPIDAPI_KEY, skipping paid pull."); process.exit(0); }
const HOST = "active-jobs-db.p.rapidapi.com";
// RapidAPI serves the 7-day window at /active-ats-7d (there is no 24h path there).
// Daily runs add date_filter so only the last ~26 hours come back.
// "Get Jobs" endpoint: one path, with the window chosen by time_frame (1h, 24h, 7d, 6m).
// The exact path is confirmed by a test run and saved in paid-endpoint.txt.
let ENDPOINT = `https://${HOST}/active-ats`;
const PATHS = ["/active-ats", "/get-jobs", "/jobs", "/active-jobs", "/v1/active-ats", "/"];
const MODE = (process.env.MODE || "full").trim();
const TEST = MODE === "test";                       // one small call to check the data
const MERGE_ONLY = MODE === "merge";                 // no API calls: re-merge stored paid jobs into today's list
const BACKFILL = MODE === "backfill";               // first run: last 7 days, bigger budget
const FOCUS = MODE === "focus";                     // one-time: last 7 days of the senior and operational admin titles only
const SINCE = new Date(Date.now() - 26 * 3600e3).toISOString().slice(0, 19);
const MAX_JOBS = Number(process.env.MAX_JOBS || (BACKFILL ? 1500 : FOCUS ? 200 : 110)); // Pro plan: 5,000 jobs a month. 110 a day leaves room after the backfill.
const MAX_CALLS = Number(process.env.MAX_CALLS || 40);
const KEEP_DAYS = Number(process.env.KEEP_DAYS || 30);
const STORE = "data/paid.json";
const OUT = "public/jobs.json";

// One search per title family, in priority order: the daily budget is spent from the top down.
// A title search matches every job title that contains it, so "Executive Assistant" also brings in
// Senior Executive Assistant, Executive Assistant Manager, and Lead Executive Assistant.
// "cap" limits a title so it cannot crowd out the others.
const ALL_SEARCHES = [
  "Executive Assistant",
  "Chief of Staff",
  "Executive Business Partner",
  "Administrative Manager",
  "Director of Administration",
  "Administrative Director",
  "Administration Manager",
  "Chief Administrative Officer",
  "Administrative Services Manager",
  "Executive Administrator",
  "Administrative Assistant",
  "Executive Coordinator",
  "Office Manager",
  "Administrative Coordinator",
  "Receptionist",
];
const CAPS = { "Receptionist": 15, "Office Manager": 20, "Administrative Coordinator": 15 };
// One-time catch-up for the senior and operational admin family.
const FOCUS_SEARCHES = [
  "Chief of Staff",
  "Executive Business Partner",
  "Administrative Manager",
  "Director of Administration",
  "Administrative Director",
  "Administration Manager",
  "Executive Administrator",
  "Senior Executive Assistant",
  "Senior Administrative Assistant",
];
const SEARCHES = TEST ? ["Executive Assistant"] : FOCUS ? FOCUS_SEARCHES : ALL_SEARCHES;

// Keep the admin job family, drop look-alikes.
const INCLUDE = /(chief administrative officer|chief executive admin|administrative services (manager|director)|business support (lead|manager|specialist)|director of administration|administrative director|administration (manager|director)|admin manager|head of administration|executive administrator|executive assistant manager|manager,? (of )?executive (assistants|support)|director,? (of )?executive (assistants|support)|executive support (manager|director|lead)|executive (assistant|business partner|coordinator|administrator)|administrative (assistant|coordinator|specialist|manager|services|supervisor)|admin(istrative)? assistant|chief of staff|office (manager|coordinator|assistant|administrator)|receptionist|front desk|team assistant|department assistant|personal assistant|board (liaison|relations)|executive office)/i;
const EXCLUDE = /(\bit (business )?support|technical support|help ?desk|system(s)? admin|network admin|database admin|it admin|salesforce admin|linux|windows|sysadmin|devops|engineer|developer|physician|nurse|dental assistant|medical assistant\b(?!.*admin)|teacher|chief of staff,? (army|navy|air force)|veterinar)/i;

const STATES = {Alabama:"AL",Alaska:"AK",Arizona:"AZ",Arkansas:"AR",California:"CA",Colorado:"CO",Connecticut:"CT",Delaware:"DE","District of Columbia":"DC",Florida:"FL",Georgia:"GA",Hawaii:"HI",Idaho:"ID",Illinois:"IL",Indiana:"IN",Iowa:"IA",Kansas:"KS",Kentucky:"KY",Louisiana:"LA",Maine:"ME",Maryland:"MD",Massachusetts:"MA",Michigan:"MI",Minnesota:"MN",Mississippi:"MS",Missouri:"MO",Montana:"MT",Nebraska:"NE",Nevada:"NV","New Hampshire":"NH","New Jersey":"NJ","New Mexico":"NM","New York":"NY","North Carolina":"NC","North Dakota":"ND",Ohio:"OH",Oklahoma:"OK",Oregon:"OR",Pennsylvania:"PA","Rhode Island":"RI","South Carolina":"SC","South Dakota":"SD",Tennessee:"TN",Texas:"TX",Utah:"UT",Vermont:"VT",Virginia:"VA",Washington:"WA","West Virginia":"WV",Wisconsin:"WI",Wyoming:"WY"};
const ABBRS = new Set(Object.values(STATES));

function level(title) {
  const t = title.toLowerCase();
  if (/chief of staff|director|head of/.test(t)) return "cos";
  if (/(administrative|admin|administration|office) manager|executive assistant manager|manager,? (of )?executive|executive support (manager|lead)/.test(t)) return "senior";
  if (/senior|sr\.?|lead|principal|executive business partner|strategic/.test(t) && /executive|business partner/.test(t)) return "senior";
  if (/executive/.test(t)) return "ea";
  return "admin";
}

function workplace(j) {
  const a = String(j.ai_work_arrangement || "").toLowerCase();
  if (a.includes("hybrid")) return "Hybrid";
  if (a.includes("remote")) return "Remote";   // "Remote OK" and "Remote Solely"
  if (a.includes("site") || a.includes("office")) return "On-site";
  if (j.remote_derived === true) return "Remote";
  return "On-site";
}

function place(j) {
  // Prefer structured fields, fall back to "City, State, Country" strings.
  const city = (Array.isArray(j.cities_derived) && j.cities_derived[0]) || "";
  let state = (Array.isArray(j.regions_derived) && j.regions_derived[0]) || "";
  const loc = (Array.isArray(j.locations_derived) && j.locations_derived[0]) || "";
  let c = city;
  if ((!c || !state) && loc) {
    const parts = String(loc).split(",").map(s => s.trim());
    if (!c && parts.length >= 2) c = parts[0];
    if (!state && parts.length >= 2) state = parts[1];
  }
  const code = STATES[state] || (ABBRS.has(state) ? state : "");
  const countries = [].concat(j.countries_derived || []).map(String);
  const us = countries.length ? countries.some(x => /united states|^us$|^usa$/i.test(x)) : /united states|, (us|usa)$/i.test(loc) || !!code;
  return { city: c, state: code, us };
}

const SOURCE_NAMES = { workday: "Workday", greenhouse: "Greenhouse", lever: "Lever", ashby: "Ashby", icims: "iCIMS", taleo: "Taleo", successfactors: "SuccessFactors", smartrecruiters: "SmartRecruiters", phenompeople: "Phenom", oraclecloud: "Oracle", bamboohr: "BambooHR", jobvite: "Jobvite", workable: "Workable", paylocity: "Paylocity", paycom: "Paycom", ukg: "UKG", adp: "ADP", eightfold: "Eightfold", avature: "Avature", jazzhr: "JazzHR", rippling: "Rippling", recruitee: "Recruitee", teamtailor: "Teamtailor", neogov: "NEOGOV", dayforce: "Dayforce" };
function sourceName(src) {
  const k = String(src || "").toLowerCase().replace(/[^a-z]/g, "");
  return SOURCE_NAMES[k] || (src ? String(src).charAt(0).toUpperCase() + String(src).slice(1) : "Career site");
}
function pay(j) {
  const min = Number(j.ai_salary_min_value ?? j.ai_salary_minvalue ?? j.ai_salary_value ?? 0) || 0;
  const max = Number(j.ai_salary_max_value ?? j.ai_salary_maxvalue ?? j.ai_salary_value ?? 0) || 0;
  const unit = String(j.ai_salary_unit_text || j.ai_salary_unittext || "YEAR").toUpperCase();
  const mult = unit === "HOUR" ? 2080 : unit === "MONTH" ? 12 : unit === "WEEK" ? 52 : 1;
  return { payMin: min ? Math.round(min * mult) : null, payMax: max ? Math.round(max * mult) : null };
}

let raw = 0;
function params(title, offset, limit) {
  return new URLSearchParams({
    time_frame: BACKFILL || FOCUS ? "7d" : "24h",
    title: `"${title}"`,
    location: '"United States"',
    limit: String(limit),
    offset: String(offset),
  });
}
const probes = [];
async function findEndpoint() {
  try { const saved = (await readFile("paid-endpoint.txt", "utf8")).trim(); if (saved && !TEST) { ENDPOINT = `https://${HOST}${saved}`; return; } } catch {}
  for (const path of PATHS) {
    const res = await fetch(`https://${HOST}${path}?${params("Executive Assistant", 0, 5)}`, { headers: { "x-rapidapi-key": KEY, "x-rapidapi-host": HOST } });
    const body = (await res.text()).slice(0, 300);
    probes.push({ path, status: res.status, body });
    if (res.status !== 404) { ENDPOINT = `https://${HOST}${path}`; if (res.ok) await writeFile("paid-endpoint.txt", path + "\n"); return; }
  }
}
async function call(title, offset, want = 100) {
  const q = params(title, offset, TEST ? 25 : Math.min(100, want, Math.max(10, MAX_JOBS - raw)));
  // Pro plan allows 2 requests a second: pace calls and retry once if told to slow down.
  await new Promise(r => setTimeout(r, 700));
  let res = await fetch(`${ENDPOINT}?${q}`, { headers: { "x-rapidapi-key": KEY, "x-rapidapi-host": HOST } });
  if (res.status === 429) { await new Promise(r => setTimeout(r, 3000)); res = await fetch(`${ENDPOINT}?${q}`, { headers: { "x-rapidapi-key": KEY, "x-rapidapi-host": HOST } }); }
  if (!res.ok) throw new Error(`${res.status} ${await res.text().then(t => t.slice(0, 200))}`);
  const data = await res.json();
  return Array.isArray(data) ? data : (data.jobs || data.data || []);
}

async function main() {
  let prev = [];
  try { prev = JSON.parse(await readFile(STORE, "utf8")).jobs || []; } catch {}
  let sample = null;
  if (!MERGE_ONLY) await findEndpoint();
  // Optional "skip=Title A,Title B" in paid-mode.txt, used to finish a backfill without repeating titles.
  let skip = [];
  try { const m = (await readFile("paid-mode.txt", "utf8")).match(/skip=([^\n]+)/); if (m && BACKFILL) skip = m[1].split(",").map(x => x.trim()); } catch {}
  const PER_TITLE = BACKFILL ? 200 : FOCUS ? 100 : 500;
  const byKey = new Map(prev.map(j => [j.url, j]));
  let calls = 0, kept = 0;
  const errors = [];

  for (const title of (MERGE_ONLY ? [] : SEARCHES.filter(t => !skip.includes(t)))) {
    const limit = Math.min(PER_TITLE, BACKFILL || FOCUS ? PER_TITLE : (CAPS[title] || PER_TITLE));
    for (let offset = 0; offset < limit && calls < MAX_CALLS && raw < MAX_JOBS; offset += 100) {
      calls++;
      let batch;
      const want = Math.max(10, Math.min(100, limit - offset));
      try { batch = await call(title, offset, want); } catch (e) { errors.push(`${title} @${offset}: ${e.message}`); break; }
      raw += batch.length;
      if (TEST && batch[0]) {
        const j = batch[0];
        sample = { fields: Object.keys(j), first: j, titles: batch.map(x => x.title) };
        console.log("SAMPLE FIELDS:", Object.keys(j).join(", "));
        console.log("SAMPLE:", JSON.stringify({ title: j.title, organization: j.organization, url: j.url, source: j.source, date_posted: j.date_posted, locations_derived: j.locations_derived, cities_derived: j.cities_derived, regions_derived: j.regions_derived, countries_derived: j.countries_derived, ai_work_arrangement: j.ai_work_arrangement, remote_derived: j.remote_derived, ai_salary_minvalue: j.ai_salary_minvalue, ai_salary_maxvalue: j.ai_salary_maxvalue, ai_salary_unittext: j.ai_salary_unittext }));
      }
      for (const j of batch) {
        const t = String(j.title || "");
        if (!INCLUDE.test(t) || EXCLUDE.test(t)) continue;
        const p = place(j);
        if (!p.us) continue;
        const wp = workplace(j);
        const url = j.url || j.external_apply_url;
        if (!url) continue;
        byKey.set(url, {
          title: t,
          company: j.organization || "",
          city: wp === "Remote" ? "" : p.city,
          state: wp === "Remote" ? "" : p.state,
          workplace: wp,
          ...pay(j),
          posted: j.date_posted || j.date_created || null,
          url,
          source: sourceName(j.source),
          level: level(t),
        });
        kept++;
      }
      if (TEST || batch.length < want) break;
    }
    if (raw >= MAX_JOBS) { errors.push(`Stopped at ${raw} jobs to stay inside the plan limit`); break;
    }
  }

  const cutoff = Date.now() - KEEP_DAYS * 864e5;
  const jobs = [...byKey.values()]
    .filter(j => !j.posted || Date.parse(j.posted) >= cutoff)
    .sort((a, b) => Date.parse(b.posted || 0) - Date.parse(a.posted || 0));

  const summary = { mode: MODE, at: new Date().toISOString(), endpoint: ENDPOINT, probes, calls, raw, keptThisRun: kept, storeTotal: jobs.length, errors };
  await mkdir("data", { recursive: true });
  await writeFile("data/paid-report.json", JSON.stringify({ summary, sample }, null, 1));
  console.log(JSON.stringify(summary, null, 2));
  if (TEST) return;                                  // test runs never touch the live list
  // If every API call failed (for example, the monthly quota ran out), keep the stored
  // paid jobs as they are and still merge them below, so the live board doesn't shrink
  // to the free sources only.
  const allFailed = calls > 0 && errors.length && calls === errors.length;
  if (allFailed) console.log("Every paid API call failed. Keeping stored paid jobs and merging them anyway.");
  else await writeFile(STORE, JSON.stringify({ generatedAt: summary.at, count: jobs.length, jobs }));

  // Merge with today's free list. Same job from both sources counts once.
  let free = { jobs: [] };
  try { free = JSON.parse(await readFile(OUT, "utf8")); } catch {}
  const norm = x => String(x || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  const seen = new Set();
  const merged = [];
  for (const j of [...(free.jobs || []), ...jobs]) {
    const k1 = j.url, k2 = norm(j.company) + "|" + norm(j.title) + "|" + norm(j.city);
    if (seen.has(k1) || seen.has(k2)) continue;
    seen.add(k1); seen.add(k2);
    merged.push(j);
  }
  merged.sort((a, b) => (Date.parse(b.posted || 0) || 0) - (Date.parse(a.posted || 0) || 0));
  await mkdir("public", { recursive: true });
  await writeFile(OUT, JSON.stringify({ generatedAt: summary.at, count: merged.length, free: (free.jobs || []).length, paid: jobs.length, jobs: merged }));
  console.log(`Merged list: ${merged.length} roles`);
}

main();
