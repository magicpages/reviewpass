# On Forgejo

reviewpass runs on Forgejo Actions. The workflow looks like the GitHub one, with
three differences: the host is detected from the job, the credential is a bot
user's token instead of an App, and a commit status stands in for the check run.

## The workflow

```yaml
name: reviewpass

on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review]
  issue_comment:
    types: [created]

jobs:
  review:
    runs-on: [self-hosted, Linux, ci]
    timeout-minutes: 60
    if: >
      github.event.sender.login != (vars.REVIEWPASS_BOT || 'reviewpass')
      && (github.event_name == 'pull_request'
        || (github.event.issue.pull_request
          && github.event.repository.permissions.push))
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1
        with:
          ref: ${{ github.event.pull_request.head.sha || format('refs/pull/{0}/head', github.event.issue.number) }}
          persist-credentials: false
      - uses: https://github.com/magicpages/reviewpass@8c4901c8c0747e89534f735af58c76c571e56d93
        with:
          forgejo-token: ${{ secrets.REVIEWPASS_FORGEJO_TOKEN }}
    env:
      REVIEWPASS_BACKEND: claude-code
      REVIEWPASS_CLAUDE_TOKENS: ${{ secrets.REVIEWPASS_CLAUDE_TOKENS }}
      REVIEWPASS_FALLBACK_API_KEY: ${{ secrets.REVIEWPASS_FALLBACK_API_KEY }}
```

`examples/review-forgejo.yml` is the same file with the comments.

Three things to know about that file:

- A bare `magicpages/reviewpass@v1` resolves against the instance's
  `DEFAULT_ACTIONS_URL`, which is `code.forgejo.org` on a default install. Use
  the full URL so the action comes from wherever you actually host it. Forgejo
  clones it unauthenticated, so the repository has to be public, or reachable
  over a URL that needs no credentials.
- `issue_comment` runs take the workflow from the default branch. A workflow
  added on a pull request does not fire until it lands on `main`.
- Forgejo reports a comment on a pull request as `issue_comment`, including a
  reply inside a review thread, and the payload cannot tell the two apart. So
  the workflow admits every comment from a writer and the action decides: a
  mention makes it a command, and a comment without one is matched against the
  threads that are waiting on an answer. Admitting nothing would lose replies;
  admitting everything and reviewing on it would be the five-hundred-comments
  failure again, so the action never treats a comment as a request for a review
  unless it is addressed to the reviewer by name.
- `pull_request_review_comment` fires when a review is submitted, not for each
  comment in it, so it can carry neither a reply nor a command. The example
  workflow does not listen for it.
- It has no `author_association`; the payload's `repository.permissions`
  describes the sender on `issue_comment`, so the workflow starts a comment run
  only for someone with push access, and the action checks it again. On the two
  review events Forgejo fills that block from the pull request's author
  instead, so the action consults it only when the reviewer wrote the pull
  request.
- Compare nothing with `null`. Forgejo evaluates
  `github.event.issue.pull_request != null` as true when the field is null, so
  that filter starts a run for every comment on a plain issue. Test the field
  for truth instead, as the example does.

## The reviewer account

Forgejo has no Apps. Create a user for the reviewer, give it write access to the
repository, and make an access token for it (Settings, Applications, Generate
new token, scopes `write:repository`, `write:issue` and `read:user`). Store the
token as `REVIEWPASS_FORGEJO_TOKEN`.

The three scopes are the minimum this needs, and each is required by a
different endpoint: `write:repository` to read the pull request and post the
review, `write:issue` to post a comment and answer a thread, `read:user` to ask
`/user` which login the token belongs to. A token without `read:user` fails at
`/user`; one without `write:issue` posts the review and then cannot answer
anything in it.

Whether its approval counts toward a required review is a setting of the branch
protection rule you write, not something the token decides.

Without the input the job token is used. That posts as the Actions user, whose
approvals a protection rule does not count; the log says so once.

`app-id` and `private-key` do nothing here. Setting them fails the run rather
than silently posting as somebody else.

## What differs from GitHub

Everything below is a consequence of the Forgejo 15 API, not a choice.

| On GitHub | On Forgejo |
|---|---|
| Check run named after the workflow, with a step per pass | One commit status, context `reviewpass`: `pending`, then `success`, `warning` or `failure` |
| Reply inside a review thread | The reply API does not exist. The answer is posted in the conversation, quoting the thread and linking to it, with a `reviewpass:reply:<root>:<id>` marker so it is not answered twice |
| Resolve a thread when a finding no longer reproduces | There is no resolve call. A fixed finding is confirmed with a reply; the thread stays open until someone resolves it in the UI |
| Inline comment on a range of lines | One line per comment. A finding spanning several sits on its last line and says which lines it covers |
| Incremental review reads only the new hunks | The comparison names the changed files, but the patches are the pull request's own, so a changed file is shown whole. Fingerprints keep it from repeating itself |
| Dismiss an old `REQUEST_CHANGES` before approving | Needs repository admin. A new approval or rejection by the same user supersedes the old one; a plain comment after a rejection stays blocked until an admin clears it |
| `APPROVE` | `APPROVED`, the only spelling Forgejo acts on. A review on your own pull request is refused either way, and the findings move into a comment review |
| `atSha` replays a review at an older commit | Not supported; the run fails with a clear message |
| Daemon mode | GitHub only. Setting `daemon-url` on Forgejo fails the run with a clear message |
| Suggestion blocks in the diff | Rendered as a code block, not as a one-click apply button |
| `author_association` gates who may run it | Not in the payload. The action checks `repository.permissions.push`, which on `issue_comment` describes the commenter |

## Choosing the host by hand

The action reads `FORGEJO_ACTIONS`, which the Forgejo runner sets to `true`, and
picks the host from it. `platform: github` or `platform: forgejo` overrides the
guess; `auto` is the default.
