// Slack PR Review: listens to Slack over Socket Mode. When someone mentions the
// reviewer with links to open GitHub PRs into an allowed base branch, it reacts with :eyes:, spawns one
// bb thread per PR that runs the code-review skill, and reports each outcome
// back to Slack when its thread goes idle.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { BbPluginApi } from "@get-bb/plugin-sdk";

const execFileAsync = promisify(execFile);

const PR_URL = /https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/g;

export type ReviewRequest = { url: string; repo: string; number: number };

/**
 * Returns the PRs a Slack message asks `reviewerUserId` to review, once each
 * and in message order, or an empty list when the message is not such a request.
 */
export function parseReviewRequests(text: string, reviewerUserId: string): ReviewRequest[] {
  if (!text.includes(`<@${reviewerUserId}>`)) return [];
  const prs = new Map<string, ReviewRequest>();
  for (const match of text.matchAll(PR_URL)) {
    prs.set(match[0], { url: match[0], repo: match[1]!, number: Number(match[2]) });
  }
  return [...prs.values()];
}

/** Reads the `VERDICT:` line the review agent ends its final message with. */
export function parseVerdict(text: string | null): "approved" | "commented" | null {
  const match = /VERDICT:\s*(APPROVED|COMMENTED)/i.exec(text ?? "");
  return match ? (match[1]!.toLowerCase() as "approved" | "commented") : null;
}

/**
 * Parses the `ghEnv` setting, a JSON object of variable names to string values,
 * or returns null when it is not one.
 */
export function parseEnv(text: string): Record<string, string> | null {
  try {
    const env: unknown = JSON.parse(text || "{}");
    if (typeof env !== "object" || env === null || Array.isArray(env)) return null;
    if (!Object.values(env).every((value) => typeof value === "string")) return null;
    return env as Record<string, string>;
  } catch {
    return null;
  }
}

/** Builds the prompt for the bb thread that reviews `pr`. */
export function reviewPrompt(pr: ReviewRequest): string {
  return `Review the GitHub pull request ${pr.url}. A review was requested in Slack.

1. Size the PR: \`gh pr view ${pr.url} --json additions,deletions,changedFiles\`. Pick the effort from additions + deletions:
   under 100 lines → low, under 500 → medium, under 1500 → high, otherwise xhigh.
2. Invoke the \`code-review\` skill with the arguments \`<effort> --comment ${pr.url}\`. Every finding must be posted as an inline comment on the PR.
3. Submit the review on GitHub:
   - Approve it (\`gh pr review ${pr.url} --approve\`) unless there is a proven blocker. Nits, style points, suggestions, pre-existing bugs, and unconfirmed or "plausible" findings are not blockers: leave them as inline comments and still approve.
   - A proven blocker is a bug this PR introduces that you confirmed in the actual code path (wrong behaviour, a crash, data loss, a security hole) with a concrete failing scenario. Only then submit the review with the COMMENT event, never anything else.
   NEVER request changes. Do not use \`--request-changes\`, \`REQUEST_CHANGES\`, or any equivalent, under any circumstances.
4. End your final message with exactly one line: \`VERDICT: APPROVED\` if you approved (even with non-blocking comments), or \`VERDICT: COMMENTED\` if a proven blocker stopped the approval.`;
}

type SlackEvent = {
  type?: string;
  subtype?: string;
  user?: string;
  text?: string;
  channel?: string;
  ts?: string;
  thread_ts?: string;
};

export default async function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    appToken: {
      type: "string",
      label: "Slack app-level token (xapp-…, connections:write)",
      secret: true,
    },
    slackToken: {
      type: "string",
      label: "Slack token: xoxp- user token to act as you, or xoxb- bot token",
      secret: true,
    },
    reviewerUserId: { type: "string", label: "Your Slack user ID (U…)", default: "" },
    project: { type: "project", label: "Default project for review threads" },
    repoProjects: {
      type: "string",
      label: 'Per-repo projects, JSON: {"owner/repo": "proj_…"}',
      experimental_multiline: true,
      default: "{}",
    },
    baseBranches: {
      type: "string",
      label: "Only review PRs targeting these branches, comma-separated (empty: any branch)",
      default: "stage",
    },
    ignoredHeadBranches: {
      type: "string",
      label: "Regex: PRs whose source branch matches are never reviewed (plain text matches anywhere; empty: none)",
      default: "main",
    },
    ghEnv: {
      type: "string",
      label: 'Environment variables for the plugin\'s gh calls, JSON: {"GH_TOKEN": "…"}',
      secret: true,
      default: "{}",
    },
  });

  const initial = await settings.get();
  if (!initial.appToken || !initial.slackToken || !initial.reviewerUserId || !initial.project) {
    bb.status.needsConfiguration(
      "Set appToken, slackToken, reviewerUserId and project with `bb plugin config slack-pr-review set <key> <value>`.",
    );
  }

  /** Calls a Slack Web API method, with the Slack token unless `token` is given. */
  async function slack(method: string, body: Record<string, unknown>, token?: string) {
    const auth = token ?? (await settings.get()).slackToken;
    const response = await fetch(`https://slack.com/api/${method}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${auth}`,
        "Content-Type": "application/json; charset=utf-8",
      },
      body: JSON.stringify(body),
    });
    const json = (await response.json()) as { ok: boolean; error?: string; url?: string };
    if (!json.ok) throw new Error(`Slack ${method} failed: ${json.error}`);
    return json;
  }

  /**
   * Returns the PR's state (OPEN, CLOSED, MERGED), base branch and source
   * branch from the server's `gh`, or null when `gh` can't read it. A PR it can't
   * read is skipped, since its branch filters can't be checked.
   */
  async function prInfo(url: string): Promise<{ state: string; baseRefName: string; headRefName: string } | null> {
    const ghEnv = parseEnv((await settings.get()).ghEnv);
    if (!ghEnv) bb.log.error("ghEnv is not a JSON object of strings; running gh without it");
    try {
      const { stdout } = await execFileAsync("gh", ["pr", "view", url, "--json", "state,baseRefName,headRefName"], {
        timeout: 15_000,
        env: { ...process.env, ...ghEnv },
      });
      return JSON.parse(stdout);
    } catch (error) {
      bb.log.warn(`Skipped ${url}: couldn't read it: ${error}`);
      return null;
    }
  }

  /** Compiles the ignored-source-branch regex, or returns null when it is empty or invalid. */
  function ignoredBranchPattern(pattern: string): RegExp | null {
    const source = pattern.trim();
    if (!source) return null;
    try {
      return new RegExp(source);
    } catch (error) {
      bb.log.error(`ignoredHeadBranches is not a valid regex, ignoring no branches: ${error}`);
      return null;
    }
  }

  /** Starts one review thread per open PR into an allowed base branch a Slack message asks the reviewer to review. */
  async function handleMessage(event: SlackEvent) {
    const config = await settings.get();
    if (event.type !== "message" || event.subtype || !event.channel || !event.ts) return;
    if (event.user === config.reviewerUserId) return;
    const requested = parseReviewRequests(event.text ?? "", config.reviewerUserId);
    const baseBranches = config.baseBranches
      .split(",")
      .map((branch) => branch.trim())
      .filter(Boolean);
    const ignoredBranches = ignoredBranchPattern(config.ignoredHeadBranches);
    const infos = await Promise.all(requested.map((pr) => prInfo(pr.url)));
    const prs = requested.filter((pr, i) => {
      const info = infos[i];
      if (!info) return false;
      if (info.state !== "OPEN") {
        bb.log.info(`Skipped ${pr.url}: it is ${info.state.toLowerCase()}`);
        return false;
      }
      if (baseBranches.length && !baseBranches.includes(info.baseRefName)) {
        bb.log.info(`Skipped ${pr.url}: it targets ${info.baseRefName}, not ${baseBranches.join(" or ")}`);
        return false;
      }
      if (ignoredBranches?.test(info.headRefName)) {
        bb.log.info(`Skipped ${pr.url}: its source branch ${info.headRefName} is ignored`);
        return false;
      }
      return true;
    });
    if (!prs.length) return;

    // ponytail: the :eyes: reaction doubles as the dedupe marker for Slack retries.
    try {
      await slack("reactions.add", { channel: event.channel, timestamp: event.ts, name: "eyes" });
    } catch (error) {
      if (String(error).includes("already_reacted")) return;
      throw error;
    }

    let repoProjects: Record<string, string> = {};
    try {
      repoProjects = JSON.parse(config.repoProjects) as Record<string, string>;
    } catch {
      bb.log.warn("repoProjects is not valid JSON; using the default project");
    }

    for (const pr of prs) {
      await bb.sdk.threads.spawn({
        projectId: repoProjects[pr.repo] ?? (config.project as string),
        environment: { type: "project-default" },
        title: `Review ${pr.repo}#${pr.number}`,
        prompt: reviewPrompt(pr),
        pluginMetadata: {
          channel: event.channel,
          messageTs: event.ts,
          threadTs: event.thread_ts ?? event.ts,
          prLabel: `${pr.repo}#${pr.number}`,
          multiple: prs.length > 1,
          reported: false,
        },
      });
      bb.log.info(`Started review of ${pr.url}`);
    }
  }

  /**
   * Posts the review outcome to Slack once per review thread, then archives the
   * thread. A thread without a verdict is left alone for the user to check on
   * in bb. When the request
   * named several PRs, each outcome is a thread reply naming its PR, since one
   * :white_check_mark: can't say which PR it is for.
   */
  async function report(threadId: string, verdict: "approved" | "commented" | null) {
    if (!verdict) return;
    const meta = await bb.sdk.threads.getPluginMetadata({ threadId });
    if (typeof meta.channel !== "string" || meta.reported) return;
    await bb.sdk.threads.updatePluginMetadata({ threadId, set: { reported: true } });
    if (meta.multiple) {
      const text = verdict === "approved" ? `Approved ${meta.prLabel}` : `Added comments on ${meta.prLabel}`;
      await slack("chat.postMessage", { channel: meta.channel, thread_ts: meta.threadTs, text });
    } else if (verdict === "approved") {
      await slack("reactions.add", { channel: meta.channel, timestamp: meta.messageTs, name: "white_check_mark" });
    } else {
      await slack("chat.postMessage", { channel: meta.channel, thread_ts: meta.threadTs, text: "Added comments" });
    }
    await bb.sdk.threads.archive({ threadId });
  }

  bb.events.on("thread.idle", async ({ thread, lastAssistantText }) => {
    if (thread.originPluginId !== bb.pluginId) return;
    await report(thread.id, parseVerdict(lastAssistantText));
  });

  bb.background.service("socket-mode", {
    async start(signal) {
      while (!signal.aborted) {
        const { appToken } = await settings.get();
        if (!appToken) return;
        const { url } = await slack("apps.connections.open", {}, appToken as string);
        await new Promise<void>((resolve) => {
          const socket = new WebSocket(url!);
          // Stop without waiting for Slack's close handshake, which can outlast bb's stop timeout.
          const close = () => {
            socket.close();
            resolve();
          };
          signal.addEventListener("abort", close, { once: true });
          socket.addEventListener("close", () => {
            signal.removeEventListener("abort", close);
            resolve();
          });
          socket.addEventListener("message", (message) => {
            const envelope = JSON.parse(String(message.data));
            if (envelope.type === "disconnect") return socket.close();
            if (envelope.envelope_id) socket.send(JSON.stringify({ envelope_id: envelope.envelope_id }));
            if (envelope.type === "events_api") {
              handleMessage(envelope.payload?.event ?? {}).catch((error) =>
                bb.log.error(`Handling Slack event failed: ${error}`),
              );
            }
          });
        });
        if (!signal.aborted) await new Promise((r) => setTimeout(r, 1000));
      }
    },
  });
}
