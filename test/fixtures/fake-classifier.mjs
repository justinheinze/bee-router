#!/usr/bin/env node
// A stand-in classifier program: reads the question as JSON on stdin, answers from the summary's text.
//   "[work]" in the summary → Work, "[home]" → Personal, "[noise]" → nothing worth keeping, "[unsure]" → not confident
let input = "";
process.stdin.on("data", (d) => { input += d; });
process.stdin.on("end", () => {
  const q = JSON.parse(input);
  const s = q.conversation.summary;
  if (process.env.FAKE_CLASSIFIER_LOG) {
    import("node:fs").then(({ appendFileSync }) => appendFileSync(process.env.FAKE_CLASSIFIER_LOG, JSON.stringify(q) + "\n"));
  }
  if (q.question === "noise") { console.log(JSON.stringify({ noise: s.includes("[noise]"), confident: true })); return; }
  if (s.includes("[crash]")) { console.error("boom"); process.exit(3); }
  if (s.includes("[noise]")) console.log(JSON.stringify({ route: q.nothing, confident: true }));
  else if (s.includes("[unsure]")) console.log(JSON.stringify({ route: "Work", confident: false }));
  else if (s.includes("[work]")) console.log(JSON.stringify({ route: "Work" }));
  else if (s.includes("[home]")) console.log("Personal");
  else console.log(JSON.stringify({ route: "Work", confident: false }));
});
