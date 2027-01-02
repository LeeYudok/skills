// skills.yaml 그룹 목록과 skills/ 폴더가 1:1 인지 검사한다 (#272).
import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");
const SKILLS = join(ROOT, "skills");

function loadGroups(path: string): Record<string, string[]> {
  const groups: Record<string, string[]> = {};
  let cur: string | null = null;
  for (const raw of readFileSync(path, "utf8").split(/\r?\n/)) {
    const ln = raw.split("#", 1)[0].trimEnd();
    if (!ln) continue;
    if (!ln.startsWith(" ") && ln.endsWith(":")) {
      cur = ln.slice(0, -1).trim();
      groups[cur] = [];
    } else if (ln.trimStart().startsWith("- ") && cur !== null) {
      groups[cur].push(ln.trimStart().slice(2).trim());
    }
  }
  return groups;
}

describe("SkillsManifest", () => {
  test("groups match folders", () => {
    const groups = loadGroups(join(ROOT, "skills.yaml"));
    expect(Object.keys(groups).sort()).toEqual(["common", "personal", "scaffold"]);
    const listed = Object.values(groups).flat();
    expect(listed.length).toBe(new Set(listed).size);
    const folders = readdirSync(SKILLS)
      .filter((name) => {
        const p = join(SKILLS, name, "SKILL.md");
        return existsSync(p) && statSync(p).isFile();
      })
      .sort();
    expect([...new Set(listed)].sort()).toEqual(folders);
  });

  test("no nested skill dirs", () => {
    const glob = new Bun.Glob("*/*/SKILL.md");
    const nested = [...glob.scanSync({ cwd: SKILLS, onlyFiles: true })].map((p) =>
      relative(ROOT, join(SKILLS, p)),
    );
    expect(nested).toEqual([]);
  });
});
