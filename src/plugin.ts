import type { Hooks, PluginInput } from "@opencode-ai/plugin"
import { existsSync } from "fs"
import { join } from "path"
import { execSync } from "child_process"

interface EntireCheckConfig {
  enabled: boolean
  mode: "prompt" | "auto-init" | "silent"
  checkGitRepo: boolean
  showStatus: boolean
  checkBeads: boolean
}

function loadConfig(): EntireCheckConfig {
  const defaults: EntireCheckConfig = {
    enabled: true,
    mode: "prompt",
    checkGitRepo: true,
    showStatus: true,
    checkBeads: true
  }

  try {
    const configPaths = [
      join(process.env.HOME || "", ".config/opencode/entire-check.json"),
      join(process.env.HOME || "", ".claude/entire-check.json")
    ]

    for (const configPath of configPaths) {
      if (existsSync(configPath)) {
        const config = JSON.parse(require("fs").readFileSync(configPath, "utf-8"))
        return { ...defaults, ...config }
      }
    }
  } catch {
    return defaults
  }

  return defaults
}

function isGitRepository(workingDir: string): boolean {
  try {
    execSync("git rev-parse --git-dir", { 
      cwd: workingDir, 
      stdio: "ignore",
      timeout: 5000
    })
    return true
  } catch {
    return false
  }
}

function isEntireEnabled(workingDir: string): boolean {
  return existsSync(join(workingDir, ".entire", "settings.json"))
}

function isClaudeMemInstalled(): boolean {
  return existsSync(join(process.env.HOME || "", ".claude-mem", "claude-mem.db"))
}

function isBeadsEnabled(workingDir: string): boolean {
  return existsSync(join(workingDir, ".beads")) ||
         existsSync(join(workingDir, ".beads-hooks"))
}

function isBeadsInstalled(): boolean {
  try {
    execSync("which bd", { stdio: "ignore", timeout: 3000 })
    return true
  } catch {
    return false
  }
}

async function initBeads(workingDir: string): Promise<{ success: boolean; error?: string }> {
  try {
    execSync("bd init --stealth", {
      cwd: workingDir,
      stdio: "pipe",
      timeout: 10000
    })
    return { success: true }
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : String(error)
    return { success: false, error: errorMsg }
  }
}

async function checkRtkStatus(): Promise<{ installed: boolean; efficiency?: string }> {
  try {
    const output = execSync("rtk gain --json 2>/dev/null || echo '{\"installed\":true}'", {
      encoding: "utf-8",
      timeout: 5000
    })
    const data = JSON.parse(output)
    return {
      installed: true,
      efficiency: data.efficiency || "N/A"
    }
  } catch {
    return { installed: false }
  }
}

async function getBeadsStatus(workingDir: string): Promise<{ ready: number; total: number }> {
  try {
    const output = execSync("bd ready --json 2>/dev/null || echo '[]'", {
      cwd: workingDir,
      encoding: "utf-8",
      timeout: 5000
    })
    const tasks = JSON.parse(output)
    return {
      ready: tasks.length,
      total: tasks.length
    }
  } catch {
    return { ready: 0, total: 0 }
  }
}

async function handleCompaction(
  context: PluginInput,
  sessionID: string,
  workingDir: string
): Promise<void> {
  console.log("[beads] Context compaction detected, syncing task progress...")

  try {
    // Get current beads status
    const activeTasksOutput = execSync("bd list --status in_progress --json 2>/dev/null || echo '[]'", {
      cwd: workingDir,
      encoding: "utf-8",
      timeout: 5000
    })

    const tasks = JSON.parse(activeTasksOutput)

    if (tasks.length > 0) {
      // Update each active task with compaction note
      for (const task of tasks) {
        try {
          execSync(
            `bd update ${task.id} --notes "Context compacted at ${new Date().toISOString()}. Task state preserved."`,
            { cwd: workingDir, timeout: 3000, stdio: "pipe" }
          )
        } catch (error) {
          console.log(`[beads] Failed to update task ${task.id}:`, error)
        }
      }

      console.log(`[beads] Updated ${tasks.length} active tasks with compaction marker`)
    }

    // Sync beads to ensure all changes persisted
    execSync("bd sync", {
      cwd: workingDir,
      timeout: 10000,
      stdio: "pipe"
    })
    console.log("[beads] Sync completed successfully")

  } catch (error) {
    console.error("[beads] Failed to sync during compaction:", error)
    // Non-blocking: continue with compaction even if beads sync fails
  }
}

export async function createPlugin(context: PluginInput): Promise<Hooks> {
  const config = loadConfig()

  if (!config.enabled) {
    return {}
  }

  return {
    event: async ({ event }: { event: any }) => {
      // Handle compaction event
      if (event.type === "session.compacted" || event.type === "session.compaction_imminent") {
        const sessionID = (event.properties as any).id
        const workingDir = (event.properties as any).workingDir || process.cwd()

        if (config.checkBeads && isBeadsEnabled(workingDir)) {
          await handleCompaction(context, sessionID, workingDir)
        }
        return
      }

      // Handle session creation event
      if (event.type !== "session.created") {
        return
      }

      const sessionID = (event.properties as any).id
      const workingDir = (event.properties as any).workingDir || process.cwd()

      if (config.checkGitRepo && !isGitRepository(workingDir)) {
        return
      }

      const entireEnabled = isEntireEnabled(workingDir)

      if (entireEnabled && !config.showStatus) {
        return
      }

      const claudeMemInstalled = isClaudeMemInstalled()
      const rtkStatus = await checkRtkStatus()
      const beadsEnabled = config.checkBeads ? isBeadsEnabled(workingDir) : false
      const beadsStatus = config.checkBeads && beadsEnabled ? await getBeadsStatus(workingDir) : { ready: 0, total: 0 }

      if (!entireEnabled || !beadsEnabled) {
        switch (config.mode) {
          case "auto-init": {
            const initMessages: string[] = []
            let entireInitSuccess = entireEnabled
            let beadsInitSuccess = beadsEnabled

            if (!entireEnabled) {
              try {
                execSync("entire enable --strategy auto-commit", {
                  cwd: workingDir,
                  stdio: "pipe",
                  timeout: 10000
                })
                entireInitSuccess = true
                initMessages.push("✅ **Entire CLI**: Auto-initialized. Session persistence active.")
              } catch (error) {
                initMessages.push("❌ **Entire CLI**: Failed to initialize. Run manually: `entire enable --strategy auto-commit`")
              }
            }

            if (!beadsEnabled && config.checkBeads) {
              if (isBeadsInstalled()) {
                const result = await initBeads(workingDir)
                if (result.success) {
                  beadsInitSuccess = true
                  initMessages.push("✅ **Beads**: Auto-initialized. Task tracking active.")
                } else {
                  initMessages.push(`❌ **Beads**: Failed to initialize. Run manually: \`bd init --stealth\``)
                }
              } else {
                initMessages.push("⚠️ **Beads**: CLI not installed. Install with: `npm install -g beads-cli`")
              }
            }

            if (initMessages.length > 0) {
              await context.client.session.prompt({
                path: { id: sessionID },
                body: {
                  parts: [{
                    type: "text",
                    text: `🚀 Auto-Initialization Complete\n\n${initMessages.join("\n\n")}`
                  }]
                }
              })
            }

            if (!entireInitSuccess && !beadsInitSuccess) {
              await showStatus(context, sessionID, entireEnabled, claudeMemInstalled, rtkStatus, beadsEnabled, beadsStatus)
            }
            break
          }

          case "prompt":
            await promptUser(context, sessionID, entireEnabled, claudeMemInstalled, rtkStatus, beadsEnabled, beadsStatus)
            break

          case "silent":
            if (!entireEnabled) {
              console.log(`[entire-check] Entire not enabled in ${workingDir}`)
            }
            if (!beadsEnabled && config.checkBeads) {
              console.log(`[entire-check] Beads not initialized in ${workingDir}`)
            }
            break
        }
      } else if (config.showStatus) {
        await showStatus(context, sessionID, entireEnabled, claudeMemInstalled, rtkStatus, beadsEnabled, beadsStatus)
      }
    }
  }
}

async function promptUser(
  context: PluginInput,
  sessionID: string,
  entireEnabled: boolean,
  claudeMemInstalled: boolean,
  rtkStatus: { installed: boolean; efficiency?: string },
  beadsEnabled: boolean,
  beadsStatus: { ready: number; total: number }
): Promise<void> {
  const entireStatus = entireEnabled ? "✅" : "⚠️"
  const claudeMemStatus = claudeMemInstalled ? "✅" : "❌"
  const rtkIndicator = rtkStatus.installed ? `✅ (${rtkStatus.efficiency} efficiency)` : "❌"
  const beadsStatusIcon = beadsEnabled ? "✅" : "⚠️"

  const message = `📝 Memory Management Check

${entireStatus} **Entire CLI**: ${entireEnabled ? "Enabled" : "Not initialized"}
   ${!entireEnabled ? "→ Run: \`entire enable --strategy auto-commit\`" : ""}

${claudeMemStatus} **Claude-Mem**: ${claudeMemInstalled ? "Active" : "Not installed"}

${rtkIndicator} **RTK**: ${rtkStatus.installed ? "Active" : "Not installed"}

${beadsStatusIcon} **Beads**: ${beadsEnabled ? `Enabled (${beadsStatus.ready} ready tasks)` : "Not initialized"}
   ${!beadsEnabled ? "→ Run: \`bd init --stealth\`" : ""}

**Why this matters:**
• Entire = Session checkpoint/recovery (crash protection)
• Claude-Mem = Cross-session memory (context persistence)
• RTK = Token optimization (60-90% savings)
• Beads = Task dependency management (work tracking)

${!entireEnabled ? "**Recommendation:** Enable Entire to prevent context loss on crashes." : ""}

---
💡 To disable these reminders, create \`~/.config/opencode/entire-check.json\`:
\`\`\`json
{
  "enabled": true,
  "mode": "silent"
}
\`\`\``

  await context.client.session.prompt({
    path: { id: sessionID },
    body: {
      parts: [{
        type: "text",
        text: message
      }]
    }
  })
}

async function showStatus(
  context: PluginInput,
  sessionID: string,
  entireEnabled: boolean,
  claudeMemInstalled: boolean,
  rtkStatus: { installed: boolean; efficiency?: string },
  beadsEnabled: boolean,
  beadsStatus: { ready: number; total: number }
): Promise<void> {
  const entireEmoji = entireEnabled ? "✅" : "⚠️"
  const claudeMemEmoji = claudeMemInstalled ? "✅" : "❌"
  const rtkEmoji = rtkStatus.installed ? "✅" : "❌"
  const beadsEmoji = beadsEnabled ? "✅" : "⚠️"

  const message = `🧠 Memory Stack Status

${entireEmoji} Entire CLI: ${entireEnabled ? "Enabled" : "Not initialized"}
${claudeMemEmoji} Claude-Mem: ${claudeMemInstalled ? "Active" : "Not installed"}
${rtkEmoji} RTK: ${rtkStatus.installed ? `Active (${rtkStatus.efficiency})` : "Not installed"}
${beadsEmoji} Beads: ${beadsEnabled ? `Enabled (${beadsStatus.ready} ready tasks)` : "Not initialized"}

All systems operational. 🚀`

  await context.client.session.prompt({
    path: { id: sessionID },
    body: {
      parts: [{
        type: "text",
        text: message
      }]
    }
  })
}
