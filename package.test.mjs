import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(readFileSync(path.join(HERE, "package.json"), "utf8"));

test("public package declares its icon and Magpie npm search keywords", () => {
  assert.notEqual(pkg.private, true);
  assert.equal(pkg.magpie.name, "星驰 API 桥");
  assert.equal(pkg.magpie.icon, "https://xingchiapi.com/logo.svg");
  assert.equal(pkg.repository.url, "git+https://github.com/duruoxian/xingchi-magpie-bridge.git");
  assert.ok(pkg.keywords.includes("opencode"));
  assert.ok(pkg.keywords.includes("provider"));
  assert.ok(pkg.keywords.includes("xingchi"));
  for (const file of ["index.mjs", "bridge.mjs", "turn-guard.mjs", "checkin.mjs", "assets/"]) {
    assert.ok(pkg.files.includes(file), `missing runtime file: ${file}`);
  }
  assert.ok(!pkg.files.includes("config.json"));
  assert.equal(JSON.parse(readFileSync(path.join(HERE, "config.example.json"), "utf8")).apiKey, "");
});

test("clean plugin install loads without a personal config or live requests", (t) => {
  const directory = mkdtempSync(path.join(tmpdir(), "xingchi-package-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  for (const file of ["index.mjs", "checkin.mjs"]) copyFileSync(path.join(HERE, file), path.join(directory, file));
  assert.equal(existsSync(path.join(directory, "config.json")), false);
  const entry = pathToFileURL(path.join(directory, "index.mjs")).href;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import assert from "node:assert/strict";
    const { default: plugin } = await import(${JSON.stringify(entry)});
    let probes = 0;
    globalThis.fetch = async (url) => {
      assert.equal(url, "http://127.0.0.1:18445/");
      probes++;
      return new Response("ok");
    };
    assert.deepEqual(await plugin(), {});
    assert.equal(probes, 1);
    console.log("clean plugin load passed");
  `], { encoding: "utf8", timeout: 10000, windowsHide: true });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /clean plugin load passed/);
});
