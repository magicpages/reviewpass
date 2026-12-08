import { GitHubClient } from '../github/client.js';
import { ForgejoClient, forgejoApiUrl } from '../forgejo/client.js';
import type { Platform, PlatformKind } from './index.js';

/**
 * Which host this run is on.
 *
 * An explicit choice wins. Otherwise the runner decides: Forgejo Actions sets
 * `FORGEJO_ACTIONS=true` next to the `GITHUB_*` variables it copies for
 * compatibility, and GitHub never sets it. Anything that is not clearly Forgejo
 * is GitHub, so existing installations keep their behaviour.
 */
export function detectPlatform(choice: string | undefined, env: NodeJS.ProcessEnv = process.env): PlatformKind {
  const wanted = (choice ?? '').trim().toLowerCase();
  if (wanted === 'github' || wanted === 'forgejo') return wanted;
  if (wanted && wanted !== 'auto') {
    throw new Error(`Unknown platform "${choice}". Use "github", "forgejo" or "auto".`);
  }
  return env.FORGEJO_ACTIONS === 'true' ? 'forgejo' : 'github';
}

export interface PlatformInit {
  token: string;
  owner: string;
  repo: string;
  selfLogin?: string;
  /** Mints a fresh token. Only GitHub App installation tokens expire. */
  renew?: () => Promise<string>;
}

export function createPlatform(kind: PlatformKind, init: PlatformInit): Platform {
  if (kind === 'forgejo') {
    return new ForgejoClient({
      token: init.token, apiUrl: forgejoApiUrl(), owner: init.owner, repo: init.repo, selfLogin: init.selfLogin,
    });
  }
  return new GitHubClient(init.token, init.owner, init.repo, init.selfLogin, init.renew);
}
