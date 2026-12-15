import assert from "node:assert/strict";
import { test } from "node:test";
import { parseEnv, parseReviewRequests, parseVerdict } from "./server.ts";

test("parseReviewRequests picks up only review requests aimed at the reviewer", () => {
  const link = "<https://github.com/acme/web-app/pull/42|acme/web-app#42>";
  assert.deepEqual(parseReviewRequests(`<@U1> can you review ${link}?`, "U1"), [
    { url: "https://github.com/acme/web-app/pull/42", repo: "acme/web-app", number: 42 },
  ]);
  assert.deepEqual(parseReviewRequests(`<@U2> can you review ${link}?`, "U1"), []);
  assert.deepEqual(parseReviewRequests("<@U1> review please", "U1"), []);
});

test("parseReviewRequests returns every distinct PR in a message, in order", () => {
  const text =
    "<@U1> please review <https://github.com/acme/api/pull/7> and " +
    "<https://github.com/acme/web-app/pull/42|web#42>, then <https://github.com/acme/api/pull/7> again";
  assert.deepEqual(
    parseReviewRequests(text, "U1").map((pr) => `${pr.repo}#${pr.number}`),
    ["acme/api#7", "acme/web-app#42"],
  );
});

test("parseVerdict reads the final verdict line", () => {
  assert.equal(parseVerdict("Done.\nVERDICT: APPROVED"), "approved");
  assert.equal(parseVerdict("Left 3 comments.\nVERDICT: COMMENTED"), "commented");
  assert.equal(parseVerdict("Something broke"), null);
  assert.equal(parseVerdict(null), null);
});

test("parseEnv accepts only a JSON object of strings", () => {
  assert.deepEqual(parseEnv('{"GH_TOKEN": "ghp_x"}'), { GH_TOKEN: "ghp_x" });
  assert.deepEqual(parseEnv(""), {});
  assert.equal(parseEnv("GH_TOKEN=ghp_x"), null);
  assert.equal(parseEnv('["GH_TOKEN"]'), null);
  assert.equal(parseEnv('{"GH_TOKEN": 1}'), null);
});
