import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

export interface SkillSummary {
  name: string;
  description: string;
  path: string;
}

export class FileSkillRegistry {
  private readonly baseRoot: string;

  constructor(private readonly skillsRoot: string, baseRoot?: string) {
    this.baseRoot = path.resolve(baseRoot ?? skillsRoot);
  }

  async list(): Promise<SkillSummary[]> {
    let entries;
    try {
      entries = await readdir(this.skillsRoot, { withFileTypes: true });
    } catch {
      return [];
    }
    const skills: SkillSummary[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const file = path.resolve(this.skillsRoot, entry.name, 'SKILL.md');
      try {
        const content = await readFile(file, 'utf8');
        const name = content.match(/^name:\s*(.+)$/m)?.[1]?.trim() ?? entry.name;
        const description = content.match(/^description:\s*(.+)$/m)?.[1]?.trim() ?? '';
        const relativePath = path.relative(this.baseRoot, file).replace(/\\/g, '/');
        skills.push({ name, description, path: relativePath });
      } catch {
        /* Ignore incomplete skill folders; catalog validation reports them separately. */
      }
    }
    return skills.sort((a, b) => a.name.localeCompare(b.name));
  }

  async readSkill(skillName: string): Promise<{ path: string; content: string } | null> {
    let entries;
    try {
      entries = await readdir(this.skillsRoot, { withFileTypes: true });
    } catch {
      return null;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const file = path.resolve(this.skillsRoot, entry.name, 'SKILL.md');
      try {
        const content = await readFile(file, 'utf8');
        const name = content.match(/^name:\s*(.+)$/m)?.[1]?.trim() ?? entry.name;
        if (name === skillName || entry.name === skillName) {
          return {
            path: path.relative(this.baseRoot, file).replace(/\\/g, '/'),
            content
          };
        }
      } catch {
        // Ignore incomplete skill folders
      }
    }
    return null;
  }
}
