import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';

export interface SkillSummary {
  name: string;
  description: string;
  path: string;
}

interface CachedSkillFile {
  mtimeMs: number;
  size: number;
  name: string;
  description: string;
  relativePath: string;
  content: string;
}

export class FileSkillRegistry {
  private readonly baseRoot: string;
  private readonly fileCache = new Map<string, CachedSkillFile>();

  constructor(private readonly skillsRoot: string, baseRoot?: string) {
    this.baseRoot = path.resolve(baseRoot ?? skillsRoot);
  }

  private async loadSkillFile(dirName: string): Promise<CachedSkillFile | null> {
    const file = path.resolve(this.skillsRoot, dirName, 'SKILL.md');
    const cacheKey = file.toLowerCase();
    try {
      const info = await stat(file);
      const cached = this.fileCache.get(cacheKey);
      if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
        return cached;
      }
      const content = await readFile(file, 'utf8');
      const name = content.match(/^name:\s*(.+)$/m)?.[1]?.trim() ?? dirName;
      const description = content.match(/^description:\s*(.+)$/m)?.[1]?.trim() ?? '';
      const entry: CachedSkillFile = {
        mtimeMs: info.mtimeMs,
        size: info.size,
        name,
        description,
        relativePath: path.relative(this.baseRoot, file).replace(/\\/g, '/'),
        content
      };
      this.fileCache.set(cacheKey, entry);
      return entry;
    } catch {
      this.fileCache.delete(cacheKey);
      return null;
    }
  }

  async list(): Promise<SkillSummary[]> {
    let entries;
    try {
      entries = await readdir(this.skillsRoot, { withFileTypes: true });
    } catch {
      return [];
    }
    const dirNames = entries.filter(e => e.isDirectory()).map(e => e.name);
    const loaded = await Promise.all(dirNames.map(dirName => this.loadSkillFile(dirName)));
    const skills: SkillSummary[] = [];
    for (const item of loaded) {
      if (item) {
        skills.push({ name: item.name, description: item.description, path: item.relativePath });
      }
    }
    return skills.sort((a, b) => a.name.localeCompare(b.name));
  }

  async readSkill(skillName: string): Promise<{ path: string; content: string } | null> {
    // Fast direct lookup when folder name matches skillName (standard layout)
    const direct = await this.loadSkillFile(skillName);
    if (direct && (direct.name === skillName || path.basename(path.dirname(direct.relativePath)) === skillName)) {
      return { path: direct.relativePath, content: direct.content };
    }

    let entries;
    try {
      entries = await readdir(this.skillsRoot, { withFileTypes: true });
    } catch {
      return null;
    }
    const dirNames = entries.filter(e => e.isDirectory() && e.name !== skillName).map(e => e.name);
    const loaded = await Promise.all(dirNames.map(dirName => this.loadSkillFile(dirName)));
    for (const item of loaded) {
      if (item && item.name === skillName) {
        return { path: item.relativePath, content: item.content };
      }
    }
    return null;
  }
}
