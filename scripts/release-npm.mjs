import fs from "node:fs";
import { spawnSync } from "node:child_process";

const registry = "https://registry.npmjs.org";
const pkg = JSON.parse(fs.readFileSync("package.json", "utf8"));
const plugin = JSON.parse(fs.readFileSync("paseo-plugin.json", "utf8"));
const commit = process.env.GITHUB_SHA || "";
const name = pkg.name;
const pluginId = plugin.id;

function parseVersion(v) {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(v || "");
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}
function cmpVersion(a, b) {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (!pa || !pb) return 0;
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] !== pb[i]) return pa[i] > pb[i] ? 1 : -1;
  }
  return 0;
}
function bumpPatch(v) {
  const p = parseVersion(v);
  if (!p) throw new Error(`cannot bump version: ${v}`);
  return `${p[0]}.${p[1]}.${p[2] + 1}`;
}
async function fetchPublished() {
  try {
    const res = await fetch(`${registry}/${encodeURIComponent(name)}`, { headers: { accept: "application/json" } });
    if (res.status === 404) return { latest: null, gitHead: null, versions: {} };
    if (!res.ok) throw new Error(`registry HTTP ${res.status}`);
    const data = await res.json();
    const latest = data["dist-tags"]?.latest || null;
    const versions = data.versions || {};
    return { latest, gitHead: latest ? versions[latest]?.gitHead || null : null, versions };
  } catch (err) {
    return { latest: null, gitHead: null, versions: {}, error: err.message };
  }
}
function printSummary(version, note) {
  const lines = [
    `包：${name}@${version}（插件 id：${pluginId}）`,
    `安装：paseo plugin install npm:${name}@${version}`,
    `更新：paseo plugin update ${pluginId} --version ${version}`,
  ];
  console.log("----------------------------------------");
  for (const line of lines) console.log(line);
  console.log("----------------------------------------");
  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### ${note}\n\n\`\`\`\n${lines.join("\n")}\n\`\`\`\n`);
  }
}
function bail(title, message) {
  console.error(message);
  console.log(`::error title=${title}::${String(message).replace(/\r?\n/g, " ").slice(0, 1000)}`);
  process.exit(1);
}

const published = await fetchPublished();
if (published.error) bail("registry query failed", published.error);
let target = pkg.version;
if (!published.latest) {
  target = pkg.version;
} else if (cmpVersion(pkg.version, published.latest) > 0) {
  target = pkg.version;
} else if (published.gitHead && published.gitHead === commit) {
  console.log(`跳过发布：${name}@${published.latest} 已经是当前提交 ${commit.slice(0, 8)}，没有新提交`);
  printSummary(published.latest, "跳过发布（没有新提交）");
  process.exit(0);
} else {
  target = bumpPatch(published.latest);
  console.log(`自上次发布后有新提交，自动递增 patch 版本：${published.latest} -> ${target}`);
}
if (published.versions && published.versions[target]) {
  bail("version exists", `${name}@${target} 已在 npmjs 上`);
}
if (!process.env.NODE_AUTH_TOKEN) {
  bail("NPM_TOKEN missing", "secrets.NPM_TOKEN is empty");
}
if (target !== pkg.version) {
  pkg.version = target;
  fs.writeFileSync("package.json", JSON.stringify(pkg, null, 2) + "\n");
}
console.log(`发布 ${name}@${target}（commit ${commit.slice(0, 8)}）`);
const publish = spawnSync("npm", ["publish", "--provenance", "--access", "public"], { encoding: "utf8", env: process.env });
process.stdout.write(publish.stdout || "");
process.stderr.write(publish.stderr || "");
if (publish.status !== 0) {
  const tail = `${publish.stdout || ""}\n${publish.stderr || ""}`.trim().split("\n").slice(-8).join(" | ");
  bail("npm publish failed", `npm publish exited with code ${publish.status}: ${tail}`);
}
let verified = false;
for (let i = 0; i < 24; i += 1) {
  const check = await fetch(`${registry}/${encodeURIComponent(name)}/${encodeURIComponent(target)}`, { headers: { accept: "application/json" } });
  if (check.ok) {
    verified = true;
    break;
  }
  await new Promise((resolve) => setTimeout(resolve, 5000));
}
if (!verified) bail("publish verification failed", `${name}@${target} 未出现在 npmjs registry`);
console.log(`已发布 ${name}@${target}`);
printSummary(target, "发布成功");
