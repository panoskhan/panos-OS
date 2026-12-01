import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export interface EcosystemRepository {
  name: string;
  fullName: string;
  url: string;
  description: string | null;
  stars: number;
  forks: number;
  openIssues: number;
  language: string | null;
  isFork: boolean;
  archived: boolean;
  createdAt: string;
  updatedAt: string;
  pushedAt: string | null;
  defaultBranch: string;
  license: string | null;
}

export interface EcosystemSnapshot {
  capturedAt: string;
  account: string;
  repositoryCount: number;
  originalRepositoryCount: number;
  forkRepositoryCount: number;
  stars: number;
  forks: number;
  watchSubscriptions: number;
  openIssues: number;
  languages: Array<{ name: string; repositories: number }>;
  repositories: EcosystemRepository[];
  coverage: {
    complete: boolean;
    pagesFetched: number;
    publicOnly: true;
    note: string;
  };
  source: "GitHub REST API";
  rateLimit: { remaining: number | null; resetAt: string | null };
}

interface StoredMetrics {
  version: 1;
  current: EcosystemSnapshot | null;
  history: EcosystemSnapshot[];
}

interface GitHubRepository {
  name: string;
  full_name: string;
  html_url: string;
  description: string | null;
  stargazers_count: number;
  forks_count: number;
  watchers_count: number;
  open_issues_count: number;
  language: string | null;
  fork: boolean;
  archived: boolean;
  created_at: string;
  updated_at: string;
  pushed_at: string | null;
  default_branch: string;
  license: { spdx_id?: string | null } | null;
}

const EMPTY: StoredMetrics = { version: 1, current: null, history: [] };
const MAX_HISTORY_DAYS = 90;
const DAY_MS = 24 * 60 * 60 * 1000;
const PER_PAGE = 100;
const MAX_PAGES = 10;

export class EcosystemMetricsError extends Error {
  constructor(readonly status: number, message: string, readonly retryAt: string | null = null) {
    super(message);
  }
}

/** Collects public repository metadata only. It never requests private repositories or writes to GitHub. */
export class EcosystemMetrics {
  private readonly file: string;
  private state: StoredMetrics;
  constructor(
    directory: string,
    readonly account = "panoskhan",
    private readonly fetcher: typeof fetch = fetch
  ) {
    this.file = join(directory, "ecosystem-metrics.json");
    mkdirSync(dirname(this.file), { recursive: true });
    try {
      const parsed = JSON.parse(readFileSync(this.file, "utf8")) as StoredMetrics;
      this.state = parsed?.version === 1 && Array.isArray(parsed.history) ? parsed : structuredClone(EMPTY);
      this.state.history = this.withinRetention(this.state.history, Date.now());
    } catch {
      this.state = structuredClone(EMPTY);
    }
  }

  private withinRetention(history: EcosystemSnapshot[], referenceTime: number) {
    const cutoff = referenceTime - MAX_HISTORY_DAYS * DAY_MS;
    return history.filter(item => {
      const captured = Date.parse(item.capturedAt);
      return Number.isFinite(captured) && captured >= cutoff && captured <= referenceTime;
    });
  }

  read() {
    this.state.history = this.withinRetention(this.state.history, Date.now());
    return { current: this.state.current, history: [...this.state.history], lastUpdatedAt: this.state.current?.capturedAt ?? null };
  }

  private save(snapshot: EcosystemSnapshot) {
    const day = snapshot.capturedAt.slice(0, 10);
    const capturedAt = Date.parse(snapshot.capturedAt);
    const history = this.withinRetention(this.state.history, capturedAt).filter(item => item.capturedAt.slice(0, 10) !== day);
    history.push(snapshot);
    const nextState: StoredMetrics = { version: 1, current: snapshot, history };
    const temporary = this.file + ".tmp";
    writeFileSync(temporary, JSON.stringify(nextState), { mode: 0o600 });
    renameSync(temporary, this.file);
    this.state = nextState;
  }

  async refresh(): Promise<EcosystemSnapshot> {
    const repositories: EcosystemRepository[] = [];
    let pagesFetched = 0;
    let complete = false;
    let remaining: number | null = null;
    let resetAt: string | null = null;

    for (let page = 1; page <= MAX_PAGES; page++) {
      const url = new URL(`https://api.github.com/users/${encodeURIComponent(this.account)}/repos`);
      url.searchParams.set("type", "owner");
      url.searchParams.set("sort", "updated");
      url.searchParams.set("per_page", String(PER_PAGE));
      url.searchParams.set("page", String(page));
      let response: Response;
      try {
        response = await this.fetcher(url, {
          headers: { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "PANOS-OS-Ecosystem-Metrics" },
          signal: AbortSignal.timeout(15000)
        });
      } catch {
        throw new EcosystemMetricsError(502, "GitHub could not be reached. The previous snapshot has been kept.");
      }
      remaining = response.headers.get("x-ratelimit-remaining") === null ? null : Number(response.headers.get("x-ratelimit-remaining"));
      const reset = response.headers.get("x-ratelimit-reset");
      resetAt = reset && /^\d+$/.test(reset) ? new Date(Number(reset) * 1000).toISOString() : null;
      if (!response.ok) {
        const status = response.status === 403 || response.status === 429 ? 429 : 502;
        throw new EcosystemMetricsError(status, status === 429
          ? "GitHub API rate limit reached. The previous snapshot has been kept."
          : "GitHub did not return repository data. The previous snapshot has been kept.", resetAt);
      }
      let batch: GitHubRepository[];
      try { batch = await response.json() as GitHubRepository[]; }
      catch { throw new EcosystemMetricsError(502, "GitHub returned invalid repository data. The previous snapshot has been kept."); }
      if (!Array.isArray(batch)) throw new EcosystemMetricsError(502, "GitHub returned an unexpected response. The previous snapshot has been kept.");
      pagesFetched++;
      for (const repo of batch) {
        if (!repo || typeof repo.full_name !== "string" || typeof repo.html_url !== "string") continue;
        repositories.push({
          name: repo.name, fullName: repo.full_name, url: repo.html_url, description: repo.description,
          stars: Number(repo.stargazers_count) || 0, forks: Number(repo.forks_count) || 0,
          openIssues: Number(repo.open_issues_count) || 0,
          language: repo.language, isFork: Boolean(repo.fork), archived: Boolean(repo.archived),
          createdAt: repo.created_at, updatedAt: repo.updated_at, pushedAt: repo.pushed_at,
          defaultBranch: repo.default_branch, license: repo.license?.spdx_id ?? null
        });
      }
      if (batch.length < PER_PAGE) { complete = true; break; }
    }

    const languageCounts = new Map<string, number>();
    for (const repo of repositories) if (repo.language) languageCounts.set(repo.language, (languageCounts.get(repo.language) ?? 0) + 1);
    const originals = repositories.filter(repo => !repo.isFork);
    const snapshot: EcosystemSnapshot = {
      capturedAt: new Date().toISOString(), account: this.account, repositoryCount: repositories.length,
      originalRepositoryCount: originals.length, forkRepositoryCount: repositories.length - originals.length,
      stars: repositories.reduce((sum, repo) => sum + repo.stars, 0),
      forks: repositories.reduce((sum, repo) => sum + repo.forks, 0),
      openIssues: repositories.reduce((sum, repo) => sum + repo.openIssues, 0),
      languages: [...languageCounts].map(([name, count]) => ({ name, repositories: count })).sort((a, b) => b.repositories - a.repositories),
      repositories: repositories.sort((a, b) => b.stars - a.stars),
      coverage: {
        complete, pagesFetched, publicOnly: true,
        note: complete
          ? "Complete pagination of publicly visible repositories owned by this account at collection time. Private repositories and non-repository adoption signals are excluded."
          : `Partial collection: the safety cap of ${MAX_PAGES * PER_PAGE} repositories was reached. Totals are lower bounds; private repositories are excluded.`
      },
      source: "GitHub REST API", rateLimit: { remaining, resetAt }
    };
    this.save(snapshot);
    return snapshot;
  }
}
