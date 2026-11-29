export interface SkillPromptTarget {
  setAppendSystemPrompt(prompt: string | undefined): void
}
import type { LoadedSkill } from './loader'
import { loadAllSkills } from './loader'

/** Skill 统一来源：全部注册到系统级别 */
export type SkillSource = 'system'

export class SkillRuntime {
  private skills: LoadedSkill[] = []
  private readonly registered = new Map<string, LoadedSkill>()
  private activeSkillId: string | null = null

  constructor(private workspacePath: string, private userSkillsRoot?: string) {
    this.reload()
  }

  reload(): void {
    const diskSkills = loadAllSkills(this.workspacePath, this.userSkillsRoot)
    const byId = new Map<string, LoadedSkill>(diskSkills.map(skill => [skill.id, skill]))
    for (const [id, skill] of this.registered) {
      if (!byId.has(id)) byId.set(id, skill)
    }
    this.skills = [...byId.values()]
  }

  /**
   * 运行时注册一个 skill（agent 自注册入口）
   * 同 ID 的 skill 后注册覆盖先注册，且在 reload() 后保持保留（项目自定义同名 skill 优先）
   */
  registerSkill(skill: LoadedSkill): void {
    this.registered.set(skill.id, skill)
    const idx = this.skills.findIndex(s => s.id === skill.id)
    if (idx >= 0) {
      this.skills[idx] = skill
    } else {
      this.skills.push(skill)
    }
  }

  /**
   * 批量注册多个 skills（代理注册时使用）
   */
  registerSkills(skills: LoadedSkill[]): void {
    for (const skill of skills) {
      this.registerSkill(skill)
    }
  }

  getAll(): LoadedSkill[] {
    return this.skills
  }

  getById(id: string): LoadedSkill | undefined {
    return this.skills.find(s => s.id === id)
  }

  getByCommand(command: string): LoadedSkill | undefined {
    const normalized = command.startsWith('/') ? command : `/${command}`
    return this.skills.find(s => s.command === normalized)
  }

  activate(skillId: string, engine: SkillPromptTarget): boolean {
    const skill = this.getById(skillId)
    if (!skill) return false

    this.activeSkillId = skillId
    if (skill.systemPrompt) {
      engine.setAppendSystemPrompt(skill.systemPrompt)
    }
    return true
  }

  deactivate(engine: SkillPromptTarget): void {
    this.activeSkillId = null
    engine.setAppendSystemPrompt(undefined)
  }

  getActiveSkillId(): string | null {
    return this.activeSkillId
  }

  getSkillPrompt(skillId: string): string | null {
    const skill = this.getById(skillId)
    if (!skill?.systemPrompt) return null
    return skill.systemPrompt
  }
}
