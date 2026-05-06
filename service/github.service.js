import axios from "axios";
import qs from "querystring";
import { config } from "dotenv";
import { readFileSync } from "fs";
import { fileURLToPath } from "url";
import path from "path";

config();

const GITHUB_CLIENT_ID = process.env.GITHUB_CLIENT_ID;
const GITHUB_CLIENT_SECRET = process.env.GITHUB_CLIENT_SECRET;
const BASE = "https://api.github.com";
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "../..");

const getAuthUrl = () => {
  return `https://github.com/login/oauth/authorize?client_id=${GITHUB_CLIENT_ID}&scope=repo,workflow`;
};

const getAccessToken = async (code) => {
  const response = await axios.post(
    "https://github.com/login/oauth/access_token",
    qs.stringify({
      client_id: GITHUB_CLIENT_ID,
      client_secret: GITHUB_CLIENT_SECRET,
      code,
    }),
    {
      headers: {
        Accept: "application/json",
        "Content-Type": "application/x-www-form-urlencoded",
      },
    },
  );
  return response.data.access_token;
};

const getUser = async (accessToken) => {
  const userRes = await axios.get(`${BASE}/user`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  return userRes.data;
};

const getUserRepos = async (accessToken) => {
  const response = await axios.get(`${BASE}/user/repos`, {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: "application/vnd.github.v3+json",
    },
    params: {
      sort: "updated",
      per_page: 100,
    },
  });
  return response.data.map((repo) => ({
    id: repo.id,
    name: repo.name,
    full_name: repo.full_name,
    owner: repo.owner.login,
    private: repo.private,
    html_url: repo.html_url,
    description: repo.description,
    fork: repo.fork,
    created_at: repo.created_at,
    updated_at: repo.updated_at,
    pushed_at: repo.pushed_at,
    stargazers_count: repo.stargazers_count,
    default_branch: repo.default_branch,
  }));
};

const getRepoCommits = async (accessToken, owner, repo, page = 1, perPage = 30) => {
  const response = await axios.get(`${BASE}/repos/${owner}/${repo}/commits`, {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: "application/vnd.github.v3+json",
    },
    params: { per_page: perPage, page },
  });

  const linkHeader = response.headers.link;
  const pagination = parseLinkHeader(linkHeader);

  return {
    commits: response.data.map((commit) => ({
      sha: commit.sha,
      message: commit.commit.message,
      author: commit.commit.author?.name || "Unknown",
      date: commit.commit.author?.date,
      html_url: commit.html_url,
      avatar: commit.author?.avatar_url,
    })),
    pagination,
  };
};

const getRef = async (accessToken, owner, repo, branch) => {
  const response = await axios.get(`${BASE}/repos/${owner}/${repo}/git/ref/heads/${branch}`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  return response.data.object.sha;
};

const getRepo = async (accessToken, owner, repo) => {
  const response = await axios.get(`${BASE}/repos/${owner}/${repo}`, {
    headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/vnd.github.v3+json" },
  });
  return response.data;
};

const checkWorkflowExists = async (accessToken, owner, repo) => {
  try {
    await axios.get(`${BASE}/repos/${owner}/${repo}/contents/.github/workflows/rollback.yml`, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: "application/vnd.github.v3+json",
      },
    });
    return true;
  } catch {
    return false;
  }
};

const createFile = async (accessToken, owner, repo, filePath, message, content) => {
  const encoded = Buffer.from(content).toString("base64");
  await axios.put(
    `${BASE}/repos/${owner}/${repo}/contents/${filePath}`,
    { message, content: encoded },
    {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: "application/vnd.github.v3+json",
      },
    },
  );
};

const installWorkflow = async (accessToken, owner, repo) => {
  const workflowPath = path.join(PROJECT_ROOT, ".github/workflows/rollback.yml");
  const workflowContent = readFileSync(workflowPath, "utf-8");

  try {
    await createFile(
      accessToken,
      owner,
      repo,
      ".github/workflows/rollback.yml",
      "chore: install rollback workflow",
      workflowContent,
    );
    return true;
  } catch (err) {
    if (err.response?.status === 422 && err.response?.data?.message?.includes("already exists")) {
      return true;
    }
    if (err.response?.status === 404) {
      console.log(`[WORKFLOW INSTALL] Creating .github/workflows/ directory first`);
      const gitkeep = Buffer.from("").toString("base64");
      await createFile(
        accessToken,
        owner,
        repo,
        ".github/workflows/.gitkeep",
        "chore: create workflows directory",
        "",
      );
      await new Promise((r) => setTimeout(r, 1000));
      await createFile(
        accessToken,
        owner,
        repo,
        ".github/workflows/rollback.yml",
        "chore: install rollback workflow",
        workflowContent,
      );
      return true;
    }
    throw err;
  }
};

const triggerRollback = async (accessToken, owner, repo, commit, branch, method = "reset") => {
  const exists = await checkWorkflowExists(accessToken, owner, repo);
  console.log(`[WORKFLOW CHECK] ${owner}/${repo} workflow exists: ${exists}`);

  let workflowInstalled = false;
  if (!exists) {
    console.log(`[WORKFLOW INSTALL] Installing rollback workflow in ${owner}/${repo}`);
    await installWorkflow(accessToken, owner, repo);
    console.log(`[WORKFLOW INSTALL] Installed, waiting 2s...`);
    await new Promise((r) => setTimeout(r, 2000));
    workflowInstalled = true;
  }

  console.log(`[DISPATCH] Triggering ${method} on ${owner}/${repo} branch:${branch} commit:${commit.substring(0,7)}`);
  await axios.post(
    `${BASE}/repos/${owner}/${repo}/dispatches`,
    {
      event_type: "rollback",
      client_payload: { commit, branch, method },
    },
    {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: "application/vnd.github.v3+json",
      },
    },
  );

  return { workflowInstalled };
};

function parseLinkHeader(linkHeader) {
  if (!linkHeader) return { next: null, prev: null, last: null };
  const links = {};
  const parts = linkHeader.split(",");
  parts.forEach((part) => {
    const match = part.match(/<[^>]+page=(\d+)[^>]*>;\s*rel="(\w+)"/);
    if (match) links[match[2]] = parseInt(match[1], 10);
  });
  return links;
}

export default {
  getAuthUrl,
  getAccessToken,
  getUser,
  getUserRepos,
  getRepoCommits,
  getRef,
  getRepo,
  triggerRollback,
  checkWorkflowExists,
  installWorkflow,
};
