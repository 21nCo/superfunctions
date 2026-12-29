import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { linkProblems } from './bare-readme.mjs';
import { REPO_ROOT } from './owners.mjs';

const CHECKLISTS = [
  { source: 'datafn/checklist.md', packages: ['datafn/client'], id: 'datafn-checklist', version: '1' },
];

const GENERATE = 'node scripts/function-checklists.mjs';

function renderChecklist({ source, id, version }, markdown) {
  const lines = markdown.replaceAll('\r\n', '\n').replace(/\n$/, '').split('\n');
  if (lines.length > 60) throw new Error(`${source}: at most 60 lines (found ${lines.length})`);

  const [title, purpose, ...items] = lines.filter(line => line.trim());
  if (!/^# \S/.test(title ?? '') || !/^\S/.test(purpose ?? '') || /^(?:[#*-]|\+(?:\s|$)|\d+[.)] )/.test(purpose)) {
    throw new Error(`${source}: start with a title (# Title) and a one-line purpose`);
  }

  let count = 0;
  for (const line of items) {
    if (/^- \S/.test(line)) count += 1;
    else if (count === 0 || !/^ {2}\S/.test(line)) {
      throw new Error(`${source}: use a bulleted list (- item) with continuation lines indented by two spaces`);
    } else if (/^(?:[-+*]|\d{1,9}[.)])(?:\s|$)/.test(line.slice(2))) {
      throw new Error(`${source}: use a flat checklist without nested list items`);
    }
  }
  if (count === 0 || count > 12) throw new Error(`${source}: use 1 to 12 checklist items (found ${count})`);

  const body = `${lines.join('\n').trimEnd()}\n`;
  const links = linkProblems(body);
  if (links.length) throw new Error(`${source}: ${links.join('\n')}`);

  const generated = `<!-- Generated from ${source}. Edit the source, then regenerate. -->`;
  const instructions = `${generated}\n\n${body}`;
  const frontmatter = `---\nname: ${id}\ndescription: ${JSON.stringify(purpose)}\n---\n`;
  return {
    'AGENTS.md': instructions,
    'skill/SKILL.md': `${frontmatter}\n${instructions}`,
    'reviewfn-lens.json': `${JSON.stringify({ id, version, instructions, mode: 'advisory' }, null, 2)}\n`,
  };
}

function readOutput(path) {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

export function run({ root = REPO_ROOT, check = false } = {}) {
  const checklists = CHECKLISTS.map(checklist => ({
    packages: checklist.packages,
    files: renderChecklist(checklist, readFileSync(join(root, checklist.source), 'utf8')),
  }));
  const stale = [];
  for (const { packages, files } of checklists) {
    for (const directory of packages) {
      for (const [name, expected] of Object.entries(files)) {
        const relative = `${directory}/${name}`;
        const target = join(root, relative);
        if (readOutput(target) === expected) continue;
        if (check) {
          stale.push(relative);
        } else {
          mkdirSync(dirname(target), { recursive: true });
          writeFileSync(target, expected);
        }
      }
    }
  }
  if (stale.length) throw new Error(`${stale.join('\n')}\nGenerated checklists are missing or out of date. Run ${GENERATE}`);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    run({ check: process.argv.includes('--check') });
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
