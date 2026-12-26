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
const pollStart = Date.now();
const maxWaitMs = 15 * 60 * 1000;
let verified = false;
let staged = false;
while (Date.now() - pollStart < maxWaitMs) {
  const check = await fetch(`${registry}/${encodeURIComponent(name)}/${encodeURIComponent(target)}`, { headers: { accept: "application/json" } });
  if (check.ok) {
    verified = true;
    break;
  }
  if (!staged) {
    const meta = await fetchPublished();
    if (meta.latest === "0.0.0-stage" || (meta.versions && meta.versions["0.0.0-stage"] && !meta.versions[target])) {
      staged = true;
      console.log(
        `npm 把 ${name}@${target} 放进了 staged publishing（registry 里只有 0.0.0-stage 占位）。` +
          `新包首次发布需要等待 npm 审核/批准生效，继续轮询；也可以在 npmjs.com → Staged Packages 或 \`npm stage list ${name}\` 查看并批准。`,
      );
    }
  }
  await new Promise((resolve) => setTimeout(resolve, 5000));
}
if (!verified) {
  const waited = Math.round((Date.now() - pollStart) / 60000);
  const hint = staged ? `；npm 仍处于 staged publishing 审核中，请在 npmjs.com 的 Staged Packages 批准（或 npm stage list ${name} / npm stage approve <stage-id>）后重跑` : "";
  bail("publish verification failed", `${name}@${target} 未出现在 npmjs registry（已等待 ${waited} 分钟）${hint}`);
}
console.log(`已发布 ${name}@${target}（等待 ${Math.round((Date.now() - pollStart) / 1000)}s 后在 registry 可见）`);
printSummary(target, "发布成功");
