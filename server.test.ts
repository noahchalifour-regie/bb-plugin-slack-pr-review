import assert from "node:assert/strict";
import { test } from "node:test";
import { parseReviewRequest, parseVerdict } from "./server.ts";

test("parseReviewRequest picks up only review requests aimed at the reviewer", () => {
  const link = "<https://github.com/acme/web-app/pull/42|acme/web-app#42>";
  assert.deepEqual(parseReviewRequest(`<@U1> can you review ${link}?`, "U1"), {
    url: "https://github.com/acme/web-app/pull/42",
    repo: "acme/web-app",
    number: 42,
  });
  assert.equal(parseReviewRequest(`<@U2> can you review ${link}?`, "U1"), null);
  assert.equal(parseReviewRequest(`<@U1> merged ${link}`, "U1"), null);
  assert.equal(parseReviewRequest("<@U1> review please", "U1"), null);
});

test("parseVerdict reads the final verdict line", () => {
  assert.equal(parseVerdict("Done.\nVERDICT: APPROVED"), "approved");
  assert.equal(parseVerdict("Left 3 comments.\nVERDICT: COMMENTED"), "commented");
  assert.equal(parseVerdict("Something broke"), null);
  assert.equal(parseVerdict(null), null);
});
