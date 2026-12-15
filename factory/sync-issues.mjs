#!/usr/bin/env node
// Creates GitHub labels, milestones and one issue per `## Txx · Title` section of factory/backlog.md.
// Idempotent: tasks whose "Txx ·" title already exists as an issue are skipped (their numbers are still mapped).
// Usage: node factory/sync-issues.mjs [--dry-run]
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

const dry = process.argv.includes('--dry-run');
const gh = (...args) => execFileSync('gh', args, { encoding: 'utf8' }).trim();
const ghJson = (...args) => JSON.parse(gh(...args));

const src = readFileSync(new URL('./backlog.md', import.meta.url), 'utf8');
const sections = src.split(/^## (?=T\d+ · )/m).slice(1);
const tasks = sections.map((s) => {
  const [head, ...rest] = s.split('\n');
  const [, id, title] = head.match(/^(T\d+) · (.+)$/);
  const meta = {};
  let i = 0;
  for (; i < rest.length && /^(milestone|depends|labels):/.test(rest[i]); i++) {
    const [k, v] = rest[i].split(/:(.*)/s);
    meta[k] = v.trim();
  }
  return {
    id,
    title: `${id} · ${title.trim()}`,
    milestone: meta.milestone,
    depends: (meta.depends || '').split(',').map((d) => d.trim()).filter(Boolean),
    labels: ['factory', ...(meta.labels || '').split(',').map((l) => l.trim()).filter(Boolean)],
    body: rest.slice(i).join('\n').replace(/\n---\s*$/, '').trim(),
  };
});
console.log(`Parsed ${tasks.length} tasks`);
if (dry) { for (const t of tasks) console.log(t.title, '| deps:', t.depends.join(',') || '-', '|', t.milestone); process.exit(0); }

// Labels
const labelColors = { factory: 'B0502C', 'factory:in-progress': 'C68B2C', 'factory:blocked': 'B93A2E', 'factory:triage': '6B6158' };
const existingLabels = new Set(ghJson('label', 'list', '--limit', '200', '--json', 'name').map((l) => l.name));
for (const name of new Set([...Object.keys(labelColors), ...tasks.flatMap((t) => t.labels)])) {
  if (!existingLabels.has(name)) gh('label', 'create', name, '--color', labelColors[name] || 'E6DDD0');
}

// Milestones
const repo = gh('repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner');
const existingMs = new Set(ghJson('api', `repos/${repo}/milestones?state=all&per_page=100`).map((m) => m.title));
for (const ms of new Set(tasks.map((t) => t.milestone))) {
  if (!existingMs.has(ms)) gh('api', `repos/${repo}/milestones`, '-f', `title=${ms}`);
}

// Issues: pass 1 create, pass 2 resolve dependency numbers
const existing = ghJson('issue', 'list', '--label', 'factory', '--state', 'all', '--limit', '500', '--json', 'number,title');
const num = {};
for (const t of tasks) {
  const found = existing.find((e) => e.title.startsWith(`${t.id} · `));
  if (found) { num[t.id] = found.number; t.skip = true; continue; }
  const url = gh('issue', 'create', '--title', t.title, '--milestone', t.milestone,
    '--label', t.labels.join(','), '--body', `**Depends on:** _(resolving)_\n\n${t.body}`);
  num[t.id] = Number(url.split('/').pop());
  console.log(`#${num[t.id]}  ${t.title}`);
}
for (const t of tasks) {
  if (t.skip) continue;
  const missing = t.depends.filter((d) => !num[d]);
  if (missing.length) throw new Error(`${t.id} depends on unknown ${missing.join(',')}`);
  const deps = t.depends.map((d) => `#${num[d]}`).join(', ') || 'none';
  gh('issue', 'edit', String(num[t.id]), '--body', `**Depends on:** ${deps}\n\n${t.body}`);
}
console.log('Done.');
