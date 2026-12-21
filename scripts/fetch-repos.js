#!/usr/bin/env node
const fs = require("fs");
const https = require("https");
const path = require("path");

const USER = "uniquemozilla22";
const root = path.join(__dirname, "..");
const overridesPath = path.join(root, "src/data/repo-descriptions.json");
const outPath = path.join(root, "src/data/repos.json");

const IMAGE_EXT = /\.(png|jpe?g|gif|webp|bmp|jfif|avif)(\?|#|$)/i;
const SKIP_PATH =
  /(^|\/)(node_modules|vendor|\.next|dist|build|coverage|\.git)\//i;
const ICONISH_PATH =
  /(favicon|logo192|logo512|logo\.svg|vite\.svg|react\.svg|ic_launcher|apple-touch|adaptive-icon|splash\.png|mipmap-|drawable)/i;
const DECORATIVE_IMAGE =
  /shields\.io|img\.shields\.io|badge|travis-ci|poser\.pugx|circleci|github-readme-stats|readme-jokes|laravel\/art\/master\/logo|ABSphreak\/.*Hi\.gif|yogesh-bhattarai\.com\/img\/home-bg/i;

function authToken() {
  return process.env.GITHUB_TOKEN || process.env.GH_TOKEN || "";
}

function request(url) {
  return new Promise((resolve, reject) => {
    const headers = {
      "User-Agent": "portfolio-repo-sync",
      Accept: "application/vnd.github+json",
    };
    const token = authToken();
    if (token) {
      headers.Authorization = "Bearer " + token;
    }
    https
      .get(url, { headers }, (res) => {
        let body = "";
        res.on("data", (chunk) => {
          body += chunk;
        });
        res.on("end", () => {
          resolve({ status: res.statusCode, body });
        });
      })
      .on("error", reject);
  });
}

async function get(url) {
  const res = await request(url);
  if (res.status < 200 || res.status >= 300) {
    const error = new Error(res.status + " " + res.body.slice(0, 200));
    error.status = res.status;
    error.body = res.body;
    throw error;
  }
  return JSON.parse(res.body);
}

async function getOptional(url) {
  const res = await request(url);
  if (res.status === 404 || res.status === 409) {
    return { missing: true, status: res.status, body: res.body };
  }
  if (res.status < 200 || res.status >= 300) {
    const error = new Error(res.status + " " + res.body.slice(0, 200));
    error.status = res.status;
    error.body = res.body;
    throw error;
  }
  return { missing: false, data: JSON.parse(res.body) };
}

function decodeGithubContent(payload) {
  if (!payload || !payload.content) return "";
  return Buffer.from(payload.content.replace(/\n/g, ""), "base64").toString(
    "utf8"
  );
}

function readmeImages(text) {
  const markdown = [];
  const html = [];
  const md = /!\[[^\]]*\]\(([^)]+)\)/g;
  const img = /<img[^>]+src=["']([^"']+)["']/gi;
  let match;
  while ((match = md.exec(text))) markdown.push(match[1]);
  while ((match = img.exec(text))) html.push(match[1]);
  return markdown.concat(html);
}

function isScreenshotUrl(url) {
  const clean = String(url || "")
    .trim()
    .split(/\s+/)[0]
    .replace(/^<|>$/g, "");
  if (!clean || DECORATIVE_IMAGE.test(clean)) return false;
  if (/user-images\.githubusercontent\.com/i.test(clean)) return true;
  if (IMAGE_EXT.test(clean)) return true;
  if (!/^https?:/i.test(clean) && !clean.startsWith("#")) return true;
  return false;
}

function isScreenshotPath(filePath) {
  if (!filePath || SKIP_PATH.test(filePath) || ICONISH_PATH.test(filePath)) {
    return false;
  }
  const lower = filePath.toLowerCase();
  if (!IMAGE_EXT.test(lower) && !/\.(png|jpe?g|gif|webp|bmp|jfif|avif)$/i.test(lower)) {
    return false;
  }
  if (/(^|\/)screenshots?\//.test(lower) || /screenshot/.test(lower)) return true;
  if (/preview|mock-?up/.test(lower)) return true;
  if (/(^|\/)docs\/.+\.(png|jpe?g|gif|webp|bmp|jfif|avif)$/.test(lower)) {
    return true;
  }
  if (
    /src\/assets\/images\/.+\.(png|jpe?g|gif|webp|bmp|jfif|avif)$/.test(lower) &&
    !/\/(logo|me)\./.test(lower)
  ) {
    return true;
  }
  return false;
}

function isReadmePath(filePath) {
  if (!filePath || SKIP_PATH.test(filePath)) return false;
  const base = filePath.split("/").pop().toLowerCase();
  return (
    base === "readme" ||
    base === "readme.md" ||
    base === "readme.txt" ||
    base === "readme.rst" ||
    base === "readme.markdown" ||
    base === "readme.td"
  );
}

function priorityOf(record) {
  if (record.hasScreenshot && record.hasReadme) return 1;
  if (record.hasReadme) return 2;
  return 3;
}

function compareRepos(a, b) {
  const tier = priorityOf(a) - priorityOf(b);
  if (tier) return tier;
  if (a.fork !== b.fork) return a.fork ? 1 : -1;
  return b.updatedAt.localeCompare(a.updatedAt);
}

async function listPublicRepos() {
  const repos = [];
  let page = 1;
  while (true) {
    const batch = await get(
      "https://api.github.com/users/" +
        USER +
        "/repos?per_page=100&page=" +
        page +
        "&type=owner"
    );
    repos.push(...batch);
    if (batch.length < 100) break;
    page += 1;
  }
  return repos.filter((repo) => !repo.private);
}

async function loadTree(repo) {
  const branch = repo.default_branch || "HEAD";
  const result = await getOptional(
    "https://api.github.com/repos/" +
      USER +
      "/" +
      repo.name +
      "/git/trees/" +
      encodeURIComponent(branch) +
      "?recursive=1"
  );
  if (result.missing) {
    return { empty: true, files: [] };
  }
  const files = (result.data.tree || [])
    .filter((entry) => entry.type === "blob")
    .map((entry) => entry.path);
  return { empty: files.length === 0, files };
}

async function loadReadme(repo, files) {
  const apiReadme = await getOptional(
    "https://api.github.com/repos/" + USER + "/" + repo.name + "/readme"
  );
  if (!apiReadme.missing) {
    const text = decodeGithubContent(apiReadme.data);
    return {
      path: apiReadme.data.path,
      text,
    };
  }

  const candidates = files
    .filter(isReadmePath)
    .sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b));
  for (const candidate of candidates) {
    const file = await getOptional(
      "https://api.github.com/repos/" +
        USER +
        "/" +
        repo.name +
        "/contents/" +
        candidate
          .split("/")
          .map(encodeURIComponent)
          .join("/")
    );
    if (file.missing) continue;
    return {
      path: candidate,
      text: decodeGithubContent(file.data),
    };
  }
  return { path: null, text: "" };
}

async function inspectRepo(repo) {
  const tree = await loadTree(repo);
  if (tree.empty) {
    return { empty: true };
  }
  const readme = await loadReadme(repo, tree.files);
  const readmeText = (readme.text || "").replace(/^\uFEFF/, "").trim();
  const hasReadme = readmeText.length > 0;
  const hasScreenshot =
    readmeImages(readme.text || "").some(isScreenshotUrl) ||
    tree.files.some(isScreenshotPath);
  return {
    empty: false,
    hasReadme,
    hasScreenshot,
  };
}

async function main() {
  const overrides = JSON.parse(fs.readFileSync(overridesPath, "utf8"));
  const repos = await listPublicRepos();
  const records = [];
  const skippedEmpty = [];

  for (const repo of repos) {
    const inspection = await inspectRepo(repo);
    if (inspection.empty) {
      skippedEmpty.push(repo.name);
      continue;
    }

    const override = overrides[repo.name];
    const githubDescription = (repo.description || "").trim();
    let description = githubDescription;
    let descriptionSource = "github";
    if (override) {
      description = override.description;
      descriptionSource = override.source;
    } else if (!githubDescription) {
      description = "No description";
      descriptionSource = "empty";
    }

    records.push({
      name: repo.name,
      url: repo.html_url,
      description,
      descriptionSource,
      language: repo.language,
      updatedAt: repo.updated_at,
      stars: repo.stargazers_count,
      forks: repo.forks_count,
      fork: repo.fork,
      hasReadme: inspection.hasReadme,
      hasScreenshot: inspection.hasScreenshot,
    });
  }

  records.sort(compareRepos);
  fs.writeFileSync(outPath, JSON.stringify(records, null, 2) + "\n");

  const counts = {
    total: records.length,
    skippedEmpty: skippedEmpty.length,
    screenshots: records.filter((record) => record.hasScreenshot).length,
    readmes: records.filter((record) => record.hasReadme).length,
    tier1: records.filter((record) => record.hasScreenshot && record.hasReadme)
      .length,
    tier2: records.filter((record) => record.hasReadme && !record.hasScreenshot)
      .length,
    tier3: records.filter((record) => !record.hasReadme).length,
  };
  console.log("Wrote " + records.length + " public repos to src/data/repos.json");
  console.log("Skipped empty repos: " + skippedEmpty.join(", "));
  console.log(counts);
  console.log(
    "Leading repos: " +
      records
        .slice(0, 8)
        .map((record) => record.name)
        .join(", ")
  );
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
