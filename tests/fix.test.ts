import assert from "node:assert/strict";
import { test } from "node:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { applyFix, estimateMonthlySavings, planFix, readManifest, restore, totalSavings } from "../src/fix.ts";
import type { AgentScan, Skill, UsageStat } from "../src/types.ts";

// fixtures carry only a handful of conversations; the gate has its own tests
process.env.SKILL_SLIM_MIN_CONVERSATIONS ??= "0";

function makeScan(tmpRoot: string, skills: { name: string; used: boolean }[]): AgentScan {
  const usage = new Map<string, UsageStat>();
  const skillObjs: Skill[] = skills.map((s) => {
    const dir = path.join(tmpRoot, "skills", s.name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${s.name}\ndescription: test\n---\nbody\n`);
    if (s.used) usage.set(s.name, { count: 3 });
    return {
      agent: "claude-code",
      name: s.name,
      dirName: s.name,
      description: "test",
      body: "body",
      path: dir,
      source: "global",
    };
  });
  return {
    id: "claude-code",
    name: "Claude Code",
    detected: true,
    skills: skillObjs,
    instructions: [],
    usage,
    usageAvailable: true,
    conversationCount: 1,
    notes: [],
  };
}

test("planFix carries recoverable tokens and savings math checks out", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sd-savings-"));
  fs.mkdirSync(path.join(tmp, "skills", "stale"), { recursive: true });
  fs.writeFileSync(path.join(tmp, "skills", "stale", "SKILL.md"), "---\nname: stale\ndescription: x\n---\nbody\n");
  const scan = makeScan(tmp, [{ name: "stale", used: false }]);
  scan.skills[0].description = "a".repeat(3800); // ~1000 tokens heuristic
  const moves = planFix([scan]);
  assert.equal(moves.length, 1);
  assert.ok(moves[0].recoverableTokens > 900, `expected ~1000, got ${moves[0].recoverableTokens}`);
  assert.equal(totalSavings(moves), moves[0].recoverableTokens);

  const monthly = estimateMonthlySavings(moves, new Map([["claude-code", 100]]), 30);
  const expected = (moves[0].recoverableTokens / 1_000_000) * 3 * 100;
  assert.ok(Math.abs(monthly - expected) < 1e-9);
  assert.equal(estimateMonthlySavings(moves, new Map([["claude-code", 0]]), 30), 0);
  fs.rmSync(tmp, { recursive: true, force: true });
});

test("planFix only proposes never-invoked skills", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sd-plan-"));
  const scan = makeScan(tmp, [
    { name: "used", used: true },
    { name: "stale", used: false },
  ]);
  const moves = planFix([scan]);
  assert.equal(moves.length, 1);
  assert.equal(moves[0].from, path.join(tmp, "skills", "stale"));
  assert.equal(moves[0].to, "claude-code/stale", "plan label uses / on every OS");
  fs.rmSync(tmp, { recursive: true, force: true });
});

test("applyFix moves directories into quarantine and leaves used skills alone", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sd-apply-"));
  const fakeHome = path.join(tmp, "home");
  fs.mkdirSync(fakeHome);
  const scan = makeScan(tmp, [
    { name: "used", used: true },
    { name: "stale", used: false },
  ]);
  const moves = planFix([scan]);
  const { moved, failed } = await applyFix(moves, fakeHome);
  assert.equal(failed.length, 0);
  assert.equal(moved.length, 1);
  assert.ok(fs.existsSync(path.join(fakeHome, ".skill-slim", "quarantine", "claude-code", "stale")));
  assert.ok(!fs.existsSync(path.join(tmp, "skills", "stale")));
  assert.ok(fs.existsSync(path.join(tmp, "skills", "used")));
  fs.rmSync(tmp, { recursive: true, force: true });
});

test("restore moves quarantined skills back and clears the manifest entry", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sd-restore-"));
  const fakeHome = path.join(tmp, "home");
  fs.mkdirSync(fakeHome);
  const scan = makeScan(tmp, [{ name: "stale", used: false }]);
  await applyFix(planFix([scan]), fakeHome);
  assert.ok(!fs.existsSync(path.join(tmp, "skills", "stale")));

  const manifest = await readManifest(fakeHome);
  assert.equal(manifest.length, 1);
  assert.equal(manifest[0].name, "stale");

  const { restored, skipped } = await restore(fakeHome, "stale");
  assert.equal(skipped.length, 0);
  assert.equal(restored.length, 1);
  assert.ok(fs.existsSync(path.join(tmp, "skills", "stale")));
  assert.ok(!(await readManifest(fakeHome)).some((e) => e.name === "stale"));
  fs.rmSync(tmp, { recursive: true, force: true });
});

test("restore never overwrites an occupied original path", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sd-occupied-"));
  const fakeHome = path.join(tmp, "home");
  fs.mkdirSync(fakeHome);
  const scan = makeScan(tmp, [{ name: "stale", used: false }]);
  await applyFix(planFix([scan]), fakeHome);
  fs.mkdirSync(path.join(tmp, "skills", "stale")); // recreate a dir at the original spot
  const { restored, skipped } = await restore(fakeHome, "stale");
  assert.equal(restored.length, 0);
  assert.equal(skipped.length, 1);
  assert.ok(fs.existsSync(path.join(tmp, "skills", "stale")));
  fs.rmSync(tmp, { recursive: true, force: true });
});

test("planFix never quarantines a shared skill actively used by another agent", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sd-shared-used-"));
  const sharedDir = path.join(tmp, "skills", "shared-tool");
  fs.mkdirSync(sharedDir, { recursive: true });
  fs.writeFileSync(path.join(sharedDir, "SKILL.md"), "---\nname: shared-tool\ndescription: shared\n---\nbody\n");

  const skill = {
    name: "shared-tool",
    dirName: "shared-tool",
    description: "shared",
    body: "body",
    path: sharedDir,
    source: "global" as const,
  };
  const claudeScan: AgentScan = {
    id: "claude-code",
    name: "Claude Code",
    detected: true,
    skills: [{ ...skill, agent: "claude-code" }],
    instructions: [],
    usage: new Map(), // unused in Claude Code
    usageAvailable: true,
    conversationCount: 10,
    notes: [],
  };
  const codexScan: AgentScan = {
    id: "codex",
    name: "Codex CLI",
    detected: true,
    skills: [{ ...skill, agent: "codex" }],
    instructions: [],
    usage: new Map([["shared-tool", { count: 7 }]]), // actively used in Codex!
    usageAvailable: true,
    conversationCount: 10,
    notes: [],
  };

  assert.deepEqual(planFix([claudeScan, codexScan]), []);
  fs.rmSync(tmp, { recursive: true, force: true });
});

test("planFix disambiguates colliding global and project skill basenames", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sd-collide-"));
  const globalDir = path.join(tmp, "global", "review");
  const projectDir = path.join(tmp, "project", "review");
  fs.mkdirSync(globalDir, { recursive: true });
  fs.mkdirSync(projectDir, { recursive: true });

  const scan: AgentScan = {
    id: "claude-code",
    name: "Claude Code",
    detected: true,
    skills: [
      { agent: "claude-code", name: "review", dirName: "review", description: "g", body: "", path: globalDir, source: "global" },
      { agent: "claude-code", name: "review", dirName: "review", description: "p", body: "", path: projectDir, source: "project" },
    ],
    instructions: [],
    usage: new Map(),
    usageAvailable: true,
    conversationCount: 5,
    notes: [],
  };

  const moves = planFix([scan]);
  assert.equal(moves.length, 2);
  assert.notEqual(moves[0].to, moves[1].to);
  assert.equal(moves[0].to, "claude-code/review");
  assert.equal(moves[1].to, "claude-code/review-project");
  fs.rmSync(tmp, { recursive: true, force: true });
});

test("applyFix rejects empty or dot destinations targeting the quarantine root itself", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sd-root-dest-"));
  const fakeHome = path.join(tmp, "home");
  const skillDir = path.join(tmp, "skills", "stale");
  fs.mkdirSync(fakeHome, { recursive: true });
  fs.mkdirSync(skillDir, { recursive: true });

  const { moved, failed } = await applyFix(
    [
      { agent: "claude-code", from: skillDir, to: "", reason: "test", recoverableTokens: 1 },
      { agent: "claude-code", from: skillDir, to: ".", reason: "test", recoverableTokens: 1 },
    ],
    fakeHome,
  );
  assert.equal(moved.length, 0);
  assert.equal(failed.length, 2);
  assert.ok(fs.existsSync(skillDir));
  fs.rmSync(tmp, { recursive: true, force: true });
});
