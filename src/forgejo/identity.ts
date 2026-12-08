import type { Identity } from '../github/auth.js';
import { ForgejoClient, forgejoApiUrl } from './client.js';

/**
 * Who the reviewer speaks as on Forgejo.
 *
 * Forgejo has no Apps. The reviewer is an ordinary user (a bot account with
 * write access), and its personal access token is the credential. Whether its
 * verdict gates a merge is then a setting of the branch protection rule, which
 * can require approvals from a named user or from anyone with write access.
 *
 * `fallbackToken` is the job token every run is handed. It can comment, but it
 * posts as the Actions user, whose approvals a protection rule does not count.
 * It is accepted so a first trial works with no setup, and the log says so.
 */
export async function resolveForgejoIdentity(
  opts: { token?: string; fallbackToken?: string; appId?: string; privateKey?: string },
  log: (m: string) => void = () => {},
): Promise<Identity> {
  if (opts.appId?.trim() || opts.privateKey?.trim()) {
    throw new Error('app-id and private-key are GitHub App inputs and do nothing on Forgejo. Set forgejo-token instead.');
  }
  const token = opts.token?.trim() || opts.fallbackToken?.trim();
  if (!token) throw new Error('No credentials: set forgejo-token to the access token of the reviewer account.');

  // The login is how we recognise our own comments, and the name people mention.
  const login = await new ForgejoClient({ token, apiUrl: forgejoApiUrl(), owner: '', repo: '' }).whoami();
  if (opts.token?.trim()) {
    // whoami() answers undefined when `/user` cannot be read, which is what a
    // token without `read:user` gets. Saying "reviewing as the owner of
    // forgejo-token" there claims a fact this does not have, and the run then
    // cannot tell its own comments from anybody else's.
    log(login
      ? `Reviewing as ${login}`
      : 'Reviewing with forgejo-token, but /user could not be read, so our own comments cannot be recognised by login. Add the read:user scope to the token.');
  } else {
    log('No forgejo-token: reviewing with the job token (approvals will not count toward branch protection)');
  }
  return { token, login, isApp: false };
}
