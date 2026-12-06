import { readFile, stat } from 'node:fs/promises';

export interface ModuleSummary {
  id: number;
  name: string;
  cluster: string;
  function: string;
  capabilities: string[];
}

export class ModuleRegistry {
  private cachedMtimeMs: number | null = null;
  private cachedSize: number | null = null;
  private cachedModules: ModuleSummary[] | null = null;

  constructor(private readonly catalogPath: string) {}

  private async loadModules(): Promise<ModuleSummary[]> {
    const info = await stat(this.catalogPath);
    if (this.cachedModules && this.cachedMtimeMs === info.mtimeMs && this.cachedSize === info.size) {
      return this.cachedModules;
    }
    const catalog = JSON.parse(await readFile(this.catalogPath, 'utf8')) as { modules: ModuleSummary[] };
    this.cachedMtimeMs = info.mtimeMs;
    this.cachedSize = info.size;
    this.cachedModules = catalog.modules;
    return catalog.modules;
  }

  async list(filter?: string): Promise<ModuleSummary[]> {
    const modules = await this.loadModules();
    if (!filter) return modules;
    const normalized = filter.toLowerCase();
    return modules.filter(item =>
      `${item.name} ${item.cluster} ${item.function} ${item.capabilities.join(' ')}`.toLowerCase().includes(normalized)
    );
  }
}
