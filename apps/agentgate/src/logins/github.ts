import { defineLogin } from "./kind.ts";
import { host } from "./host.ts";

/** gh's login for github.com. Every machine runs `gh auth login` with its token, and `gh auth setup-git`, through
 * which git uses it over HTTPS, as T3 Code does when it clones a synced project. */
export const github = defineLogin("github", {
  async read(s) {
    const token = await host.gh(["auth", "token", "--hostname", "github.com"]);
    if (!token) return "gh is not installed";
    if (!token.ok || !token.out) return "gh is not logged in to github.com (gh auth login)";
    const user = await host.gh(["config", "get", "--host", "github.com", "user"]);
    return { id: "github", from: s.nodeId, account: user?.ok ? user.out : "", token: token.out };
  },
  async apply(l) {
    const current = await host.gh(["auth", "token", "--hostname", "github.com"]);
    if (!current) throw new Error("install gh to sign in to GitHub");
    if (!current.ok || current.out !== l.token) {
      const login = await host.gh(
        ["auth", "login", "--hostname", "github.com", "--git-protocol", "https", "--with-token"],
        l.token,
      );
      if (!login?.ok) throw new Error("gh auth login failed");
    }
    const git = await host.gh(["auth", "setup-git", "--hostname", "github.com"]);
    if (!git?.ok) throw new Error("gh auth setup-git failed");
  },
  async check(l) {
    const res = await fetch("https://api.github.com/user", {
      headers: { authorization: `token ${l.token}`, "user-agent": "agentgate" },
      signal: AbortSignal.timeout(15_000),
    }).catch(() => undefined);
    await res?.body?.cancel();
    return res?.status === 401
      ? {
          problem: `GitHub rejected the shared token; run gh auth login on ${l.from}, then agentgate logins share github`,
        }
      : {};
  },
});
