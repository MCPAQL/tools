/** Requests are relative to a single disposable repository. Only GET may return null (404). */
export interface GitHubFixtureClient {
  request(
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
    path: string,
    body?: Record<string, unknown>,
  ): Promise<unknown>;
}

export function createGitHubFixtureClient(owner: string, repo: string, token: string): GitHubFixtureClient {
  if (![owner, repo].every((segment) => /^[\w.-]+$/.test(segment) && !/^\.+$/.test(segment)) || !token) {
    throw new Error("Expected a disposable GitHub owner, repository and token.");
  }
  const root = `https://api.github.com/repos/${owner}/${repo}`;
  return {
    async request(method, path, body) {
      const url = new URL(root + path);
      if (url.href !== root && !url.href.startsWith(root + "/")) throw new Error("Invalid GitHub fixture path.");
      const response = await fetch(url, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          accept: "application/vnd.github+json",
          "content-type": "application/json",
        },
        redirect: "error",
        signal: AbortSignal.timeout(30_000),
        body: body && JSON.stringify(body),
      });
      if (!response.ok) {
        await response.body?.cancel();
        if (method === "GET" && response.status === 404) return null;
        // GitHub can echo request data. Keep responses and credentials out of the artifacts.
        throw new Error(`GitHub fixture ${method} ${path} failed (HTTP ${response.status}).`);
      }
      return response.status === 204 ? undefined : response.json();
    },
  };
}

/** Offline responses for the same provisioning and cleanup code used in live runs. */
export class DryRunGitHubFixtureClient implements GitHubFixtureClient {
  private nextId = 1;
  private readonly refs = new Set<string>();
  private readonly reviews = new Map<string, string>();

  async request(method: string, path: string, body?: Record<string, unknown>): Promise<unknown> {
    if (method === "GET") {
      if (path === "") return { default_branch: "main" };
      if (path === "/commits/main") return { sha: "a".repeat(40) };
      if (path.startsWith("/issues?")) return [];
      if (path.startsWith("/contents/")) return null;
      if (path.startsWith("/git/ref/")) return this.refs.has(path.slice(9)) ? {} : null;
      if (path.includes("/reviews/")) return { state: this.reviews.get(path) };
      if (path.startsWith("/pulls/")) return { state: "open" };
    }
    if (method === "POST") {
      if (path === "/git/refs") this.refs.add(String(body?.ref).slice(5));
      if (path === "/issues" || path === "/pulls") {
        return {
          number: this.nextId++, state: "open",
          labels: Array.isArray(body?.labels) ? body.labels.map((name) => ({ name })) : [],
          assignees: Array.isArray(body?.assignees) ? body.assignees.map((login) => ({ login })) : [],
        };
      }
      if (path.endsWith("/reviews")) {
        const id = this.nextId++;
        const state = body?.event ? "COMMENTED" : "PENDING";
        this.reviews.set(`${path}/${id}`, state);
        return { id, state };
      }
      if (path === "/releases") return { id: this.nextId++ };
    }
    if (method === "DELETE" && path.startsWith("/git/refs/")) this.refs.delete(path.slice(10));
    return body;
  }
}
