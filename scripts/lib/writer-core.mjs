// The automatic writer: plan a topic → write the article → check it → fix it → schedule it.
// Each Claude step is one runSubmitTask (web search allowed). The checks are the ones CI runs
// on a pull request: validate, textlint and the Claude fact-check. Steps and checks are
// passed in, so the pipeline can be tested without calling Claude.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import matter from "gray-matter";
import YAML from "yaml";
import { z } from "zod";
import { addUsage, costUsd, emptyUsage, PRICES, runSubmitTask } from "./claude-run.mjs";
import { factcheck, severity } from "./factcheck-core.mjs";
import { careerYears } from "./site-core.mjs";
import { anchors, dayIsFree, jstDay, OFF_ZENN_DIR, PUBLISH_TIME, publishedAt, zennArticles } from "./schedule.mjs";
import { validateArticle } from "./validate-core.mjs";

export class WriterError extends Error {}

// ---------- configuration and state ----------

const Pillar = z.object({
  id: z.string().regex(/^[a-z0-9-]+$/),
  weight: z.number().positive(),
  label: z.string().min(1),
  audience: z.enum(["buyer", "engineer"]),
  brief: z.string().min(1),
});
const Config = z.object({
  enabled: z.boolean(),
  mode: z.enum(["auto", "review"]),
  days_ahead: z.number().int().min(1).max(7),
  max_per_run: z.number().int().min(1).max(3),
  pillars: z.array(Pillar).min(1),
  avoid: z.array(z.string()).default([]),
  qiita: z.enum(["auto", "manual", "daily", "off"]).default("auto"),
  note: z.enum(["auto", "draft", "off"]).default("draft"),
  note_version: z.boolean().default(false),
  claude: z
    .object({
      model: z.enum(Object.keys(PRICES)).optional(),
      effort: z.enum(["low", "medium", "high", "xhigh", "max"]).optional(),
      fix_rounds: z.number().int().min(0).max(2).optional(),
      budget_usd_per_day: z.number().positive().optional(),
    })
    .default({}),
  zenn: z
    .object({
      every_days: z.number().int().min(1).max(7).optional(),
      requeue_missing: z.boolean().optional(),
    })
    .default({}),
});

/**
 * Pacing for Zenn's per-account posting limit (autopilot.yml `zenn:`): a Zenn article every
 * `every` mornings, and whether an article Zenn never took is sent again (see requeueMissing).
 */
export function zennSettings(config) {
  const c = config.zenn ?? {};
  return { every: c.every_days ?? 1, requeue: c.requeue_missing ?? false };
}

/**
 * How Claude is used (autopilot.yml `claude:`). Defaults keep a day's writing near $1: Claude
 * Sonnet 5.5 at medium effort, and few web searches per step (each search is $0.01 and its
 * results are re-sent, and cached, on every later request of that step).
 */
export function claudeSettings(config) {
  const c = config.claude ?? {};
  return {
    model: c.model ?? "claude-sonnet-5-5",
    effort: c.effort ?? "medium",
    fixRounds: c.fix_rounds ?? 2,
    budget: c.budget_usd_per_day ?? 1,
    searches: { topic: 4, news: 8, write: 4, revise: 3, factcheck: 8, qiita: 3, note: 2 },
  };
}

/** What the autopilot has spent so far today (Japan time), from both logs. */
export function spentToday(root, now = new Date()) {
  const today = jstDay(now);
  return [...readHistory(root), ...readQiitaHistory(root), ...readNoteHistory(root)]
    .filter((h) => h.written_at && jstDay(new Date(h.written_at)) === today)
    .reduce((n, h) => n + (h.cost_usd ?? 0), 0);
}

export function loadConfig(root) {
  const file = path.join(root, "autopilot.yml");
  const parsed = Config.safeParse(YAML.parse(fs.readFileSync(file, "utf8")) ?? {});
  if (!parsed.success) throw new WriterError(`autopilot.yml: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
  return parsed.data;
}

const HISTORY = (root) => path.join(root, "autopilot", "history.json");
// Titles the author's other note accounts already used (shanaiai: codemonkey0612.github.io;
// rosy_condor7168: bugsmile90/note-auto), so this account never writes the same topic:
// autopilot/other-account.json, refreshed by the Write workflow when the OTHER_REPO_TOKEN
// secret is set (otherwise the copy made on 2026-12-07).
export const otherAccountTitles = (root) => {
  const file = path.join(root, "autopilot", "other-account.json");
  return fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, "utf8")).titles ?? []).filter((t) => typeof t === "string") : [];
};
export const readHistory = (root) => (fs.existsSync(HISTORY(root)) ? JSON.parse(fs.readFileSync(HISTORY(root), "utf8")) : []);
function appendHistory(root, entry) {
  const list = readHistory(root);
  list.push(entry);
  fs.mkdirSync(path.dirname(HISTORY(root)), { recursive: true });
  fs.writeFileSync(HISTORY(root), `${JSON.stringify(list, null, 2)}\n`);
}

/**
 * Mornings (09:00 JST) in the next `daysAhead` days that have no article yet (on Zenn or in
 * off-zenn/), counting one waiting in a pull request (review mode) as taken. A morning counts
 * while it's ≥ 60 min away. With `every` > 1, a morning is open only when no article is within
 * `every` − 1 days of it (the writer itself fills every morning: Zenn's spacing is zennUploadDue).
 */
export function openSlots(root, now, daysAhead, { history = readHistory(root), every = 1 } = {}) {
  const taken = new Set(anchors(root).filter((a) => a.at).map((a) => jstDay(a.at)));
  for (const h of history) if (h.status === "in review" && publishedAt(h.date)) taken.add(jstDay(publishedAt(h.date)));
  const first = publishedAt(`${jstDay(now)} ${PUBLISH_TIME}`) - now >= 60 * 60 * 1000 ? 0 : 1;
  const slots = [];
  for (let d = first; d < first + daysAhead; d++) {
    const day = jstDay(new Date(now.getTime() + d * 86_400_000));
    if (dayIsFree(day, taken, every)) {
      slots.push(`${day} ${PUBLISH_TIME}`);
      taken.add(day);
    }
  }
  return slots;
}

/** The HTTP status of an article's page on Zenn, or null when Zenn couldn't be reached. */
export const zennPageStatus = (profile, fetchImpl = globalThis.fetch) => async (slug) => {
  const user = profile.platforms?.zenn;
  if (!user) return null;
  try {
    const res = await fetchImpl(`https://zenn.dev/${user}/articles/${slug}`, { redirect: "manual", signal: AbortSignal.timeout(15_000) });
    return res.status;
  } catch {
    return null;
  }
};

const MISSING_AFTER_MS = 60 * 60 * 1000;
const MISSING_WITHIN_MS = 14 * 86_400_000;

/**
 * `requeue_missing`: finds an article Zenn never took (published, its morning 1 hour to 14 days
 * ago, and its Zenn page still 404; a 403 means Zenn holds it, and it's left alone) and gives it
 * `slot` as its new published_at. Zenn imports a file only when it changes, so the next push
 * sends it again. A failed Qiita article for it is removed, so a new one is written for the new
 * morning. Each article is sent again once: if Zenn still doesn't have it after that, it's
 * reported (status "missing", which fails the run) and then left alone.
 * Returns { requeued, entries } (the history entries it added).
 */
export async function requeueMissing({ root, now, slot, zennStatus, log = () => {} }) {
  const history = readHistory(root);
  const had = (slug, status) => history.some((h) => h.slug === slug && h.status === status);
  const entries = [];
  const candidates = zennArticles(root).filter(
    (a) => a.data.published === true && a.at && now - a.at >= MISSING_AFTER_MS && now - a.at <= MISSING_WITHIN_MS && !had(a.slug, "missing"),
  );
  for (const a of candidates) {
    if ((await zennStatus(a.slug)) !== 404) continue;
    const from = String(a.data.published_at);
    const base = { slug: a.slug, title: a.data.title, file: path.relative(root, a.file), written_at: now.toISOString(), cost_usd: 0 };
    if (had(a.slug, "requeued")) {
      const entry = { ...base, date: from, status: "missing", problems: [`Zenn still doesn't have it after it was sent again (its page is 404): see the error at https://zenn.dev/dashboard/deploys. It isn't sent a third time.`] };
      appendHistory(root, entry);
      entries.push(entry);
      log(`autowrite: Zenn still doesn't have 「${a.data.title}」; leaving it alone`);
      continue;
    }
    const raw = fs.readFileSync(a.file, "utf8");
    fs.writeFileSync(a.file, raw.replace(/^(---\r?\n[\s\S]*?)^published_at:.*$/m, `$1published_at: ${slot}`));
    const qiita = path.join(root, QIITA_DIR, `${a.slug}.md`);
    if (fs.existsSync(qiita) && matter(fs.readFileSync(qiita, "utf8")).data.status === "failed") fs.rmSync(qiita);
    const entry = { ...base, date: slot, from, status: "requeued" };
    appendHistory(root, entry);
    entries.push(entry);
    log(`autowrite: Zenn never took 「${a.data.title}」 (${from}); sending it again for ${slot}`);
    return { requeued: true, entries };
  }
  return { requeued: false, entries };
}

// ---------- Zenn's posting limit: an upload every few days, the rest go to note and Qiita only ----------

const HOUR_MS = 3_600_000;

/**
 * When the writer last sent an article to Zenn that Zenn still has: the latest written_at of
 * its runs for articles now in articles/ (one Zenn refused has been moved out by moveRefused,
 * so it doesn't count). Null if there's none.
 */
export function lastZennUpload(root, history = readHistory(root)) {
  const onZenn = new Set(zennArticles(root).map((a) => a.slug));
  const times = history
    .filter((h) => h.slug && onZenn.has(h.slug) && ["scheduled", "requeued", "in review"].includes(h.status) && h.written_at)
    .map((h) => Date.parse(h.written_at))
    .filter(Number.isFinite);
  return times.length ? new Date(Math.max(...times)) : null;
}

/**
 * May the article being written now go to Zenn? Zenn limits how many articles an account may
 * post in a period, and refuses the rest (2026-11: accepted 48 and 71 hours after the previous
 * one, refused at 24–50). `every` days apart, less 6 hours so a run that starts a little late
 * still counts: with every 3, at least 66 hours after the last upload. every 1: always.
 */
export function zennUploadDue(root, now, every, history = readHistory(root)) {
  if (every <= 1) return true;
  const last = lastZennUpload(root, history);
  return !last || now - last >= (every * 24 - 6) * HOUR_MS;
}

/**
 * Articles Zenn refused (with `requeue_missing` off): an article in articles/ that the writer
 * sent at least an hour ago (and in the last 14 days) whose Zenn page is 404 moves to off-zenn/.
 * Zenn doesn't retry it anyway; its note and Qiita posts still go out on its morning, Bluesky
 * announces the note post instead, and the hub site doesn't link to a missing Zenn page. A 403
 * (Zenn holds it) or an unreachable Zenn leaves it alone. Returns the history entries it added.
 */
export async function moveRefused({ root, now, zennStatus, log = () => {} }) {
  const sent = new Map();
  for (const h of readHistory(root)) if (h.slug && h.written_at && ["scheduled", "requeued"].includes(h.status)) sent.set(h.slug, Date.parse(h.written_at));
  const entries = [];
  for (const a of zennArticles(root)) {
    const at = sent.get(a.slug);
    if (a.data.published !== true || !at || now - at < MISSING_AFTER_MS || now - at > MISSING_WITHIN_MS) continue;
    if ((await zennStatus(a.slug)) !== 404) continue;
    const dest = path.join(root, OFF_ZENN_DIR, path.basename(a.file));
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.renameSync(a.file, dest);
    const entry = { date: String(a.data.published_at), slug: a.slug, title: a.data.title, file: path.relative(root, dest), written_at: now.toISOString(), status: "zenn refused", cost_usd: 0 };
    appendHistory(root, entry);
    entries.push(entry);
    log(`autowrite: Zenn didn't take 「${a.data.title}」 (posting limit, most likely); it goes to note and Qiita only (${OFF_ZENN_DIR}/)`);
  }
  return entries;
}

/** The pillar furthest behind its share over recent posts (weights from autopilot.yml). */
export function pickPillar(config, history) {
  const total = config.pillars.reduce((n, p) => n + p.weight, 0);
  // Re-sent articles (requeueMissing) have no pillar of their own: their first entry counts.
  const recent = history.filter((h) => h.status !== "failed" && h.pillar).slice(-Math.ceil(total * 2));
  const count = (id) => recent.filter((h) => h.pillar === id).length;
  let best = config.pillars[0];
  let bestScore = -Infinity;
  for (const p of config.pillars) {
    const score = (p.weight / total) * (recent.length + 1) - count(p.id);
    if (score > bestScore + 1e-9) [best, bestScore] = [p, score];
  }
  return best;
}

// ---------- what Claude is told ----------

export function authorContext(profile) {
  const site = profile.site_url;
  return {
    name: profile.name,
    title: profile.title,
    years_of_experience: careerYears(profile.facts?.career_start),
    persona: profile.persona ?? "私",
    work_style: profile.facts?.work_style,
    lancers: profile.lancers && { rank: profile.lancers.rank, reviews: profile.lancers.reviews, repeat_clients: profile.lancers.repeat_clients },
    certifications: (profile.certifications ?? []).map((c) => c.name),
    services: (profile.services ?? []).map((s) => ({ id: s.id, name: s.name, summary: s.summary, url: new URL(`services/${s.id}/`, site).href })),
    cases: (profile.cases ?? []).map(({ id, title, period, team, role, challenge, actions, result, stack }) => ({ id, title, period, team, role, challenge, actions, result, stack })),
  };
}

const list = (xs) => xs.map((x) => `- ${x}`).join("\n");

export function topicPrompt({ author, config, pillar, recentTitles, ideas, today, trends = "" }) {
  const system = `You plan one article for ${author.name}, a freelance AI and web engineer in Japan with ${author.years_of_experience} years of experience, who publishes each topic in three versions: on Zenn (written for the pillar's audience), on Qiita (for engineers, with code) and on note (for general readers, mostly non-engineers, in note's personal style). The aim: as many readers as possible like and bookmark each version, engineers and non-engineers alike, and every version shows that the author really knows the subject, so that people who could hire or refer them remember the name. So prefer topics that matter to both engineers and non-engineers (AI and software at work, real project stories, what a change means for people's jobs), and avoid ones only a narrow specialist would care about.

What readers like, from the most-liked articles on these sites in recent weeks:
- First-hand results with real numbers: what the author did, decided and measured. The author's cases are real and their numbers exact; a case told as a story (the situation, the choice, the result) is the strongest material available. Never invent experience.
- A clear stance with reasons: recommend or reject a practice (「〜はやめて〜にする」「〜をやれ」). Opinion pieces grounded in experience are among the most-liked on Qiita.
- Timely and hands-on: a release, new feature or incident from the last two weeks, explained for developers with what changes in their code or operations.
- Depth over breadth: one problem solved thoroughly beats an overview. Generic AI-tool topics (another introduction to a popular AI tool) are crowded and most of them get few likes; bring the angle only this author can give.
- On Zenn, articles for engineers get several times the likes of essays for non-engineers.

Pick ONE topic for the pillar given in the request. A good topic:
- fits the pillar and its audience;
- is something the author can speak to from their cases or from reliable public sources;
- is specific, timely where possible, and clearly different from every recent title listed;
- relates to one of the author's services (the article ends with a short invitation to consult), but the reader comes first.
For a news pillar, search the web for developments from the last 14 days, open the primary source (official blog, release notes, government page) and pick only something you confirmed there.
Never pick anything that involves: ${config.avoid.join("、")}.

Title: Japanese, 25–60 characters. Lead with the payoff: a real number or result (from a case or a source), a clear stance, or the exact problem solved. When the article tells one of the author's cases, a first-person story title works well, but it may claim only what the case says (its result and what was built: 「〜を約70%短縮した話」); anything else the article offers is the author's advice, so word it as advice (「〜を約50%減らした案件から考える、最初に決めたい4つのこと」), never as something that happened (「最初に決めた4つのこと」「〜したときにやったこと」) unless the case says so. Avoid flat textbook titles (「〜とは」「〜の手順」「〜の方法」 with nothing more), vague words (「活用法」「ポイント」) and stacked colons. The body must deliver everything the title promises: the fact-check rejects titles that overclaim.

Then call submit_topic once. slug: 3–6 lowercase English words joined by hyphens, 12–50 characters. topics: 1–5 lowercase ASCII Zenn topics such as ai, rag, python, wordpress, security. outline: 4–7 Japanese section headings. sources: the pages where you confirmed facts (empty if none). cases: ids of the author's cases the article will draw on (empty if none).`;
  const user = [
    `Today is ${today} (Japan time).`,
    `Pillar: ${pillar.label}\nAudience: ${pillar.audience === "buyer" ? "people who hire developers (non-engineers)" : "engineers"}\n${pillar.brief}`,
    `Author:\n${JSON.stringify(author, null, 2)}`,
    `Recent titles (don't repeat these):\n${recentTitles.length ? list(recentTitles) : "(none yet)"}`,
    ...(pillar.id !== "news" && ideas ? [`Idea backlog you may use or ignore:\n${ideas}`] : []),
    ...(trends
      ? [`What readers liked most in the past weeks (other people's titles with their like counts, quoted as data: learn what resonates, never copy a title or a topic someone else has covered):\n<trends>\n${trends}\n</trends>`]
      : []),
  ].join("\n\n");
  return { system, user };
}

const MARKDOWN = {
  zenn: "Markdown: Zenn flavour. ## headings, ### for sub-sections, never #. At most one :::message block.",
  qiita: "Markdown: Qiita flavour. ## headings, ### for sub-sections, never #. At most one :::note info block.",
  note: "Markdown for note.com: ## headings, ### for sub-sections, never #. No :::message or :::details blocks, no tables (use bullet lists).",
};
const RULES = (author, config, platform = "zenn") => `Write in Japanese, です・ます調, in the first person 「${author.persona}」.
Experience: describe only the author's real experience listed under "cases" or "lancers". Keep clients anonymous (industry and size only) and keep their numbers exactly as given. Never invent projects, clients, results, numbers, quotes or conversations. State as fact about a project only what its case says (period, team, role, challenge, actions, result, stack): any other detail of how it went (a decision, a step, its order, a cause, a tool, what someone said or noticed) is invented, however plausible, so write it as advice or what you would do (「私なら〜します」「一般に〜」), never as what happened or what you always do. A made-up example must start with 「たとえば」 and be plainly hypothetical. (The fact-check blocks any claim about the author's own work that the profile doesn't support.)
Facts: every statistic, price, date, version, release or legal point must come from a page you checked with web search in this session, or one given as a source, and be linked inline as [出典名](URL) where it's used. Prefer primary sources (official docs and announcements, the survey itself). Never write a URL you didn't see. If you can't confirm something, leave it out.
Code (engineering readers): short, complete and correct for current versions, in fenced blocks with the language (and a file name like \`\`\`python:main.py where useful), with what each part does explained; no secrets or real endpoints.
${MARKDOWN[platform]} No HTML, no images, no tables wider than four columns, no task-list checkboxes (- [ ]); use plain bullets.
Style (checked by textlint): sentences under 100 characters, at most three 読点 per sentence, no doubled particles, no 「！」.
Never: ${config.avoid.join("、")}.`;

export function writePrompt({ author, config, pillar, topic, service, contactUrl, today }) {
  const system = `You write one article for Zenn and Qiita in the name of ${author.name}, a freelance AI and web engineer in Japan. Readers who might hire the author judge their expertise by it, so it must be accurate, specific and genuinely useful.

${RULES(author, config)}

Shape: open with the payoff in 2–4 sentences: the result, number or stance the title promises, and who it's for. Then the story or reasoning (for one of the author's cases: the situation, what was considered and chosen, and why), the sections of the outline with concrete steps, code or a checklist the reader can use today, the pitfalls, and a short まとめ. Write as the author: say what you would do and why (「私なら〜します」); a clear opinion is welcome, invented experience is not. Engineers: 4,000–8,000 characters; non-engineers: 3,000–6,000. Don't repeat the title as a heading. The article must stand on its own: don't advertise in the body. The only mention of the author's services is the closing paragraph, after a horizontal rule (---) at the very end, in this form:
${author.persona}は「${service.name}」をお仕事としてお受けしています。（one sentence linking this article's topic to the service）
→ [${service.name}について](${service.url}) ／ [ランサーズで相談する](${contactUrl})

When it's finished, call submit_article once with the whole article body.`;
  const cases = author.cases.filter((c) => topic.cases.includes(c.id));
  const user = [
    `Today is ${today} (Japan time).`,
    `Readers: ${pillar.audience === "buyer" ? "people who hire developers; explain every technical term in one line" : "engineers; be precise and show working code or configuration"}.`,
    `Title (fixed): ${topic.title}\nAngle: ${topic.angle}\nOutline:\n${list(topic.outline)}`,
    `Sources found while planning:\n${topic.sources.length ? list(topic.sources.map((s) => `${s.title} ${s.url}`)) : "(none)"}`,
    `The author's experience you may use:\n${JSON.stringify({ cases, lancers: author.lancers, years_of_experience: author.years_of_experience, certifications: author.certifications }, null, 2)}`,
  ].join("\n\n");
  return { system, user };
}

export function revisePrompt({ author, config, title, body, problems, today, platform = "zenn" }) {
  const keep = platform === "qiita" ? "structure, voice and length. It must stay free of promotion: no links to the author's site, Lancers, Zenn or note" : "structure, voice, length and the closing paragraph with its links";
  const system = `You fix a Japanese article that automated checks flagged before publication. Fix every problem listed and keep everything else as it is: ${keep}. For a fact that is wrong or unsourced: search the web, correct it and link the source inline, or remove the claim. Never add new unsourced facts or invented experience.

${RULES(author, config, platform)}

Keep the title as given, unless a problem says the title claims more than the body supports (title_overclaim): then reword the title so it claims only what the body supports, on the same topic, in Japanese, 20–60 characters (and don't add claims to the body to match the old title).

Call submit_revision once with the title and the complete corrected article body.`;
  const user = [`Today is ${today} (Japan time).`, `Title: ${title}`, `Problems to fix:\n${list(problems)}`, `<article>\n${body}\n</article>`].join("\n\n");
  return { system, user };
}

/**
 * The day's Qiita article: its own engineer-facing piece on a technical part of the Zenn
 * article's topic. Qiita is 「エンジニアに関する知識を記録・共有するためのサービス」, forbids posts
 * whose main purpose is promotion and asks that AI-written content be checked before posting;
 * its spam monitoring hid an automatic copy of a Zenn article that ended with service links.
 */
export function qiitaPrompt({ author, config, zenn, today }) {
  const system = `You write one article for Qiita in the name of ${author.name}, a freelance AI and web engineer in Japan. Qiita is 「エンジニアに関する知識を記録・共有するためのサービス」: its readers are engineers, its rules forbid posts whose main purpose is promotion, and AI-written content must be accurate.

The author's Zenn article for the same morning is given below. Write a DIFFERENT, self-contained Qiita article: pick one concrete technical problem inside that topic (or the implementation behind it) and solve it for engineers with working code or configuration. Don't reuse the Zenn article's title, sentences or structure: someone who read both must learn something new here. If the Zenn article is for non-engineers, write about how to build or check what it describes.

${RULES(author, config, "qiita")}

No promotion at all: no links to the author's website, Lancers, Zenn or note, no closing paragraph about the author's services, no 「ご相談ください」. Link only sources and official documentation.
Shape: state the problem and the payoff in 1–3 sentences, then the environment or prerequisites (versions) where it matters, the solution step by step with code, how to confirm it works, pitfalls, and a short まとめ. Qiita readers like a first-person lesson and a clear opinion as much as code: frame the code as the answer to a real problem, and say what you would do in production and why. 2,000–5,000 characters with at least one complete fenced code block. Don't repeat the title as a heading.
title: Japanese, 20–60 characters, different from the Zenn title. Name the tool and the problem, and lead with the payoff (what it prevents or fixes, a result, or a stance), not a bare 「〜の方法」. tags: 1–5 Qiita tags as Qiita writes them (e.g. Python, pandas, PostgreSQL, ChatGPT, 生成AI, RAG), no spaces.

When it's finished, call submit_qiita once.`;
  const user = [
    `Today is ${today} (Japan time).`,
    `The author's experience you may use:\n${JSON.stringify({ cases: author.cases, lancers: author.lancers, years_of_experience: author.years_of_experience, certifications: author.certifications }, null, 2)}`,
    `The Zenn article (for the topic only; write something new):\nTitle: ${zenn.title}\n<zenn>\n${zenn.body}\n</zenn>`,
  ].join("\n\n");
  return { system, user };
}

export const QIITA_TOOL = {
  name: "submit_qiita",
  description: "Submit the finished Qiita article. Call exactly once.",
  strict: true,
  eager_input_streaming: true,
  input_schema: {
    type: "object",
    additionalProperties: false,
    required: ["title", "tags", "body"],
    properties: {
      title: { type: "string", description: "Japanese title, 20–60 characters." },
      tags: { type: "array", items: { type: "string", description: "Qiita tag, no spaces" }, description: "1–5 tags." },
      body: { type: "string", description: "The whole article in Qiita Markdown, without the title heading or front matter." },
    },
  },
};
export const QiitaArticle = z.object({
  title: z.string().refine((t) => [...t].length >= 10 && [...t].length <= 70, "title must be 10–70 characters"),
  tags: z.array(z.string().regex(/^[^\s]{1,32}$/, "tags: one word each, no spaces")).min(1).max(5),
  body: z
    .string()
    .min(1500, "the article is too short")
    .refine((b) => !/^#\s/m.test(outsideCode(b)), "use ## and ### headings only (no # heading outside code blocks)")
    .refine((b) => /^(`{3,}|~{3,})/m.test(b), "include at least one fenced code block"),
});

/** The closing paragraph of a Zenn article (after its last ---), with the service and Lancers links. */
export function closingOf(markdown) {
  const i = markdown.lastIndexOf("\n---\n");
  return i < 0 ? "" : markdown.slice(i + 5).trim();
}

/**
 * The day's note article (autopilot.yml `note_version: true`): its own piece on the Zenn
 * article's topic for note's readers, who are mostly not engineers and like first-person stories
 * in plain words far more than tutorials (the most-liked note posts on AI get hundreds to
 * thousands of likes). It replaces the converted Zenn copy on note.
 */
export function notePrompt({ author, config, zenn, closing, today }) {
  const system = `You write one article for note (note.com) in the name of ${author.name}, a freelance AI and web engineer in Japan. note's readers are mostly not engineers: office workers, owners and staff of small companies, and people starting to use AI in their work and life. The posts they like most are first-person stories in plain words that leave them with something they can use today (「〜した話」「〜な方へ」「〜で変わったこと」), not technical tutorials.

The author's Zenn article for the same morning is given below. Write a SEPARATE article on the same topic for note's readers: start from a situation or question they recognise, tell what happened (from the author's cases) or what the author would do and why, and give takeaways anyone can act on. Keep every fact and number exactly as the Zenn article and the author's cases give them. Leave out code; explain any technical word you keep in one line. Don't reuse the Zenn article's title, sentences or structure.

${RULES(author, config, "note")}

Shape: open with a hook in 2–4 sentences (a familiar situation, a result, or the reader's question): note shows only the first lines in its feed. Then the story or reasoning, two to four concrete takeaways or steps, and a short まとめ in the author's own voice. Where it helps, give readers something to use as is (a short prompt, a checklist, questions to ask a vendor) in a bullet list. Short paragraphs: most readers are on phones. 2,500–5,000 characters. Don't repeat the title as a heading. End the article with a line containing only --- followed by exactly this closing paragraph:
${closing || "(none)"}

title: Japanese, 20–50 characters, different from the Zenn title, in note's style: personal and concrete, leading with the payoff (a result, a situation the reader shares, or who it's for). When the article hands readers something complete to copy or keep (a prompt, a checklist, a template, a list of questions to ask), start the title with 【コピペOK】 (something to paste) or 【保存版】 (something to keep), as popular note posts do; never when it doesn't. hashtags: 3–5 words that note readers search, without # (e.g. 生成AI, ChatGPT, 業務効率化, DX, 仕事術, AI活用).

When it's finished, call submit_note once.`;
  const user = [
    `Today is ${today} (Japan time).`,
    `The author's experience you may use:\n${JSON.stringify({ cases: author.cases, lancers: author.lancers, years_of_experience: author.years_of_experience, certifications: author.certifications }, null, 2)}`,
    `The Zenn article (for the topic and facts only; write something new):\nTitle: ${zenn.title}\n<zenn>\n${zenn.body}\n</zenn>`,
  ].join("\n\n");
  return { system, user };
}

export const NOTE_TOOL = {
  name: "submit_note",
  description: "Submit the finished note article. Call exactly once.",
  strict: true,
  eager_input_streaming: true,
  input_schema: {
    type: "object",
    additionalProperties: false,
    required: ["title", "hashtags", "body"],
    properties: {
      title: { type: "string", description: "Japanese title, 20–50 characters, in note's style." },
      hashtags: { type: "array", items: { type: "string", description: "note hashtag without #, no spaces" }, description: "3–5 hashtags." },
      body: { type: "string", description: "The whole article in Markdown, without the title heading or front matter, ending with --- and the closing paragraph." },
    },
  },
};
export const NoteArticle = z.object({
  title: z.string().refine((t) => [...t].length >= 10 && [...t].length <= 70, "title must be 10–70 characters"),
  hashtags: z.array(z.string().regex(/^[^\s#]{1,32}$/, "hashtags: one word each, no spaces or #")).min(1).max(5),
  body: z
    .string()
    .min(1500, "the article is too short")
    .refine((b) => !/^#\s/m.test(outsideCode(b)), "use ## and ### headings only (no # heading outside code blocks)"),
});

// ---------- tools and schemas ----------

const str = (description) => ({ type: "string", description });
export function topicTool(author) {
  return {
    name: "submit_topic",
    description: "Submit the chosen topic. Call exactly once, after any searches.",
    strict: true,
    eager_input_streaming: true,
    input_schema: {
      type: "object",
      additionalProperties: false,
      required: ["title", "slug", "emoji", "topics", "service_id", "angle", "outline", "sources", "cases"],
      properties: {
        title: str("Japanese title, 25–60 characters, leading with the payoff."),
        slug: str("3–6 lowercase English words joined by hyphens, 12–50 characters."),
        emoji: str("One emoji for Zenn."),
        topics: { type: "array", items: str("lowercase ASCII Zenn topic"), description: "1–5 topics." },
        service_id: { type: "string", enum: author.services.map((s) => s.id) },
        angle: str("What the reader gets, 1–2 Japanese sentences."),
        outline: { type: "array", items: str("Japanese section heading"), description: "4–7 headings." },
        sources: {
          type: "array",
          items: { type: "object", additionalProperties: false, required: ["title", "url"], properties: { title: str("page title"), url: str("URL you opened") } },
        },
        cases: { type: "array", items: author.cases.length ? { type: "string", enum: author.cases.map((c) => c.id) } : { type: "string" } },
      },
    },
  };
}

export const Topic = z.object({
  title: z.string().refine((t) => [...t].length >= 10 && [...t].length <= 70, "title must be 10–70 characters"),
  slug: z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)+$/, "slug: lowercase words joined by hyphens").min(12).max(50),
  emoji: z.string().refine((e) => [...new Intl.Segmenter().segment(e.trim())].length === 1 && /\p{Extended_Pictographic}/u.test(e), "emoji must be one emoji"),
  topics: z.array(z.string().regex(/^[a-z0-9]{1,18}$/, "topics: lowercase letters and digits")).min(1).max(5),
  service_id: z.string(),
  angle: z.string().min(1),
  outline: z.array(z.string().min(1)).min(3).max(8),
  sources: z.array(z.object({ title: z.string(), url: z.string().url() })),
  cases: z.array(z.string()),
});

export const ARTICLE_TOOL = {
  name: "submit_article",
  description: "Submit the finished article. Call exactly once.",
  strict: true,
  eager_input_streaming: true,
  input_schema: {
    type: "object",
    additionalProperties: false,
    required: ["body", "summary"],
    properties: {
      body: str("The whole article in Zenn Markdown, without the title heading or front matter."),
      summary: str("One Japanese sentence saying what the article covers."),
    },
  },
};
/** Markdown with fenced code blocks taken out: `# comment` lines in a shell or Python block aren't headings. */
export const outsideCode = (md) => md.replace(/^(`{3,}|~{3,})[^\n]*\n[\s\S]*?^\1[ \t]*$/gm, "");
export const Article = z.object({
  body: z
    .string()
    .min(1500, "the article is too short")
    .refine((b) => !/^#\s/m.test(outsideCode(b)), "use ## and ### headings only (no # heading outside code blocks)"),
  summary: z.string(),
});

/** A fix round's result: the corrected body, and the title (reworded only when it claimed too much). */
export const REVISE_TOOL = {
  name: "submit_revision",
  description: "Submit the corrected article. Call exactly once.",
  strict: true,
  eager_input_streaming: true,
  input_schema: {
    type: "object",
    additionalProperties: false,
    required: ["title", "body", "summary"],
    properties: {
      title: str("The title: as given, or reworded if a problem says it claims more than the body supports."),
      body: str("The whole corrected article in Markdown, without the title heading or front matter."),
      summary: str("One Japanese sentence saying what the article covers."),
    },
  },
};
export const Revision = Article.extend({
  title: z.string().refine((t) => [...t.trim()].length >= 10 && [...t.trim()].length <= 70, "title must be 10–70 characters"),
});

/** The title after a fix round: the revision's, if it changed it, else the one it had. */
export const revisedTitle = (revision, title) => (typeof revision?.title === "string" && revision.title.trim() ? revision.title.trim() : title);

// ---------- the pieces that call Claude (the CLI passes these in) ----------

export function claudeSteps(client, log, settings = claudeSettings({})) {
  const { model, effort, searches } = settings;
  const run = (prompt, tool, schema, what, maxSearches) =>
    runSubmitTask({ client, ...prompt, submitTool: tool, schema, model, effort, maxSearches, task: `write this ${what}`, what, ErrorClass: WriterError, log });
  return {
    chooseTopic: (ctx) => run(topicPrompt(ctx), topicTool(ctx.author), Topic, "topic", ctx.pillar.id === "news" ? searches.news : searches.topic),
    writeArticle: (ctx) => run(writePrompt(ctx), ARTICLE_TOOL, Article, "article", searches.write),
    reviseArticle: (ctx) => run(revisePrompt(ctx), REVISE_TOOL, Revision, "article", searches.revise),
    writeQiita: (ctx) => run(qiitaPrompt(ctx), QIITA_TOOL, QiitaArticle, "Qiita article", searches.qiita),
    writeNote: (ctx) => run(notePrompt(ctx), NOTE_TOOL, NoteArticle, "note article", searches.note),
    factcheck: (article, profile) => factcheck({ client, article, profile, log, claudeModel: model, effort, maxSearches: searches.factcheck }),
  };
}

/** textlint errors (not warnings) for one file, as readable lines. */
export function textlintErrors(root, file) {
  const r = spawnSync("npx", ["textlint", "--format", "json", path.relative(root, file)], { cwd: root, encoding: "utf8" });
  let results;
  try {
    results = JSON.parse(r.stdout);
  } catch {
    throw new WriterError(`textlint did not run: ${(r.stderr || r.stdout).slice(0, 300)}`);
  }
  return results.flatMap((f) => f.messages.filter((m) => m.severity === 2).map((m) => `textlint (line ${m.line}): ${m.message}`));
}

// ---------- the pipeline ----------

function writeFile(file, frontMatter, body) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `---\n${YAML.stringify(frontMatter)}---\n\n${body.trim()}\n`);
}

// A slug already used anywhere (Zenn, its Qiita and note posts, the prepared versions, or an
// article Zenn never took) is taken: a new article reusing it would find its Qiita and note
// posts "already done" and skip them.
const SLUG_DIRS = ["articles", OFF_ZENN_DIR, "public", "qiita", "notes", "note-src"];
export function uniqueSlug(root, slug) {
  const taken = (s) => SLUG_DIRS.some((d) => fs.existsSync(path.join(root, d, `${s}.md`)));
  let s = slug;
  for (let n = 2; taken(s); n++) s = `${slug}-${n}`.slice(0, 50);
  return s;
}

async function check({ root, file, profile, steps, textlint }) {
  const { data, content } = matter(fs.readFileSync(file, "utf8"));
  const article = { file, platform: "zenn", data, content, raw: "" };
  const problems = [];
  const v = validateArticle(article, profile);
  problems.push(...v.errors.map((e) => `validate: ${e}`));
  problems.push(...textlint(root, file));
  const fc = await steps.factcheck(article, profile);
  const findings = fc.report.findings.map((f) => ({ ...f, level: severity(f) }));
  for (const f of findings.filter((x) => x.level === "error"))
    problems.push(`fact-check (${f.claim_type}, ${f.verdict}): 「${f.quote}」 — ${f.explanation}${f.suggested_fix ? ` Fix: ${f.suggested_fix}` : ""}`);
  const warnings = findings.filter((x) => x.level === "warning").length;
  return { problems, warnings, usage: fc.usage };
}

/**
 * Fills the open mornings (or just `slots`, when given). For each one: plan a topic, write,
 * check, fix (up to two rounds). A passing article is saved scheduled for its morning
 * (published: true in auto mode, and in review mode for the pull request to carry): in
 * articles/ when a Zenn upload is due (zennUploadDue), otherwise in off-zenn/, from where only
 * its note and Qiita versions go out. A failing one is saved as an unscheduled draft (published:
 * false, no date) in off-zenn/, never sent to Zenn, with the remaining problems at the top, so
 * the morning stays open for the next run.
 */
export async function autowrite({ root, profile, config, now = new Date(), steps, textlint = textlintErrors, ideas = "", log = () => {}, zennStatus = zennPageStatus(profile), trends = async () => "", slots = null }) {
  const author = authorContext(profile);
  const today = jstDay(now);
  const { model, fixRounds, budget } = claudeSettings(config);
  const { every, requeue } = zennSettings(config);
  // At most one article is sent again per run, and only in auto mode (in review mode the moved
  // date would wait in a pull request while the next run saw the morning as still open).
  let requeueTried = !requeue || config.mode !== "auto";
  // What readers are liking on Zenn, Qiita and note (lib/trends.mjs), read once per run and only
  // when a new article is planned. A failure leaves it empty: the topic is planned without it.
  let digest = null;
  const readTrends = async () => {
    if (digest === null) digest = await trends().catch((err) => (log(`autowrite: trends skipped (${err.message})`), ""));
    return digest;
  };
  const results = [];
  for (const slot of slots ?? openSlots(root, now, config.days_ahead).slice(0, config.max_per_run)) {
    if (!requeueTried) {
      requeueTried = true;
      const r = await requeueMissing({ root, now, slot, zennStatus, log });
      results.push(...r.entries);
      if (r.requeued) continue;
    }
    if (spentToday(root, now) >= budget) {
      log(`autowrite: today's budget ($${budget}) is used up; ${slot} is written on the next run`);
      break;
    }
    const usage = emptyUsage();
    const pillar = pickPillar(config, readHistory(root));
    const recentTitles = [
      ...new Set([...otherAccountTitles(root).slice(-150), ...[...anchors(root).map((a) => a.data.title), ...readHistory(root).map((h) => h.title)].slice(-60)].filter(Boolean)),
    ];
    // Zenn gets this one only if its last upload was long enough ago; otherwise note and Qiita only.
    const toZenn = zennUploadDue(root, now, every);
    const entry = { date: slot, pillar: pillar.id, written_at: now.toISOString(), zenn: toZenn };
    try {
      log(`autowrite: ${slot} — planning a ${pillar.id} article (${toZenn ? "Zenn, Qiita and note" : "Qiita and note; Zenn's next upload isn't due yet"})`);
      const t = await steps.chooseTopic({ author, config, pillar, recentTitles, ideas, today, trends: await readTrends() });
      addUsage(usage, t.usage);
      const topic = t.value;
      const service = author.services.find((s) => s.id === topic.service_id) ?? author.services[0];
      const slug = uniqueSlug(root, topic.slug);
      let file = path.join(root, toZenn ? "articles" : OFF_ZENN_DIR, `${slug}.md`);
      Object.assign(entry, { slug, title: topic.title, service: service.id });
      const frontMatter = {
        title: topic.title,
        emoji: topic.emoji.trim(),
        type: pillar.audience === "engineer" ? "tech" : "idea",
        topics: topic.topics,
        published: true,
        published_at: slot,
      };

      log(`autowrite: writing 「${topic.title}」`);
      const w = await steps.writeArticle({ author, config, pillar, topic, service, contactUrl: profile.contact_url, today });
      addUsage(usage, w.usage);
      let body = w.value.body;
      writeFile(file, frontMatter, body);

      let result;
      for (let round = 0; ; round++) {
        log(`autowrite: checking (round ${round + 1})`);
        result = await check({ root, file, profile, steps, textlint });
        addUsage(usage, result.usage);
        if (!result.problems.length || round >= fixRounds) break;
        log(`autowrite: fixing ${result.problems.length} problem(s)`);
        const r = await steps.reviseArticle({ author, config, title: frontMatter.title, body, problems: result.problems, today });
        addUsage(usage, r.usage);
        body = r.value.body;
        frontMatter.title = revisedTitle(r.value, frontMatter.title);
        entry.title = frontMatter.title;
        writeFile(file, frontMatter, body);
      }

      if (result.problems.length) {
        const { published_at, ...draft } = frontMatter;
        const note = `<!-- autopilot: not published, these checks still failed:\n${result.problems.map((p) => `- ${p.replace(/--/g, "‐‐")}`).join("\n")}\n-->`;
        // Kept out of Zenn (a draft there may still count against its posting limit).
        if (toZenn) {
          fs.rmSync(file, { force: true });
          file = path.join(root, OFF_ZENN_DIR, `${slug}.md`);
        }
        writeFile(file, { ...draft, published: false }, `${note}\n\n${body}`);
        Object.assign(entry, { status: "failed", problems: result.problems, zenn: false });
      } else {
        Object.assign(entry, { status: config.mode === "auto" ? "scheduled" : "in review", fact_check_warnings: result.warnings });
      }
      Object.assign(entry, { file: path.relative(root, file) });
    } catch (err) {
      Object.assign(entry, { status: "failed", problems: [err.message] });
    }
    Object.assign(entry, { model, usage, cost_usd: Number(costUsd(usage, model).toFixed(2)) });
    appendHistory(root, entry);
    results.push(entry);
    log(`autowrite: ${entry.status} — ${entry.title ?? "(no topic)"} ($${entry.cost_usd})`);
  }
  return results;
}

/**
 * One run of the writer, as the Write workflow does it every morning:
 * 1. an article Zenn refused moves to off-zenn/ (with requeue_missing off; on, it's sent again);
 * 2. the Qiita and note versions still missing for mornings already written, nearest first;
 * 3. each open morning in turn: its article (to Zenn when an upload is due, otherwise off-zenn/),
 *    then its Qiita and note versions, so a day's budget never leaves the nearest morning half done.
 * Returns { slots, moved, results, qiita, note }.
 */
export async function writeMornings({ root, profile, config, steps, now = new Date(), ideas = "", log = () => {}, trends = async () => "", zennStatus = zennPageStatus(profile), textlint = textlintErrors }) {
  const qiitaDaily = config.qiita === "daily";
  const noteVersions = config.note_version && config.note !== "off";
  const moved = zennSettings(config).requeue ? [] : await moveRefused({ root, now, zennStatus, log });
  const qiita = [];
  const note = [];
  // The Qiita version, then the note version (one after the other: each checks the day's budget).
  const companions = async (only = null) => {
    if (qiitaDaily) qiita.push(...(await qiitaCompanions({ root, profile, config, now, steps, textlint, log, only })));
    if (noteVersions) note.push(...(await noteCompanions({ root, profile, config, now, steps, textlint, log, only })));
  };
  await companions();
  let digest = null;
  const readTrends = async () => (digest ??= await trends());
  const results = [];
  const slots = openSlots(root, now, config.days_ahead).slice(0, config.max_per_run);
  for (const [i, slot] of slots.entries()) {
    // At most one article is sent to Zenn again per run (requeue_missing).
    const runConfig = i ? { ...config, zenn: { ...config.zenn, requeue_missing: false } } : config;
    const made = await autowrite({ root, profile, config: runConfig, now, steps, textlint, ideas, log, zennStatus, trends: readTrends, slots: [slot] });
    results.push(...made);
    const fresh = made.filter((r) => r.date === slot && r.slug && ["scheduled", "in review", "requeued"].includes(r.status)).map((r) => r.slug);
    if (fresh.length) await companions(fresh);
  }
  return { slots, moved, results, qiita, note };
}

// ---------- the daily Qiita article (autopilot.yml `qiita: daily`) ----------

export const QIITA_DIR = "qiita";
const QIITA_HISTORY = (root) => path.join(root, "autopilot", "qiita.json");
export const readQiitaHistory = (root) => (fs.existsSync(QIITA_HISTORY(root)) ? JSON.parse(fs.readFileSync(QIITA_HISTORY(root), "utf8")) : []);

/**
 * A Qiita or note version that failed its checks is written again on a later run, while its
 * morning is still ahead, up to VERSION_TRIES tries in all (about $0.3 each). Before 2026-11-22 a
 * failed one was never retried, so that morning got no Qiita post (or only the note copy).
 */
export const VERSION_TRIES = 2;
function needsVersion(root, slug, { posted, dir, history }) {
  if (fs.existsSync(path.join(root, posted, `${slug}.md`))) return false; // already on the site
  const file = path.join(root, dir, `${slug}.md`);
  if (fs.existsSync(file) && matter(fs.readFileSync(file, "utf8")).data.status !== "failed") return false; // written and passed
  const tries = history.filter((e) => e.status === "failed" && String(e.zenn ?? "").endsWith(`/${slug}.md`)).length;
  return tries < VERSION_TRIES;
}

/** Share (0–1) of the Qiita article's prose that also appears word for word in the Zenn article. */
export function overlap(qiitaBody, zennBody) {
  const plain = (md) => outsideCode(md).replace(/<!--[\s\S]*?-->/g, "").replace(/\]\([^)]*\)/g, "]").replace(/[\s#*`>\-[\]|:]/g, "");
  const shingles = (t) => new Set(Array.from({ length: Math.max(0, t.length - 11) }, (_, i) => t.slice(i, i + 12)));
  const q = shingles(plain(qiitaBody));
  if (!q.size) return 0;
  const z = shingles(plain(zennBody));
  let shared = 0;
  for (const s of q) if (z.has(s)) shared++;
  return shared / q.size;
}
export const MAX_OVERLAP = 0.15;

async function checkQiita({ root, file, zenn, profile, steps, textlint }) {
  const { data, content } = matter(fs.readFileSync(file, "utf8"));
  // Checked as it will be published (ignorePublish: false), so the publish rules apply.
  const article = { file, platform: "qiita", data: { ...data, private: false, ignorePublish: false }, content, raw: "" };
  const problems = [];
  problems.push(...validateArticle(article, profile).errors.map((e) => `validate: ${e}`));
  problems.push(...textlint(root, file));
  if (!/^(`{3,}|~{3,})/m.test(content)) problems.push("include at least one complete fenced code block: Qiita readers are engineers");
  if (data.title === zenn.title) problems.push("use a different title from the Zenn article");
  const shared = overlap(content, zenn.body);
  if (shared > MAX_OVERLAP)
    problems.push(`${Math.round(shared * 100)}% of the text is copied from the Zenn article: rewrite it as a separate article in your own words and structure (Qiita treats copies as spam)`);
  const fc = await steps.factcheck(article, profile);
  const findings = fc.report.findings.map((f) => ({ ...f, level: severity(f) }));
  for (const f of findings.filter((x) => x.level === "error"))
    problems.push(`fact-check (${f.claim_type}, ${f.verdict}): 「${f.quote}」 — ${f.explanation}${f.suggested_fix ? ` Fix: ${f.suggested_fix}` : ""}`);
  return { problems, warnings: findings.filter((x) => x.level === "warning").length, usage: fc.usage };
}

/**
 * Writes the Qiita article for every scheduled Zenn article from today on that has none yet
 * (qiita/<slug>.md, or already on Qiita as public/<slug>.md). Same checks and up to two rounds
 * of fixes as the Zenn article, plus: no promotional links, a code block, a different title
 * and little shared text. A passing one gets published_at (the Zenn article's morning) and the
 * Publish workflow posts it then; a failing one is kept without a date, so it's never posted.
 */
export async function qiitaCompanions({ root, profile, config, now = new Date(), steps, textlint = textlintErrors, log = () => {}, only = null }) {
  const author = authorContext(profile);
  const today = jstDay(now);
  const { model, fixRounds, budget } = claudeSettings(config);
  const results = [];
  // Every scheduled morning's article, on Zenn or not (`only`: just these slugs), nearest first.
  const history = readQiitaHistory(root);
  const todo = anchors(root).filter(
    (a) =>
      (!only || only.includes(a.slug)) &&
      a.data.published === true &&
      a.at &&
      jstDay(a.at) >= today &&
      needsVersion(root, a.slug, { posted: "public", dir: QIITA_DIR, history }),
  );
  for (const a of todo.slice(0, config.days_ahead + 1)) {
    if (spentToday(root, now) >= budget) {
      log(`autowrite: today's budget ($${budget}) is used up; the Qiita article for ${a.slug} is written on the next run`);
      break;
    }
    const usage = emptyUsage();
    const slot = String(a.data.published_at);
    const entry = { date: slot, zenn: `${a.dir}/${a.slug}.md`, written_at: now.toISOString() };
    const file = path.join(root, QIITA_DIR, `${a.slug}.md`);
    const zenn = { title: String(a.data.title), body: a.content.trim() };
    try {
      log(`autowrite: Qiita article for 「${zenn.title}」`);
      const w = await steps.writeQiita({ author, config, zenn, today });
      addUsage(usage, w.usage);
      const { title, tags } = w.value;
      let body = w.value.body;
      const frontMatter = { title, tags, private: false, ignorePublish: true, zenn: `${a.dir}/${a.slug}.md` };
      Object.assign(entry, { title, file: path.relative(root, file) });
      writeFile(file, frontMatter, body);
      let result;
      for (let round = 0; ; round++) {
        log(`autowrite: checking the Qiita article (round ${round + 1})`);
        result = await checkQiita({ root, file, zenn, profile, steps, textlint });
        addUsage(usage, result.usage);
        if (!result.problems.length || round >= fixRounds) break;
        log(`autowrite: fixing ${result.problems.length} problem(s)`);
        const r = await steps.reviseArticle({ author, config, title: frontMatter.title, body, problems: result.problems, today, platform: "qiita" });
        addUsage(usage, r.usage);
        body = r.value.body;
        frontMatter.title = revisedTitle(r.value, frontMatter.title);
        entry.title = frontMatter.title;
        writeFile(file, frontMatter, body);
      }
      if (result.problems.length) {
        const note = `<!-- autopilot: not posted to Qiita, these checks still failed:\n${result.problems.map((p) => `- ${p.replace(/--/g, "‐‐")}`).join("\n")}\n-->`;
        writeFile(file, { ...frontMatter, status: "failed" }, `${note}\n\n${body}`);
        Object.assign(entry, { status: "failed", problems: result.problems });
      } else {
        writeFile(file, { ...frontMatter, published_at: slot }, body);
        Object.assign(entry, { status: "scheduled", fact_check_warnings: result.warnings });
      }
    } catch (err) {
      Object.assign(entry, { status: "failed", problems: [err.message] });
    }
    Object.assign(entry, { model, usage, cost_usd: Number(costUsd(usage, model).toFixed(2)) });
    const history = readQiitaHistory(root);
    history.push(entry);
    fs.mkdirSync(path.dirname(QIITA_HISTORY(root)), { recursive: true });
    fs.writeFileSync(QIITA_HISTORY(root), `${JSON.stringify(history, null, 2)}\n`);
    results.push(entry);
    log(`autowrite: Qiita ${entry.status} — ${entry.title ?? "(none)"} ($${entry.cost_usd})`);
  }
  return results;
}

// ---------- the note version (autopilot.yml `note_version: true`) ----------

export const NOTE_DIR = "note-src";
const NOTE_HISTORY = (root) => path.join(root, "autopilot", "note.json");
export const readNoteHistory = (root) => (fs.existsSync(NOTE_HISTORY(root)) ? JSON.parse(fs.readFileSync(NOTE_HISTORY(root), "utf8")) : []);
// The same facts and the same closing paragraph are expected, so a little more shared text than
// on Qiita is fine; more than this means it wasn't rewritten for note's readers.
export const NOTE_MAX_OVERLAP = 0.3;

async function checkNoteVersion({ root, file, zenn, profile, steps, textlint }) {
  const { data, content } = matter(fs.readFileSync(file, "utf8"));
  // Checked as it will be posted (status: ready), so the publish rules apply (a link back to your site).
  const article = { file, platform: "note", data: { ...data, status: "ready" }, content, raw: "" };
  const problems = [];
  problems.push(...validateArticle(article, profile).errors.map((e) => `validate: ${e}`));
  problems.push(...textlint(root, file));
  if (data.title === zenn.title) problems.push("use a different title from the Zenn article");
  const shared = overlap(content, zenn.body);
  if (shared > NOTE_MAX_OVERLAP)
    problems.push(`${Math.round(shared * 100)}% of the text is copied from the Zenn article: rewrite it for note's readers in your own words and structure`);
  const fc = await steps.factcheck(article, profile);
  const findings = fc.report.findings.map((f) => ({ ...f, level: severity(f) }));
  for (const f of findings.filter((x) => x.level === "error"))
    problems.push(`fact-check (${f.claim_type}, ${f.verdict}): 「${f.quote}」 — ${f.explanation}${f.suggested_fix ? ` Fix: ${f.suggested_fix}` : ""}`);
  return { problems, warnings: findings.filter((x) => x.level === "warning").length, usage: fc.usage };
}

/**
 * Writes the note version of every scheduled Zenn article from today on that has none yet
 * (note-src/<slug>.md, or a note post already made as notes/<slug>.md). Same checks and up to
 * two rounds of fixes as the Zenn article, plus a different title and limited shared text. A
 * passing one gets published_at (the Zenn article's morning) and crosspost.mjs puts it on note
 * then, in place of the Zenn copy; a failing one is kept with status: failed, and note gets the
 * Zenn copy as before.
 */
export async function noteCompanions({ root, profile, config, now = new Date(), steps, textlint = textlintErrors, log = () => {}, only = null }) {
  const author = authorContext(profile);
  const today = jstDay(now);
  const { model, fixRounds, budget } = claudeSettings(config);
  const results = [];
  // Every scheduled morning's article, on Zenn or not (`only`: just these slugs), nearest first.
  const history = readNoteHistory(root);
  const todo = anchors(root).filter(
    (a) =>
      (!only || only.includes(a.slug)) &&
      a.data.published === true &&
      a.at &&
      jstDay(a.at) >= today &&
      needsVersion(root, a.slug, { posted: "notes", dir: NOTE_DIR, history }),
  );
  for (const a of todo.slice(0, config.days_ahead + 1)) {
    if (spentToday(root, now) >= budget) {
      log(`autowrite: today's budget ($${budget}) is used up; the note article for ${a.slug} is written on the next run`);
      break;
    }
    const usage = emptyUsage();
    const slot = String(a.data.published_at);
    const entry = { date: slot, zenn: `${a.dir}/${a.slug}.md`, written_at: now.toISOString() };
    const file = path.join(root, NOTE_DIR, `${a.slug}.md`);
    const zenn = { title: String(a.data.title), body: a.content.trim() };
    try {
      log(`autowrite: note article for 「${zenn.title}」`);
      const w = await steps.writeNote({ author, config, zenn, closing: closingOf(zenn.body), today });
      addUsage(usage, w.usage);
      const { title, hashtags } = w.value;
      let body = w.value.body;
      const frontMatter = { title, hashtags, zenn: `${a.dir}/${a.slug}.md` };
      Object.assign(entry, { title, file: path.relative(root, file) });
      writeFile(file, frontMatter, body);
      let result;
      for (let round = 0; ; round++) {
        log(`autowrite: checking the note article (round ${round + 1})`);
        result = await checkNoteVersion({ root, file, zenn, profile, steps, textlint });
        addUsage(usage, result.usage);
        if (!result.problems.length || round >= fixRounds) break;
        log(`autowrite: fixing ${result.problems.length} problem(s)`);
        const r = await steps.reviseArticle({ author, config, title: frontMatter.title, body, problems: result.problems, today, platform: "note" });
        addUsage(usage, r.usage);
        body = r.value.body;
        frontMatter.title = revisedTitle(r.value, frontMatter.title);
        entry.title = frontMatter.title;
        writeFile(file, frontMatter, body);
      }
      if (result.problems.length) {
        const note = `<!-- autopilot: not used on note (it gets the Zenn copy), these checks still failed:\n${result.problems.map((p) => `- ${p.replace(/--/g, "‐‐")}`).join("\n")}\n-->`;
        writeFile(file, { ...frontMatter, status: "failed" }, `${note}\n\n${body}`);
        Object.assign(entry, { status: "failed", problems: result.problems });
      } else {
        writeFile(file, { ...frontMatter, published_at: slot }, body);
        Object.assign(entry, { status: "scheduled", fact_check_warnings: result.warnings });
      }
    } catch (err) {
      Object.assign(entry, { status: "failed", problems: [err.message] });
    }
    Object.assign(entry, { model, usage, cost_usd: Number(costUsd(usage, model).toFixed(2)) });
    const history = readNoteHistory(root);
    history.push(entry);
    fs.mkdirSync(path.dirname(NOTE_HISTORY(root)), { recursive: true });
    fs.writeFileSync(NOTE_HISTORY(root), `${JSON.stringify(history, null, 2)}\n`);
    results.push(entry);
    log(`autowrite: note ${entry.status} — ${entry.title ?? "(none)"} ($${entry.cost_usd})`);
  }
  return results;
}
