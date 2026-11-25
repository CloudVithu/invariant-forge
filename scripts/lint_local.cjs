// Runs the client-side rules of the installed Forge CLI's linter without contacting Atlassian.
// `forge lint` refuses to start until the app id is registered; this covers the manifest schema,
// scopes, handlers and source rules in the meantime. It does not run Atlassian's server-side rules.
const { execFileSync } = require('node:child_process');
const { existsSync, readFileSync, readdirSync } = require('node:fs');
const path = require('node:path');

const cli = path.join(execFileSync('npm', ['root', '-g'], { encoding: 'utf8' }).trim(), '@forge', 'cli');
const load = (name) => require(require.resolve(name, { paths: [cli] }));
const shared = load('@forge/cli-shared');
const manifestTools = load('@forge/manifest');
const { lint, getClientSideLintersOnly, problemCount } = require(path.join(path.dirname(require.resolve('@forge/lint', { paths: [cli] })), 'lint', 'lint.js'));

const sources = (dir) =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? sources(path.join(dir, e.name)) : /\.tsx?$/.test(e.name) ? [path.join(dir, e.name)] : [],
  );

(async () => {
  const logger = { info() {}, warn() {}, error: console.error, debug() {}, trace() {} };
  const flags = { getDeprecatedRuntimes: async () => [] };
  const parsed = load('yaml').parse(readFileSync('manifest.yml', 'utf8'));
  for (const r of parsed.resources) if (!existsSync(path.join(r.path, 'index.html'))) throw new Error(`resource ${r.key} is not built: ${r.path}`);

  // The linters skip the JSON schema; `forge` checks it when it loads the manifest.
  const schema = await manifestTools.ProcessorBuilder.instance()
    .withValidation(manifestTools.ValidationTypes.FULL)
    .withOptions({ deprecatedRuntimes: [] })
    .build()
    .process();
  const problems = [...(schema.errors ?? [])];
  for (const p of problems) console.log(`${p.level} manifest.yml:${p.line}:${p.column} ${p.message} [${p.reference}]`);

  const files = sources('src');
  const { include } = await shared.listTSConfigIncludeExclude(new shared.FileSystemReader());
  const unseen = files.filter((f) => !include.includes(path.resolve(f)));
  if (unseen.length) throw new Error(`tsconfig "include" hides these files from the Forge linter: ${unseen.join(', ')}`);
  const linters = await getClientSideLintersOnly(parsed, 'development', logger, flags);
  const results = await lint(files, parsed, 'development', logger, flags, { linters });
  const count = problemCount(results);
  for (const r of results) {
    for (const [level, list] of [['error', r.errors], ['warning', r.warnings], ['approval', r.approvals]])
      for (const p of list) console.log(`${level} ${r.file}:${p.line}:${p.column} ${p.message} [${p.reference}]`);
  }
  if (results.length === 0) throw new Error('the linter returned no results; the CLI layout may have changed');
  console.log(`Forge client-side lint: ${problems.length} manifest problems, ${count.errors} errors, ${count.warnings} warnings, ${count.approvals} approvals`);
  process.exitCode = problems.length + count.errors + count.warnings + count.approvals > 0 ? 1 : 0;
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
