import express from "express";
import session from "express-session";
import { config } from "dotenv";
import path from "path";
import { fileURLToPath } from "url";
import githubService from "./service/github.service.js";

config();

const app = express();
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 3000;

app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, "public")));
app.set("view engine", "ejs");
app.set("views", path.join(__dirname, "views"));

app.use(
  session({
    secret: process.env.SESSION_SECRET || "fallback-secret-change-in-prod",
    resave: false,
    saveUninitialized: false,
    cookie: { maxAge: 24 * 60 * 60 * 1000 },
  })
);

function requireAuth(req, res, next) {
  if (!req.session.accessToken) return res.render("login", { error: req.query.error === "auth_failed" ? "Authentication failed. Please try again." : null });
  next();
}

app.get("/", (req, res) => {
  if (!req.session.accessToken) return res.render("login");
  res.redirect("/dashboard");
});

app.get("/auth/github", (_req, res) => {
  res.redirect(githubService.getAuthUrl());
});

app.get("/auth/github/callback", async (req, res) => {
  try {
    const { code } = req.query;
    const accessToken = await githubService.getAccessToken(code);
    const user = await githubService.getUser(accessToken);

    req.session.accessToken = accessToken;
    req.session.user = {
      login: user.login,
      name: user.name || user.login,
      avatar: user.avatar_url,
    };

    res.redirect("/dashboard");
  } catch (err) {
    console.error("[AUTH ERROR]", err.message);
    res.redirect("/?error=auth_failed");
  }
});

app.get("/logout", (req, res) => {
  req.session.destroy(() => res.redirect("/"));
});

app.get("/dashboard", requireAuth, async (req, res) => {
  try {
    const repos = await githubService.getUserRepos(req.session.accessToken);
    res.render("dashboard", {
      user: req.session.user,
      repos,
    });
  } catch (err) {
    res.render("dashboard", {
      user: req.session.user,
      repos: [],
      error: "Failed to load repos",
    });
  }
});

app.get("/repos/:owner/:repo", requireAuth, async (req, res) => {
  try {
    const { owner, repo } = req.params;
    const page = parseInt(req.query.page) || 1;
    const repoInfo = await githubService.getRepo(req.session.accessToken, owner, repo);
    const { commits, pagination } = await githubService.getRepoCommits(
      req.session.accessToken,
      owner,
      repo,
      page,
      30
    );

    res.render("commits", {
      user: req.session.user,
      owner,
      repo,
      defaultBranch: repoInfo.default_branch,
      commits,
      pagination,
      currentPage: page,
    });
  } catch (err) {
    console.error("[COMMITS ERROR]", err.message);
    res.render("commits", {
      user: req.session.user,
      owner: req.params.owner,
      repo: req.params.repo,
      defaultBranch: "main",
      commits: [],
      error: "Failed to load commits",
    });
  }
});

app.post("/api/repos/:owner/:repo/rollback", requireAuth, async (req, res) => {
  try {
    const { owner, repo } = req.params;
    const { commit, branch } = req.body;

    if (!commit || !branch) return res.status(400).json({ error: "commit SHA and branch required" });

    const currentHead = await githubService.getRef(req.session.accessToken, owner, repo, branch);
    if (currentHead === commit) {
      return res.status(400).json({ error: "Already at target commit" });
    }

    const result = await githubService.triggerRollback(req.session.accessToken, owner, repo, commit, branch, "reset");
    console.log("[ROLLBACK SUCCESS]", result);

    res.json({
      message: "Rollback triggered",
      repo: `${owner}/${repo}`,
      from: currentHead,
      to: commit,
      branch,
      workflowInstalled: result.workflowInstalled,
    });
  } catch (err) {
    console.error("[ROLLBACK ERROR]", err.message);
    if (err.response?.data) console.error("[ROLLBACK ERROR DETAILS]", JSON.stringify(err.response.data));
    res.status(500).json({ error: "Rollback failed", details: err.message });
  }
});

app.post("/api/repos/:owner/:repo/revert", requireAuth, async (req, res) => {
  try {
    const { owner, repo } = req.params;
    const { commit, branch } = req.body;

    if (!commit || !branch) return res.status(400).json({ error: "commit SHA and branch required" });

    const result = await githubService.triggerRollback(req.session.accessToken, owner, repo, commit, branch, "revert");
    console.log("[REVERT SUCCESS]", result);

    res.json({
      message: "Revert triggered",
      repo: `${owner}/${repo}`,
      target_commit: commit,
      branch,
      workflowInstalled: result.workflowInstalled,
    });
  } catch (err) {
    console.error("[REVERT ERROR]", err.message);
    if (err.response?.data) console.error("[REVERT ERROR DETAILS]", JSON.stringify(err.response.data));
    res.status(500).json({ error: "Revert failed", details: err.message });
  }
});

app.get("/health", (_req, res) => {
  res.json({ status: "ok", timestamp: new Date().toISOString() });
});

app.listen(PORT, () => {
  console.log(`[SERVER] Running on http://localhost:${PORT}`);
});
