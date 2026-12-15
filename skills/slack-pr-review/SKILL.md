---
name: slack-pr-review
description: Set up or troubleshoot the Slack PR Review plugin, which reviews GitHub PRs that someone asks the user to review in Slack.
---

# Slack PR Review

When a Slack message mentions the configured user and contains links to one or more open GitHub
PRs, the plugin:

1. Reacts with `:eyes:` (the reaction also stops a message from being reviewed twice).
2. Starts one bb thread per PR that sizes the PR, runs the `code-review` skill with
   `--comment` at low/medium/high/xhigh effort, and submits the review as
   APPROVE (nothing beyond nits, pre-existing or unconfirmed findings) or COMMENT (a proven blocker). It never requests changes.
3. When the thread finishes: approved adds `:white_check_mark:` to the request,
   commented replies "Added comments" in the Slack thread. When the message named
   several PRs, each outcome is instead a thread reply naming its PR
   ("Approved acme/api#7", "Added comments on acme/web#42"). The review thread is
   then archived. A failed review posts nothing to Slack and stays unarchived;
   check the review thread in bb.

## Slack app setup

Create the app from `slack-app-manifest.json` in the plugin repo (api.slack.com/apps →
Create New App → From a manifest). It sets up a user-token app. To set one up by hand,
turn Socket Mode on, then:

- App-level token with `connections:write` → `appToken`.
- User token (`xoxp-`, to react and reply as yourself) or bot token (`xoxb-`)
  with `reactions:write`, `chat:write`, `channels:history`, `groups:history`
  → `slackToken`.
- Subscribe to the `message.channels` and `message.groups` events (user events
  for a user token, bot events for a bot token; a bot must be in the channel).

## Settings

```
bb plugin config slack-pr-review set appToken xapp-...
bb plugin config slack-pr-review set slackToken xoxp-...
bb plugin config slack-pr-review set reviewerUserId U0123456
bb plugin config slack-pr-review set project proj_...
bb plugin config slack-pr-review set repoProjects '{"acme/web-app": "proj_..."}'
bb plugin config slack-pr-review set baseBranches 'stage,main'
bb plugin config slack-pr-review set ignoredHeadBranches 'main'   # regex: skips any source branch containing "main"
bb plugin config slack-pr-review set ghEnv '{"GH_TOKEN": "ghp_..."}'
```

`repoProjects` sends a repo's reviews to the project that holds its checkout;
other repos use `project`. The review thread needs `gh` signed in on that host.
The plugin also runs `gh pr view` on the bb server to skip closed and merged PRs, PRs whose base branch isn't in `baseBranches`
(comma-separated, default `stage`; empty reviews any base branch), and PRs whose source branch matches the `ignoredHeadBranches` regex
(default `main`, which matches any branch containing "main"; use `^(main|release)$` for exact names; empty skips none);
if `gh` there can't read the PR, it skips it and logs a warning.
`ghEnv` (a secret JSON object, default `{}`) adds environment variables to that `gh pr view` call, so a
`GH_TOKEN` picks the account that reads the PR. Review threads don't get these variables; they use the
`gh` login on their host.

Logs: `bb plugin logs slack-pr-review`.
