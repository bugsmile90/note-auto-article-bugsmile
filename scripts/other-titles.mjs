// Adds the titles in other repos' autopilot logs to autopilot/other-account.json (keeps the
// ones already there, so a repo that can't be read loses nothing).
// Usage: node scripts/other-titles.mjs <label> <repo root>... (reads autopilot/{history,note,qiita}.json
// and the front-matter titles in articles/, off-zenn/, notes/, note-src/, public/ and qiita/)
import fs from "node:fs";
import path from "node:path";

const out = path.join(import.meta.dirname, "..", "autopilot", "other-account.json");
const saved = fs.existsSync(out) ? JSON.parse(fs.readFileSync(out, "utf8")) : {};
const titles = new Set(saved.titles ?? []);
const sources = new Set(saved.sources ?? []);
const args = process.argv.slice(2);
for (let i = 0; i + 1 < args.length; i += 2) {
  const [label, repo] = [args[i], args[i + 1]];
  const dir = path.join(repo, "autopilot");
  let n = 0;
  for (const d of ["articles", "off-zenn", "notes", "note-src", "public", "qiita"]) {
    const folder = path.join(repo, d);
    if (!fs.existsSync(folder)) continue;
    for (const f of fs.readdirSync(folder).filter((x) => x.endsWith(".md"))) {
      const m = /^---\n[\s\S]*?^title:\s*["']?(.+?)["']?\s*$/m.exec(fs.readFileSync(path.join(folder, f), "utf8"));
      if (m && !titles.has(m[1])) (titles.add(m[1]), n++);
    }
  }
  for (const f of ["history", "note", "qiita"]) {
    const file = path.join(dir, `${f}.json`);
    if (!fs.existsSync(file)) continue;
    let list;
    try {
      list = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      continue;
    }
    for (const h of Array.isArray(list) ? list : []) if (h?.title && h.status !== "failed" && !titles.has(h.title)) (titles.add(h.title), n++);
  }
  sources.add(label);
  console.log(`${label}: ${n} new titles`);
}
fs.writeFileSync(out, `${JSON.stringify({ sources: [...sources], titles: [...titles] }, null, 2)}\n`);
console.log(`${titles.size} titles in all`);
